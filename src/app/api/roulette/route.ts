import { NextRequest, NextResponse } from 'next/server';
import { RouletteEngine } from '@/lib/roulette/engine';
import { getDozen } from '@/lib/roulette/types';
import * as dbService from '@/lib/roulette/db-service';
// Database operations now go through dbService (Supabase client)
import { ensureXGBoostRunning } from '@/lib/xgboost-lazy-start';

// Detect if running on Vercel (serverless, read-only filesystem)
const isVercel = process.env.VERCEL === '1';

// =============================================================================
// SINGLE SHARED ENGINE — All sessions share the same engine for data consistency
// This prevents data fragmentation across sessions and ensures that no matter
// what session ID the frontend sends (especially on page reload), the same
// engine with all accumulated data is always used.
// =============================================================================

let sharedEngine: RouletteEngine | null = null;
let sharedEngineLoaded = false;
let sharedEngineSpinCount = 0; // Track how many historical spins were loaded

async function getOrCreateEngine(_sessionId: string): Promise<RouletteEngine> {
  if (!sharedEngine || !sharedEngineLoaded) {
    sharedEngine = new RouletteEngine();
    sharedEngineLoaded = true;

    try {
      // Load ALL historical spins - no limit! Cross-session learning needs full history
      const historicalSpins = await dbService.getAllSpins();
      console.log(`[RouletteAPI] DB has ${historicalSpins.length} spins to reload into shared engine`);
      if (historicalSpins.length > 0) {
        // Spins come in descending order (newest first) from DB,
        // but we need chronological order (oldest first) for replay
        const chronological = [...historicalSpins].reverse();
        let replayedCount = 0;
        for (const spin of chronological) {
          // Replay spin through the engine to rebuild internal state.
          // We do NOT save these to DB or verify predictions —
          // the addSpin method only updates in-memory subsystems,
          // and the caller (this route handler) is responsible for DB writes.
          sharedEngine.addSpin(spin.number);
          replayedCount++;
        }
        sharedEngineSpinCount = replayedCount;
        console.log(`[RouletteAPI] Loaded ${replayedCount} historical spins into shared engine (DB count: ${historicalSpins.length})`);
      } else {
        sharedEngineSpinCount = 0;
      }
    } catch (error) {
      console.error('[RouletteAPI] Failed to load historical spins into shared engine:', error);
      sharedEngineSpinCount = 0;
    }
  }
  return sharedEngine;
}

/** Reload history from DB into the shared engine, replacing its state entirely */
async function reloadHistoryIntoEngine(_sessionId: string): Promise<{ replayedCount: number }> {
  const engine = new RouletteEngine();

  let replayedCount = 0;
  try {
    // Load ALL historical spins - no limit! Cross-session learning needs full history
    const historicalSpins = await dbService.getAllSpins();
    console.log(`[RouletteAPI] Reload: DB has ${historicalSpins.length} spins`);
    if (historicalSpins.length > 0) {
      const chronological = [...historicalSpins].reverse();
      for (const spin of chronological) {
        engine.addSpin(spin.number);
        replayedCount++;
      }
    }
  } catch (error) {
    console.error('[RouletteAPI] Failed to reload historical spins:', error);
  }

  // Replace the shared engine
  sharedEngine = engine;
  sharedEngineLoaded = true;
  sharedEngineSpinCount = replayedCount;
  console.log(`[RouletteAPI] Reloaded ${replayedCount} historical spins into shared engine`);

  return { replayedCount };
}

/** Compute dozen distribution from spins */
function computeDozenDistribution(engine: RouletteEngine): Record<number, number> {
  const spins = engine.getRecentSpins(9999);
  const dist: Record<number, number> = { 0: 0, 1: 0, 2: 0, 3: 0 };
  for (const s of spins) {
    const d = getDozen(s.number);
    dist[d] = (dist[d] || 0) + 1;
  }
  return dist;
}

/** Determine context for miss pattern tracking */
function getContextFromEngine(engine: RouletteEngine): {
  patternType: string;
  entropy: number;
  gapStatus: string;
  streakStatus: string;
  recentSequence: number[];
} {
  const stats = engine.getStats();
  const recentSpins = engine.getRecentSpins(10);
  const recentSequence = recentSpins.map(s => getDozen(s.number)).filter(d => d !== 0);

  return {
    patternType: stats.entropy?.noiseLevel === 'low' ? 'strong-pattern' : 'weak-pattern',
    entropy: stats.entropy?.recentEntropy ?? 1.585,
    gapStatus: stats.anomaly?.isAnomaly ? 'critical' : 'normal',
    streakStatus: recentSequence.length >= 3 && new Set(recentSequence.slice(-3)).size === 1 ? 'hot' : 'none',
    recentSequence,
  };
}

// =============================================================================
// XGBoost Integration — Call Python service
// =============================================================================

interface XGBoostPrediction {
  predicted_dozens: number[];
  confidence: number;
  dozen_probabilities: Record<string, number>;
  model_version: string;
  source: string;
}

/** Get the XGBoost server URL — checks: 1) env var, 2) DB setting, 3) auto-detect localhost */
async function getXGBoostServerUrl(): Promise<string | null> {
  // PRIORITY 1: Environment variable (works on Vercel/cloud where DB is ephemeral)
  // Treat "none", "empty", "" as not set
  const envUrl = process.env.XGBOOST_SERVER_URL;
  if (envUrl && envUrl !== 'none' && envUrl !== 'empty' && envUrl.trim() !== '') {
    return envUrl.replace(/\/+$/, '');
  }

  try {
    // PRIORITY 2: Database setting (via Supabase)
    const url = await dbService.getSetting('xgboostServerUrl');
    if (url && url !== 'none' && url !== 'empty' && url.trim() !== '') {
      return url.replace(/\/+$/, ''); // strip trailing slashes
    }
    // PRIORITY 3: Auto-detect localhost:3030 (local dev only)
    // Only auto-detect if NO URL is saved in DB — don't overwrite user's saved URL
    try {
      const res = await fetch('http://localhost:3030/api/status', { signal: AbortSignal.timeout(2000) });
      if (res.ok) {
        const data = await res.json();
        if (data.status === 'ok') {
          // Auto-detect found localhost — but DON'T save to DB
          // User's ngrok URL should take priority if they set one
          return 'http://localhost:3030';
        }
      }
    } catch { /* not available */ }
    return null;
  } catch {
    return envUrl ? envUrl.replace(/\/+$/, '') : null;
  }
}

/** Check if XGBoost is enabled — checks: 1) env var, 2) DB setting */
async function isXGBoostEnabled(): Promise<boolean> {
  // PRIORITY 1: Environment variable (works on Vercel/cloud)
  // Treat empty string, "none" as "not set" — fall through to DB
  const envEnabled = process.env.XGBOOST_ENABLED;
  if (envEnabled !== undefined && envEnabled !== '' && envEnabled !== 'none') {
    return envEnabled === 'true';
  }

  try {
    // PRIORITY 2: Database setting (via Supabase)
    const setting = await dbService.getSetting('xgboostEnabled');
    return setting === 'true';
  } catch {
    return false;
  }
}

/** Call XGBoost service for prediction (with auto-start) */
async function getXGBoostPrediction(
  serverUrl: string,
  recentSpins: number[]
): Promise<XGBoostPrediction | null> {
  try {
    const baseUrl = serverUrl.replace(/\/+$/, '');
    const url = `${baseUrl}/api/predict`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recentSpins }),
      signal: AbortSignal.timeout(5000), // 5 second timeout
    });
    const data = await res.json();
    if (data.success) {
      return {
        predicted_dozens: data.predicted_dozens,
        confidence: data.confidence,
        dozen_probabilities: data.dozen_probabilities,
        model_version: data.model_version,
        source: data.source,
      };
    }
    return null;
  } catch (error) {
    // Auto-start XGBoost service if it's not running (LOCAL ONLY)
    // On Vercel, we can't spawn processes — user must provide external URL
    if (!isVercel) {
      console.log('[XGBoost] Prediction failed, attempting auto-start...');
      const started = await ensureXGBoostRunning();
      if (started) {
        try {
          const baseUrl = serverUrl.replace(/\/+$/, '');
          const url = `${baseUrl}/api/predict`;
          const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ recentSpins }),
            signal: AbortSignal.timeout(5000),
          });
          const data = await res.json();
          if (data.success) {
            return {
              predicted_dozens: data.predicted_dozens,
              confidence: data.confidence,
              dozen_probabilities: data.dozen_probabilities,
              model_version: data.model_version,
              source: data.source,
            };
          }
        } catch {
          // Still failed after auto-start
        }
      }
    }
    console.error('XGBoost prediction error:', error);
    return null;
  }
}

/** Train XGBoost model with historical data */
async function trainXGBoostModel(
  serverUrl: string,
  spins: { number: number; dozen: number }[]
): Promise<{ success: boolean; accuracy?: number; error?: string }> {
  try {
    const url = `${serverUrl.replace(/\/+$/, '')}/api/train`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ spins }),
      signal: AbortSignal.timeout(300000), // 5 minute timeout for large dataset training
    });
    const data = await res.json();
    return {
      success: data.success,
      accuracy: data.accuracy,
      error: data.error,
    };
  } catch (error) {
    console.error('XGBoost training error:', error);
    return { success: false, error: String(error) };
  }
}

/** Get XGBoost service status (with auto-start) */
async function getXGBoostStatus(serverUrl: string): Promise<Record<string, unknown> | null> {
  try {
    const url = `${serverUrl.replace(/\/+$/, '')}/api/status`;
    const res = await fetch(url, {
      signal: AbortSignal.timeout(3000),
    });
    return await res.json();
  } catch {
    // Try auto-starting the service (LOCAL ONLY)
    if (!isVercel) {
      const started = await ensureXGBoostRunning();
      if (started) {
        try {
          const url = `${serverUrl.replace(/\/+$/, '')}/api/status`;
          const res = await fetch(url, {
            signal: AbortSignal.timeout(3000),
          });
          return await res.json();
        } catch {
          return null;
        }
      }
    }
    return null;
  }
}

/** Analyze misses using XGBoost service */
async function analyzeMissesWithXGBoost(
  serverUrl: string,
  spins: { number: number; dozen: number }[],
  predictions: Record<string, unknown>[]
): Promise<Record<string, unknown> | null> {
  try {
    const url = `${serverUrl.replace(/\/+$/, '')}/api/analyze-misses`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ spins, predictions }),
      signal: AbortSignal.timeout(10000),
    });
    const data = await res.json();
    return data;
  } catch {
    return null;
  }
}

// =============================================================================
// Settings Helpers
// =============================================================================

// Settings now use dbService (Supabase-backed)
async function getSetting(key: string): Promise<string | null> {
  return dbService.getSetting(key);
}

async function setSetting(key: string, value: string): Promise<void> {
  return dbService.setSetting(key, value);
}

// =============================================================================
// API Route Handler
// =============================================================================

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { action, number, numbers, sessionId } = body;

    const sid = sessionId || 'default';
    const engine = await getOrCreateEngine(sid);

    switch (action) {
      case 'addSpin': {
        if (typeof number !== 'number' || number < 0 || number > 36) {
          return NextResponse.json({ error: 'Invalid number. Must be 0-36.' }, { status: 400 });
        }

        // 1. Save spin to database WITH RETRY LOGIC
        let spinId: string;
        try {
          spinId = await dbService.saveSpin(number, getDozen(number), sid);
        } catch (dbError) {
          console.error('[RouletteAPI] Spin save failed, retrying:', dbError);
          try {
            await new Promise(r => setTimeout(r, 100));
            spinId = await dbService.saveSpin(number, getDozen(number), sid);
          } catch (retryError) {
            console.error('[RouletteAPI] Spin save retry also failed:', retryError);
            return NextResponse.json({ error: 'Database save failed. Please try again.' }, { status: 500 });
          }
        }

        // 2. Verify pending predictions with this spin
        const dozen = getDozen(number);
        const verificationResults = await dbService.verifyPendingPredictions(spinId, dozen);

        // 3. Record miss patterns for any wrong predictions
        const currentContext = getContextFromEngine(engine);
        for (const vr of verificationResults) {
          const contextKey = `${vr.patternType}:${currentContext.entropy < 1.0 ? 'low' : currentContext.entropy < 1.3 ? 'medium' : 'high'}:${currentContext.gapStatus}:${currentContext.streakStatus}`;

          // Record system performance
          await dbService.recordSystemPerformance(vr.systemLabel, contextKey, vr.wasWin);

          if (!vr.wasWin) {
            // Record the miss pattern
            await dbService.recordMissPattern(
              `${vr.patternType}:${vr.source}`,
              dozen,
              vr.predictedDozens,
              {
                entropy: currentContext.entropy,
                gapStatus: currentContext.gapStatus,
                streakStatus: currentContext.streakStatus,
                patternType: vr.patternType,
              },
              currentContext.recentSequence,
              determineMissType(vr, currentContext),
              computeMissSeverity(vr.confidence)
            );
          }
        }

        // 4. Get learning insights BEFORE making new prediction
        const learningInsights = await dbService.generateLearningInsights(currentContext);

        // 4.5 Apply learning insights to engine - adjust pattern weights based on DB learning
        if (learningInsights.dozenBlacklist.length > 0 || learningInsights.dozenBoost.length > 0) {
          // Penalize blacklisted dozens in the engine's pattern learner
          for (const blacklistedDozen of learningInsights.dozenBlacklist) {
            engine.applyDozenPenalty(blacklistedDozen);
          }
          // Boost recommended dozens
          for (const boostedDozen of learningInsights.dozenBoost) {
            engine.applyDozenBoost(boostedDozen);
          }
        }

        // 5. Add spin to engine
        const result = engine.addSpin(number);
        const recentSpins = engine.getRecentSpins(20);
        const stats = engine.getStats();
        const dozenDist = computeDozenDistribution(engine);
        const history = engine.getHistory();

        // 6. Save new prediction to database
        if (result.prediction) {
          const pred = result.prediction;
          if (pred.combined?.dozens) {
            await dbService.savePrediction(
              spinId,
              pred.combined.dozens,
              pred.patternType || 'unknown',
              pred.combined.confidence || 0.5,
              pred.combined.source || 'combined',
              'combined'
            );
          }
          if (pred.system1?.dozens) {
            await dbService.savePrediction(spinId, pred.system1.dozens, pred.system1.patternType, pred.system1.confidence, pred.system1.source || 'system1', 'system1');
          }
          if (pred.system2?.dozens) {
            await dbService.savePrediction(spinId, pred.system2.dozens, pred.system2.patternType, pred.system2.confidence, pred.system2.source || 'system2', 'system2');
          }
          if (pred.system3?.dozens) {
            await dbService.savePrediction(spinId, pred.system3.dozens, pred.system3.patternType, pred.system3.confidence, pred.system3.source || 'system3', 'system3');
          }
        }

        // 7. Save pattern memory to database AFTER EVERY SPIN (not just every 5)
        const patternMemory = engine.getPatternMemory();
        if (patternMemory && patternMemory.length > 0) {
          await dbService.bulkSavePatternMemory(patternMemory).catch(err =>
            console.error('[RouletteAPI] Pattern memory save failed:', err)
          );
        }

        // 8. Get XGBoost prediction if enabled
        let xgboostPrediction: XGBoostPrediction | null = null;
        const xgboostUrl = await getXGBoostServerUrl();
        const xgboostEnabled = await isXGBoostEnabled();
        if (xgboostEnabled && xgboostUrl) {
          const spinNumbers = recentSpins.map(s => s.number);
          xgboostPrediction = await getXGBoostPrediction(xgboostUrl, spinNumbers);

          // Auto-train every spin if XGBoost is enabled (lightweight incremental training)
          if (stats.totalSpins >= 10) {
            console.log(`[RouletteAPI] Auto-training XGBoost at ${stats.totalSpins} spins`);
            // Use recent spins for fast incremental training, full dataset every 50 spins
            const useFullDataset = stats.totalSpins % 50 === 0;
            const trainingPromise = useFullDataset
              ? dbService.getAllSpins()
              : dbService.getRecentSpins(Math.min(200, stats.totalSpins));
            trainingPromise.then(trainingSpins => {
              trainXGBoostModel(xgboostUrl, trainingSpins).catch(err =>
                console.error('Auto-train XGBoost error:', err)
              );
            }).catch(err =>
              console.error('Auto-train: Failed to fetch spins:', err)
            );
          }
        }

        // Auto-backup every 50 spins - save to disk (LOCAL ONLY)
        // On Vercel, filesystem is read-only — skip file backup
        if (!isVercel && stats.totalSpins > 0 && stats.totalSpins % 50 === 0) {
          console.log(`[RouletteAPI] Auto-backup at ${stats.totalSpins} spins`);
          (async () => {
            try {
              const fs = await import('fs');
              const path = await import('path');
              const backupDir = path.join(process.cwd(), 'db', 'backups');
              if (!fs.existsSync(backupDir)) {
                fs.mkdirSync(backupDir, { recursive: true });
              }
              const backupFile = path.join(backupDir, `backup-${Date.now()}.json`);
              const currentSpins = await dbService.getAllSpins();
              fs.writeFileSync(backupFile, JSON.stringify({
                version: '4.2',
                exportedAt: new Date().toISOString(),
                spins: currentSpins,
                totalSpins: currentSpins.length,
              }, null, 2));
              // Keep only last 5 backups
              const files = fs.readdirSync(backupDir).filter((f: string) => f.startsWith('backup-')).sort();
              while (files.length > 5) {
                fs.unlinkSync(path.join(backupDir, files.shift()!));
              }
            } catch (err) {
              console.error('[RouletteAPI] Auto-backup failed:', err);
            }
          })();
        }

        // 9. Compute auto-train status for the response
        const autoTrainStatus = {
          lastPredictionVerified: verificationResults.length > 0,
          winsThisVerification: verificationResults.filter(v => v.wasWin).length,
          missesThisVerification: verificationResults.filter(v => !v.wasWin).length,
          patternMemorySaved: patternMemory && patternMemory.length > 0,
          totalSpinsInEngine: stats.totalSpins,
          xgboostAutoTrained: xgboostEnabled && xgboostUrl ? stats.totalSpins >= 10 : false,
          consecutiveMisses: engine.getConsecutiveMisses(),
          recoveryMode: engine.isInRecoveryMode(),
        };

        return NextResponse.json({
          success: true,
          prediction: result.prediction,
          previousResult: result.previousResult
            ? { ...result.previousResult, previousNumber: number }
            : null,
          spins: recentSpins,
          totalSpins: stats.totalSpins,
          score: result.stats.score,
          stats,
          dozenDistribution: dozenDist,
          recentWinRate: stats.winRate,
          history,
          metaInfo: result.prediction?.metaInfo || null,
          learningInsights: {
            totalPatterns: learningInsights.totalPatterns,
            totalMissPatterns: learningInsights.totalMissPatterns,
            preventionRules: learningInsights.preventionRules,
            confidenceAdjustment: learningInsights.confidenceAdjustment,
            dozenBlacklist: learningInsights.dozenBlacklist,
            dozenBoost: learningInsights.dozenBoost,
          },
          persistentStats: await dbService.getPersistentStats(),
          xgboostPrediction: xgboostPrediction ? {
            dozens: xgboostPrediction.predicted_dozens,
            confidence: xgboostPrediction.confidence,
            probabilities: xgboostPrediction.dozen_probabilities,
            modelVersion: xgboostPrediction.model_version,
          } : null,
          historicalSpinsLoaded: sharedEngineSpinCount || 0,
          autoTrainStatus,
        });
      }

      case 'addBulkSpins': {
        if (!Array.isArray(numbers) || numbers.length === 0) {
          return NextResponse.json({ error: 'Invalid numbers array.' }, { status: 400 });
        }

        let lastResult: Awaited<ReturnType<typeof engine.addSpin>> | null = null;

        for (const num of numbers) {
          if (typeof num === 'number' && num >= 0 && num <= 36) {
            // Save spin with retry logic
            let spinId: string;
            try {
              spinId = await dbService.saveSpin(num, getDozen(num), sid);
            } catch (dbError) {
              console.error('[RouletteAPI] Bulk spin save failed, retrying:', dbError);
              try {
                await new Promise(r => setTimeout(r, 100));
                spinId = await dbService.saveSpin(num, getDozen(num), sid);
              } catch (retryError) {
                console.error('[RouletteAPI] Bulk spin save retry also failed:', retryError);
                continue; // Skip this spin and continue with the rest
              }
            }
            const verificationResults = await dbService.verifyPendingPredictions(spinId, getDozen(num));
            const currentContext = getContextFromEngine(engine);
            for (const vr of verificationResults) {
              if (!vr.wasWin) {
                await dbService.recordMissPattern(
                  `${vr.patternType}:${vr.source}`,
                  getDozen(num),
                  vr.predictedDozens,
                  { entropy: currentContext.entropy, gapStatus: currentContext.gapStatus, streakStatus: currentContext.streakStatus, patternType: vr.patternType },
                  currentContext.recentSequence,
                  determineMissType(vr, currentContext),
                  computeMissSeverity(vr.confidence)
                );
              }
            }
            const result = engine.addSpin(num);
            lastResult = result;
            if (result.prediction?.combined?.dozens) {
              await dbService.savePrediction(spinId, result.prediction.combined.dozens, result.prediction.patternType || 'unknown', result.prediction.combined.confidence, result.prediction.combined.source || 'combined', 'combined');
            }
          }
        }

        const recentSpins = engine.getRecentSpins(20);
        const stats = engine.getStats();
        const dozenDist = computeDozenDistribution(engine);

        // Save pattern memory after every bulk operation
        const patternMemory = engine.getPatternMemory();
        if (patternMemory && patternMemory.length > 0) {
          await dbService.bulkSavePatternMemory(patternMemory).catch(err =>
            console.error('[RouletteAPI] Bulk pattern memory save failed:', err)
          );
        }

        return NextResponse.json({
          success: true,
          prediction: lastResult?.prediction || null,
          previousResult: lastResult?.previousResult ? { ...lastResult.previousResult, previousNumber: numbers[numbers.length - 1] } : null,
          spins: recentSpins,
          totalSpins: stats.totalSpins,
          score: lastResult?.stats.score ?? 0,
          stats,
          dozenDistribution: dozenDist,
          recentWinRate: stats.winRate,
          history: engine.getHistory(),
          metaInfo: lastResult?.prediction?.metaInfo || null,
          historicalSpinsLoaded: sharedEngineSpinCount || 0,
          persistentStats: await dbService.getPersistentStats(),
        });
      }

      case 'undo': {
        engine.undo();
        const recentSpins = engine.getRecentSpins(20);
        const stats = engine.getStats();
        return NextResponse.json({
          success: true,
          spins: recentSpins,
          totalSpins: stats.totalSpins,
          stats,
          dozenDistribution: computeDozenDistribution(engine),
          history: engine.getHistory(),
          persistentStats: await dbService.getPersistentStats(),
        });
      }

      case 'clear': {
        // NOTE: This only clears the IN-MEMORY engine state.
        // Database data is NEVER deleted. Use loadHistory to restore.
        // To truly reset everything, the user must explicitly delete the database.
        sharedEngine = null;
        sharedEngineLoaded = false;
        sharedEngineSpinCount = 0;
        const freshEngine = await getOrCreateEngine(sid);
        const freshStats = freshEngine.getStats();
        return NextResponse.json({
          success: true,
          spins: [],
          totalSpins: 0,
          stats: freshStats,
          dozenDistribution: { 0: 0, 1: 0, 2: 0, 3: 0 },
          history: [],
          historicalSpinsLoaded: sharedEngineSpinCount || 0,
          persistentStats: await dbService.getPersistentStats(),
        });
      }

      case 'getLearningInsights': {
        const currentContext = getContextFromEngine(engine);
        const insights = await dbService.generateLearningInsights(currentContext);
        const topMisses = await dbService.getTopMissPatterns(10);
        const persistentStats = await dbService.getPersistentStats();

        return NextResponse.json({
          success: true,
          insights,
          topMissPatterns: topMisses,
          persistentStats,
        });
      }

      case 'getState': {
        const recentSpins = engine.getRecentSpins(20);
        const stats = engine.getStats();
        const lastPred = engine.getCurrentPrediction();
        return NextResponse.json({
          spins: recentSpins,
          totalSpins: stats.totalSpins,
          stats,
          prediction: lastPred,
          dozenDistribution: computeDozenDistribution(engine),
          recentWinRate: stats.winRate,
          history: engine.getHistory(),
          historicalSpinsLoaded: sharedEngineSpinCount || 0,
          persistentStats: await dbService.getPersistentStats(),
        });
      }

      case 'loadHistory': {
        // Explicitly reload history from DB into the shared engine,
        // replacing its in-memory state entirely
        try {
          const { replayedCount } = await reloadHistoryIntoEngine(sid);
          const reloadedEngine = sharedEngine!;
          const recentSpins = reloadedEngine.getRecentSpins(20);
          const stats = reloadedEngine.getStats();
          const lastPred = reloadedEngine.getCurrentPrediction();
          let persistentStatsData = null;
          try { persistentStatsData = await dbService.getPersistentStats(); } catch {}
          return NextResponse.json({
            success: true,
            replayedCount,
            spins: recentSpins,
            totalSpins: stats.totalSpins,
            stats,
            prediction: lastPred,
            dozenDistribution: computeDozenDistribution(reloadedEngine),
            recentWinRate: stats.winRate,
            history: reloadedEngine.getHistory(),
            historicalSpinsLoaded: replayedCount,
            persistentStats: persistentStatsData,
          });
        } catch (loadErr) {
          console.error('[loadHistory] Failed:', loadErr);
          // Return graceful error so frontend doesn't crash
          return NextResponse.json({
            success: false,
            error: 'Failed to load history. Database may be unavailable on this deployment.',
            replayedCount: 0,
            spins: [],
            totalSpins: 0,
            historicalSpinsLoaded: 0,
          });
        }
      }

      case 'verifyDatabase': {
        let totalSpinsInDB = 0;
        let totalPredictions = 0;
        let totalPatterns = 0;
        let totalMissPatterns = 0;
        let dbConnected = false;

        try {
          totalSpinsInDB = await dbService.getTotalSpinCount();
          totalPredictions = await dbService.countPredictions();
          totalPatterns = await dbService.countPatternMemory();
          totalMissPatterns = await dbService.countMissPatterns();
          dbConnected = true;
        } catch (dbErr) {
          console.error('[verifyDatabase] DB query failed:', dbErr);
        }

        // Health status — using Supabase PostgreSQL
        const isCloud = true; // Supabase is always cloud
        const status = dbConnected ? 'healthy' : 'unhealthy';

        return NextResponse.json({
          success: true,
          health: {
            dbFileExists: false, // No local file — using Supabase
            dbFileSize: 0,
            dbConnected,
            dbType: 'supabase-postgresql',
            totalSpinsInDB,
            totalPredictions,
            totalPatterns,
            totalMissPatterns,
            isCloud,
            isVercel,
            status,
          },
        });
      }

      case 'getDBSpinCount': {
        const count = await dbService.getTotalSpinCount();
        return NextResponse.json({ success: true, totalSpinsInDB: count });
      }

      // =====================================================================
      // XGBoost & Settings Actions
      // =====================================================================

      case 'getSettings': {
        // Auto-detect XGBoost server URL if not set
        const serverUrl = await getXGBoostServerUrl();
        const enabled = await getSetting('xgboostEnabled');
        const modelVersion = await getSetting('modelVersion');

        // Check XGBoost service status
        let xgboostStatus = null;
        if (serverUrl) {
          xgboostStatus = await getXGBoostStatus(serverUrl);
        }

        return NextResponse.json({
          success: true,
          settings: {
            xgboostServerUrl: serverUrl || '',
            xgboostEnabled: enabled === 'true',
            modelVersion: modelVersion || 'none',
          },
          xgboostStatus,
        });
      }

      case 'saveSettings': {
        const { xgboostServerUrl, xgboostEnabled } = body;
        try {
          if (xgboostServerUrl !== undefined) {
            // Strip trailing slashes from URL
            const cleanUrl = String(xgboostServerUrl).replace(/\/+$/, '');
            await setSetting('xgboostServerUrl', cleanUrl);
          }
          if (xgboostEnabled !== undefined) {
            await setSetting('xgboostEnabled', String(xgboostEnabled));
          }
        } catch (dbErr) {
          console.error('[saveSettings] DB save failed (may be Vercel ephemeral FS):', dbErr);
          // On Vercel, DB writes may fail — but env vars still work
        }

        // Verify connection if URL provided
        let connectionStatus = null;
        const url = xgboostServerUrl || await getSetting('xgboostServerUrl');
        if (url) {
          connectionStatus = await getXGBoostStatus(url);
        }

        // Return current effective settings (env vars take priority)
        const effectiveUrl = await getXGBoostServerUrl();
        const effectiveEnabled = await isXGBoostEnabled();

        return NextResponse.json({
          success: true,
          settings: {
            xgboostServerUrl: effectiveUrl || '',
            xgboostEnabled: effectiveEnabled,
          },
          connectionStatus,
        });
      }

      case 'testXGBoostConnection': {
        const testUrl = body.serverUrl || await getXGBoostServerUrl();
        if (!testUrl) {
          return NextResponse.json({
            success: false,
            error: 'No server URL configured',
          });
        }

        const status = await getXGBoostStatus(testUrl);
        return NextResponse.json({
          success: !!status,
          status,
          serverUrl: testUrl,
        });
      }

      case 'trainXGBoost': {
        const xgboostUrl = await getXGBoostServerUrl();
        if (!xgboostUrl) {
          return NextResponse.json({
            success: false,
            error: 'XGBoost server URL not configured. Go to Settings and add the server URL.',
          });
        }

        // Configurable training spin count: 0 = ALL spins, any number = that many recent spins
        const requestedSpins = body.trainingSpins; // undefined, 0, or a number
        let allSpins: { number: number; dozen: number; createdAt: Date }[];
        
        if (requestedSpins === 0 || requestedSpins === undefined || requestedSpins === null) {
          // Use ALL spins from database - NO LIMIT!
          allSpins = await dbService.getAllSpins();
        } else {
          // Use specific number of recent spins
          allSpins = await dbService.getRecentSpins(requestedSpins);
        }
        
        if (allSpins.length < 20) {
          return NextResponse.json({
            success: false,
            error: `Need at least 20 spins for training. Currently have ${allSpins.length}.`,
          });
        }

        const trainResult = await trainXGBoostModel(xgboostUrl, allSpins);

        // Save model version if successful
        if (trainResult.success) {
          await setSetting('modelVersion', `xgb_trained_${Date.now()}`);
        }

        return NextResponse.json({
          success: trainResult.success,
          accuracy: trainResult.accuracy,
          error: trainResult.error,
          trainingSpins: allSpins.length,
        });
      }

      case 'getXGBoostPrediction': {
        const xgboostUrl = await getXGBoostServerUrl();
        const xgboostEnabledFlag = await isXGBoostEnabled();
        if (!xgboostUrl || !xgboostEnabledFlag) {
          return NextResponse.json({
            success: false,
            error: 'XGBoost not configured or not enabled',
          });
        }

        const recentSpinsList = engine.getRecentSpins(20).map(s => s.number);
        const xgbPred = await getXGBoostPrediction(xgboostUrl, recentSpinsList);

        return NextResponse.json({
          success: !!xgbPred,
          prediction: xgbPred,
        });
      }

      case 'analyzeMissesXGBoost': {
        const xgboostUrl = await getXGBoostServerUrl();
        if (!xgboostUrl) {
          return NextResponse.json({ success: false, error: 'XGBoost server URL not configured' });
        }

        const allSpins = await dbService.getAllSpins();
        // Get recent predictions from DB (via Supabase)
        const recentPreds = await dbService.getVerifiedPredictions(100);

        const predictionsForAnalysis = recentPreds.map(p => ({
          predictedDozens: JSON.parse(p.predictedDozens),
          wasWin: p.wasWin,
          confidence: p.confidence,
          patternType: p.patternType,
          actualDozen: p.wasWin ? JSON.parse(p.predictedDozens)[0] : 0,
        }));

        const analysis = await analyzeMissesWithXGBoost(xgboostUrl, allSpins, predictionsForAnalysis);

        return NextResponse.json({
          success: !!analysis,
          analysis,
        });
      }

      case 'exportBackup': {
        const allSpins = await dbService.getAllSpins();
        const allPatterns = await dbService.getAllPatternMemoryRaw();
        const allSettings = await dbService.getAllSettings();
        const backup = {
          version: '5.0',
          exportedAt: new Date().toISOString(),
          spins: allSpins,
          patternMemory: allPatterns,
          settings: allSettings,
          totalSpins: allSpins.length,
          storageBackend: 'supabase',
        };
        return NextResponse.json({ success: true, backup });
      }

      case 'importBackup': {
        const { backupData } = body;
        if (!backupData || !Array.isArray(backupData.spins)) {
          return NextResponse.json({ error: 'Invalid backup data' }, { status: 400 });
        }

        let importedCount = 0;
        let skippedCount = 0;
        const existingSpins = await dbService.getAllSpins();
        const existingSet = new Set(existingSpins.map(s => `${s.number}-${s.dozen}-${s.createdAt.getTime()}`));

        for (const spin of backupData.spins) {
          if (typeof spin.number !== 'number' || spin.number < 0 || spin.number > 36) {
            skippedCount++;
            continue;
          }
          // Check for duplicates using number + approximate timestamp
          const key = `${spin.number}-${getDozen(spin.number)}-${new Date(spin.createdAt).getTime()}`;
          if (existingSet.has(key)) {
            skippedCount++;
            continue;
          }
          try {
            await dbService.saveSpin(spin.number, getDozen(spin.number), 'imported');
            importedCount++;
          } catch {
            skippedCount++;
          }
        }

        // Reload engine after import
        sharedEngine = null;
        sharedEngineLoaded = false;
        sharedEngineSpinCount = 0;

        return NextResponse.json({
          success: true,
          importedCount,
          skippedCount,
          totalInBackup: backupData.spins.length,
        });
      }

      case 'autoSaveBackup': {
        // On Vercel, filesystem is read-only — return backup as JSON instead
        if (isVercel) {
          const allSpins = await dbService.getAllSpins();
          return NextResponse.json({
            success: true,
            backup: {
              version: '4.2',
              exportedAt: new Date().toISOString(),
              spins: allSpins,
              totalSpins: allSpins.length,
            },
          });
        }
        try {
          const fs = await import('fs');
          const path = await import('path');
          const allSpins = await dbService.getAllSpins();
          const backupDir = path.join(process.cwd(), 'db', 'backups');
          if (!fs.existsSync(backupDir)) {
            fs.mkdirSync(backupDir, { recursive: true });
          }
          const backupFile = path.join(backupDir, `backup-${Date.now()}.json`);
          const backup = {
            version: '4.2',
            exportedAt: new Date().toISOString(),
            spins: allSpins,
            totalSpins: allSpins.length,
          };
          fs.writeFileSync(backupFile, JSON.stringify(backup, null, 2));

          // Keep only last 5 backups
          const files = fs.readdirSync(backupDir).filter((f: string) => f.startsWith('backup-')).sort();
          while (files.length > 5) {
            fs.unlinkSync(path.join(backupDir, files.shift()!));
          }

          return NextResponse.json({ success: true, backupFile, totalSpins: allSpins.length });
        } catch (error) {
          return NextResponse.json({ success: false, error: String(error) }, { status: 500 });
        }
      }

      default:
        return NextResponse.json({ error: 'Invalid action.' }, { status: 400 });
    }
  } catch (error) {
    console.error('Roulette API error:', error);
    return NextResponse.json({ error: 'Internal server error.' }, { status: 500 });
  }
}

/** Determine the type of miss */
function determineMissType(
  vr: { confidence: number; predictedDozens: number[]; patternType: string },
  context: { entropy: number; streakStatus: string }
): string {
  if (vr.confidence > 0.7) return 'overconfident';
  if (context.entropy > 1.4) return 'noise';
  if (context.streakStatus === 'hot') return 'streak-break';
  if (vr.predictedDozens.length === 2) return 'wrong-dozen';
  return 'wrong-dozen';
}

/** Compute severity of a miss (0.0 - 1.0) */
function computeMissSeverity(confidence: number): number {
  return Math.min(1.0, confidence * 1.2);
}

export async function GET() {
  const persistentStats = await dbService.getPersistentStats();
  const xgboostUrl = await getXGBoostServerUrl();
  const xgboostEnabled = await isXGBoostEnabled();
  let xgboostStatus = null;
  if (xgboostUrl) {
    xgboostStatus = await getXGBoostStatus(xgboostUrl);
  }

  // Quick DB health check
  let dbHealth: { dbFileExists: boolean; totalSpins: number } | null = null;
  try {
    const totalSpins = await dbService.getTotalSpinCount();
    dbHealth = { dbFileExists: true, totalSpins };
  } catch {
    dbHealth = { dbFileExists: false, totalSpins: 0 };
  }

  return NextResponse.json({
    status: 'ok',
    message: 'Roulette AI Prediction Engine v4.2 is running with DATABASE PERSISTENCE + XGBoost + AUTO-TRAIN + ULTRA RECOVERY',
    version: '4.2',
    persistence: true,
    sharedEngine: true,
    sharedEngineLoaded,
    sharedEngineSpinCount,
    dbHealth,
    xgboost: {
      configured: !!xgboostUrl,
      enabled: xgboostEnabled,
      connected: !!xgboostStatus,
    },
    systems: [
      'BEEM Pattern', 'Two-Dozen Pattern', 'Same-Dozen Pattern', 'Deep4 Pattern',
      'Markov Chain (1st+2nd Order)', 'Bayesian Inference', 'Gap Analysis',
      'Streak Detection', 'Oscillation Detector', 'Chi-Square Test',
      'Meta-Learner', 'Ensemble Fusion', 'Entropy Filter',
      'Confidence Calibrator', 'Anomaly Detector', 'Noise Reducer',
      'EMA Weights', 'Decay Memory', 'Recovery Mode',
      '--- v4.2 ---',
      'Shared Engine (Cross-Session)', 'Database Persistence', 'Miss Pattern Prevention',
      'Auto-Train (Every Spin)', 'Pattern Memory Save (Every Spin)',
      'DB Health Check', 'Retry Save Logic', 'XGBoost AI Integration',
      'Ultra Recovery (5+ Misses)', 'Never-Repeat Failed Pairs', 'DB Learning → Engine Feedback',
    ],
    persistentStats,
    xgboostStatus,
  });
}
