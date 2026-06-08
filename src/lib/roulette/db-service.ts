// =============================================================================
// Database Service for Roulette AI - Supabase PostgreSQL
// =============================================================================
// This service provides:
// 1. Persistent spin/prediction storage (survives restarts & Vercel deployments)
// 2. Pattern memory persistence (learned weights survive)
// 3. Miss pattern analysis (WHY misses happen, HOW to prevent them)
// 4. System performance tracking (which system works best when)
// 5. Cross-session learning (new sessions benefit from past data)
// 6. Settings persistence (XGBoost URL, enabled status, etc.)
//
// Uses Supabase JS client with service role key.
// Works on BOTH Vercel (serverless) AND local development.
// =============================================================================

import { supabase } from '@/lib/supabase';
import { randomUUID } from 'crypto';

// =============================================================================
// Types
// =============================================================================

export interface MissPatternInfo {
  patternKey: string;
  actualDozen: number;
  predictedDozens: number[];
  contextSnapshot: {
    entropy: number;
    gapStatus: string;
    streakStatus: string;
    patternType: string;
  };
  spinSequence: number[];
  missType: string;
  severity: number;
  occurrenceCount: number;
}

export interface LearningInsight {
  totalPatterns: number;
  totalMissPatterns: number;
  topMissPatterns: MissPatternInfo[];
  preventionRules: PreventionRule[];
  confidenceAdjustment: number;
  dozenBlacklist: number[]; // dozens to AVOID in current context
  dozenBoost: number[]; // dozens to BOOST in current context
}

export interface PreventionRule {
  condition: string;
  action: string;
  confidence: number;
  source: string;
}

// =============================================================================
// Helper: Generate unique ID
// =============================================================================

function generateId(): string {
  return randomUUID();
}

// =============================================================================
// Spin Storage
// =============================================================================

export async function saveSpin(number: number, dozen: number, sessionId: string): Promise<string> {
  const id = generateId();
  const { error } = await supabase.from('spins').insert({
    id,
    number,
    dozen,
    session_id: sessionId,
  });
  if (error) {
    console.error('[DB] saveSpin error:', error);
    throw new Error(`Failed to save spin: ${error.message}`);
  }
  return id;
}

export async function getRecentSpins(limit: number = 100): Promise<{ number: number; dozen: number; createdAt: Date }[]> {
  const query = supabase
    .from('spins')
    .select('number, dozen, created_at')
    .order('created_at', { ascending: false });

  if (limit && limit > 0) {
    query.limit(limit);
  }

  const { data, error } = await query;
  if (error) {
    console.error('[DB] getRecentSpins error:', error);
    return [];
  }
  return (data || []).map(s => ({
    number: s.number,
    dozen: s.dozen,
    createdAt: new Date(s.created_at),
  }));
}

/** Get ALL spins from the database (no limit) - used for full training */
export async function getAllSpins(): Promise<{ number: number; dozen: number; createdAt: Date }[]> {
  const { data, error } = await supabase
    .from('spins')
    .select('number, dozen, created_at')
    .order('created_at', { ascending: false });

  if (error) {
    console.error('[DB] getAllSpins error:', error);
    return [];
  }
  return (data || []).map(s => ({
    number: s.number,
    dozen: s.dozen,
    createdAt: new Date(s.created_at),
  }));
}

export async function getTotalSpinCount(): Promise<number> {
  const { count, error } = await supabase
    .from('spins')
    .select('*', { count: 'exact', head: true });
  if (error) {
    console.error('[DB] getTotalSpinCount error:', error);
    return 0;
  }
  return count || 0;
}

// =============================================================================
// Prediction Storage & Verification
// =============================================================================

export async function savePrediction(
  triggerSpinId: string,
  predictedDozens: number[],
  patternType: string,
  confidence: number,
  source: string,
  systemLabel: string,
): Promise<string> {
  const id = generateId();
  const { error } = await supabase.from('predictions').insert({
    id,
    spin_id: triggerSpinId,
    predicted_dozens: JSON.stringify(predictedDozens),
    pattern_type: patternType,
    confidence,
    source,
    system_label: systemLabel,
  });
  if (error) {
    console.error('[DB] savePrediction error:', error);
    throw new Error(`Failed to save prediction: ${error.message}`);
  }
  return id;
}

/** Verify the last unverified prediction for a system with a new spin */
export async function verifyPendingPredictions(
  verifyingSpinId: string,
  actualDozen: number
): Promise<{ predictionId: string; wasWin: boolean; patternType: string; predictedDozens: number[]; source: string; systemLabel: string; confidence: number }[]> {
  // Find all pending (unverified) predictions
  const { data: pending, error } = await supabase
    .from('predictions')
    .select('*')
    .is('was_win', null)
    .order('created_at', { ascending: true });

  if (error) {
    console.error('[DB] verifyPendingPredictions fetch error:', error);
    return [];
  }

  const results: { predictionId: string; wasWin: boolean; patternType: string; predictedDozens: number[]; source: string; systemLabel: string; confidence: number }[] = [];

  for (const pred of pending || []) {
    const predictedDozens: number[] = JSON.parse(pred.predicted_dozens);
    const wasWin = predictedDozens.includes(actualDozen);

    const { error: updateError } = await supabase
      .from('predictions')
      .update({
        was_win: wasWin,
        verified_at: new Date().toISOString(),
        verified_by_spin_id: verifyingSpinId,
      })
      .eq('id', pred.id);

    if (updateError) {
      console.error('[DB] verifyPendingPredictions update error:', updateError);
      continue;
    }

    results.push({
      predictionId: pred.id,
      wasWin,
      patternType: pred.pattern_type,
      predictedDozens,
      source: pred.source,
      systemLabel: pred.system_label,
      confidence: pred.confidence,
    });
  }

  return results;
}

// =============================================================================
// Prediction Count & Queries (for API route direct db calls)
// =============================================================================

export async function countPredictions(where?: { wasWin: boolean | null }): Promise<number> {
  let query = supabase.from('predictions').select('*', { count: 'exact', head: true });
  if (where?.wasWin === null) {
    query = query.is('was_win', null);
  } else if (where?.wasWin === true) {
    query = query.eq('was_win', true);
  } else if (where?.wasWin === false) {
    query = query.eq('was_win', false);
  }
  const { count, error } = await query;
  if (error) {
    console.error('[DB] countPredictions error:', error);
    return 0;
  }
  return count || 0;
}

export async function getVerifiedPredictions(limit: number = 100): Promise<{
  id: string;
  predictedDozens: string;
  wasWin: boolean | null;
  confidence: number;
  patternType: string;
  createdAt: string;
}[]> {
  const { data, error } = await supabase
    .from('predictions')
    .select('id, predicted_dozens, was_win, confidence, pattern_type, created_at')
    .not('was_win', 'is', null)
    .order('created_at', { ascending: false })
    .limit(limit);

  if (error) {
    console.error('[DB] getVerifiedPredictions error:', error);
    return [];
  }
  return (data || []).map(p => ({
    id: p.id,
    predictedDozens: p.predicted_dozens,
    wasWin: p.was_win,
    confidence: p.confidence,
    patternType: p.pattern_type,
    createdAt: p.created_at,
  }));
}

// =============================================================================
// Pattern Memory Persistence
// =============================================================================

export interface PatternMemoryData {
  patternKey: string;
  predictedDozens: number[];
  hitCount: number;
  missCount: number;
  weight: number;
  emaWeight: number;
  bayesianPrior: number;
  bayesianPosterior: number;
}

export async function savePatternMemory(data: PatternMemoryData): Promise<void> {
  const { error } = await supabase.from('pattern_memory').upsert({
    pattern_key: data.patternKey,
    predicted_dozens: JSON.stringify(data.predictedDozens),
    hit_count: data.hitCount,
    miss_count: data.missCount,
    weight: data.weight,
    ema_weight: data.emaWeight,
    bayesian_prior: data.bayesianPrior,
    bayesian_posterior: data.bayesianPosterior,
    last_seen_at: new Date().toISOString(),
  }, {
    onConflict: 'pattern_key',
  });
  if (error) {
    console.error('[DB] savePatternMemory error:', error);
  }
}

export async function loadAllPatternMemory(): Promise<PatternMemoryData[]> {
  const { data, error } = await supabase.from('pattern_memory').select('*');
  if (error) {
    console.error('[DB] loadAllPatternMemory error:', error);
    return [];
  }
  return (data || []).map(r => ({
    patternKey: r.pattern_key,
    predictedDozens: JSON.parse(r.predicted_dozens),
    hitCount: r.hit_count,
    missCount: r.miss_count,
    weight: r.weight,
    emaWeight: r.ema_weight,
    bayesianPrior: r.bayesian_prior,
    bayesianPosterior: r.bayesian_posterior,
  }));
}

export async function getPatternWeight(patternKey: string): Promise<number | null> {
  const { data, error } = await supabase
    .from('pattern_memory')
    .select('ema_weight')
    .eq('pattern_key', patternKey)
    .maybeSingle();
  if (error || !data) return null;
  return data.ema_weight;
}

export async function countPatternMemory(): Promise<number> {
  const { count, error } = await supabase
    .from('pattern_memory')
    .select('*', { count: 'exact', head: true });
  if (error) return 0;
  return count || 0;
}

/** Get all pattern memory records raw (for backup export) */
export async function getAllPatternMemoryRaw(): Promise<any[]> {
  const { data, error } = await supabase.from('pattern_memory').select('*');
  if (error) return [];
  return data || [];
}

// =============================================================================
// Miss Pattern Tracking & Prevention — THE KEY SYSTEM
// =============================================================================

/**
 * Record a miss pattern — WHAT went wrong, WHEN, and in what CONTEXT
 * This is the foundation for preventing future misses
 */
export async function recordMissPattern(
  patternKey: string,
  actualDozen: number,
  predictedDozens: number[],
  contextSnapshot: {
    entropy: number;
    gapStatus: string;
    streakStatus: string;
    patternType: string;
  },
  spinSequence: number[],
  missType: string,
  severity: number
): Promise<void> {
  // Find the pattern memory entry
  const { data: patternMemory, error: pmError } = await supabase
    .from('pattern_memory')
    .select('id')
    .eq('pattern_key', patternKey)
    .maybeSingle();

  if (pmError || !patternMemory) return;

  // Check if this exact miss pattern already exists
  const { data: existingMiss, error: findError } = await supabase
    .from('miss_patterns')
    .select('*')
    .eq('pattern_memory_id', patternMemory.id)
    .eq('actual_dozen', actualDozen)
    .eq('predicted_dozens', JSON.stringify(predictedDozens))
    .eq('miss_type', missType)
    .maybeSingle();

  if (findError) {
    console.error('[DB] recordMissPattern find error:', findError);
  }

  if (existingMiss) {
    // Update occurrence count and severity
    const newOccurrenceCount = (existingMiss.occurrence_count || 0) + 1;
    const newSeverity = Math.max(existingMiss.severity || 0, severity);
    await supabase
      .from('miss_patterns')
      .update({
        occurrence_count: newOccurrenceCount,
        severity: newSeverity,
        last_occurred_at: new Date().toISOString(),
        context_snapshot: JSON.stringify(contextSnapshot),
        spin_sequence: JSON.stringify(spinSequence),
      })
      .eq('id', existingMiss.id);
  } else {
    // Create new miss pattern
    await supabase.from('miss_patterns').insert({
      id: generateId(),
      pattern_memory_id: patternMemory.id,
      actual_dozen: actualDozen,
      predicted_dozens: JSON.stringify(predictedDozens),
      context_snapshot: JSON.stringify(contextSnapshot),
      spin_sequence: JSON.stringify(spinSequence),
      miss_type: missType,
      severity,
    });
  }
}

/**
 * Get all miss patterns for a specific pattern key
 */
export async function getMissPatternsForPattern(patternKey: string): Promise<MissPatternInfo[]> {
  const { data: patternMemory, error: pmError } = await supabase
    .from('pattern_memory')
    .select('id')
    .eq('pattern_key', patternKey)
    .maybeSingle();

  if (pmError || !patternMemory) return [];

  const { data: missPatterns, error } = await supabase
    .from('miss_patterns')
    .select('*')
    .eq('pattern_memory_id', patternMemory.id);

  if (error || !missPatterns) return [];

  return missPatterns.map(mp => ({
    patternKey,
    actualDozen: mp.actual_dozen,
    predictedDozens: JSON.parse(mp.predicted_dozens),
    contextSnapshot: JSON.parse(mp.context_snapshot),
    spinSequence: JSON.parse(mp.spin_sequence),
    missType: mp.miss_type,
    severity: mp.severity,
    occurrenceCount: mp.occurrence_count,
  }));
}

/**
 * Get the top miss patterns across ALL patterns — most frequent mistakes
 */
export async function getTopMissPatterns(limit: number = 20): Promise<MissPatternInfo[]> {
  const { data: missPatterns, error } = await supabase
    .from('miss_patterns')
    .select('*, pattern_memory!inner(pattern_key)')
    .order('occurrence_count', { ascending: false })
    .order('severity', { ascending: false })
    .limit(limit);

  if (error || !missPatterns) return [];

  return missPatterns.map((mp: any) => ({
    patternKey: mp.pattern_memory?.pattern_key || 'unknown',
    actualDozen: mp.actual_dozen,
    predictedDozens: JSON.parse(mp.predicted_dozens),
    contextSnapshot: JSON.parse(mp.context_snapshot),
    spinSequence: JSON.parse(mp.spin_sequence),
    missType: mp.miss_type,
    severity: mp.severity,
    occurrenceCount: mp.occurrence_count,
  }));
}

/**
 * Generate learning insights — the brain of the prevention system
 * Analyzes past misses and generates rules to prevent future ones
 */
export async function generateLearningInsights(
  currentContext: {
    patternType: string;
    entropy: number;
    gapStatus: string;
    streakStatus: string;
    recentSequence: number[];
  }
): Promise<LearningInsight> {
  // Get all pattern memory entries with their miss patterns
  const { data: allPatterns, error } = await supabase
    .from('pattern_memory')
    .select('*, miss_patterns(*)');

  if (error || !allPatterns) {
    return {
      totalPatterns: 0,
      totalMissPatterns: 0,
      topMissPatterns: [],
      preventionRules: [],
      confidenceAdjustment: 0,
      dozenBlacklist: [],
      dozenBoost: [],
    };
  }

  const totalPatterns = allPatterns.length;
  let totalMissPatterns = 0;
  const topMissPatterns: MissPatternInfo[] = [];
  const preventionRules: PreventionRule[] = [];
  const dozenMissCounts: Record<number, number> = { 1: 0, 2: 0, 3: 0 };
  const dozenHitCounts: Record<number, number> = { 1: 0, 2: 0, 3: 0 };

  // Analyze each pattern
  for (const pm of allPatterns) {
    const missPatterns = pm.miss_patterns || [];
    totalMissPatterns += missPatterns.length;

    for (const mp of missPatterns) {
      // Track which dozens are most frequently MISSED (actual but not predicted)
      dozenMissCounts[mp.actual_dozen] = (dozenMissCounts[mp.actual_dozen] || 0) + mp.occurrence_count;

      // Track which dozens are most frequently HIT (predicted correctly)
      const predictedDozens: number[] = JSON.parse(mp.predicted_dozens);
      if (predictedDozens.includes(mp.actual_dozen)) {
        dozenHitCounts[mp.actual_dozen] = (dozenHitCounts[mp.actual_dozen] || 0) + mp.occurrence_count;
      }

      // Only include in top misses if significant
      if (mp.occurrence_count >= 2 || mp.severity >= 0.7) {
        topMissPatterns.push({
          patternKey: pm.pattern_key,
          actualDozen: mp.actual_dozen,
          predictedDozens: JSON.parse(mp.predicted_dozens),
          contextSnapshot: JSON.parse(mp.context_snapshot),
          spinSequence: JSON.parse(mp.spin_sequence),
          missType: mp.miss_type,
          severity: mp.severity,
          occurrenceCount: mp.occurrence_count,
        });
      }

      // Check if current context matches this miss pattern's context
      const context = JSON.parse(mp.context_snapshot) as { entropy: number; gapStatus: string; streakStatus: string; patternType: string };
      const contextSimilarity = computeContextSimilarity(currentContext, context);

      if (contextSimilarity > 0.5 && mp.occurrence_count >= 2) {
        // Generate a prevention rule
        const wrongDozens = predictedDozens; // these were wrong
        const rightDozen = mp.actual_dozen; // this was the actual

        preventionRules.push({
          condition: `Pattern ${pm.pattern_key} in ${context.patternType}/${context.gapStatus} context`,
          action: `AVOID dozens ${wrongDozens.join(',')} — historically misses to D${rightDozen} (${mp.occurrence_count}x)`,
          confidence: Math.min(0.95, contextSimilarity * (0.5 + mp.occurrence_count * 0.1)),
          source: mp.miss_type,
        });
      }
    }

    // Sort and limit top miss patterns
    topMissPatterns.sort((a, b) => b.occurrenceCount - a.occurrenceCount);
  }

  // Compute dozen blacklist and boost lists
  const dozenBlacklist: number[] = [];
  const dozenBoost: number[] = [];

  for (const d of [1, 2, 3]) {
    const missRate = dozenMissCounts[d] / Math.max(1, dozenMissCounts[d] + dozenHitCounts[d]);
    if (missRate > 0.6 && dozenMissCounts[d] >= 3) {
      dozenBlacklist.push(d); // this dozen is frequently where we MISS
    }
    if (missRate < 0.3 && dozenHitCounts[d] >= 3) {
      dozenBoost.push(d); // this dozen is frequently where we HIT correctly
    }
  }

  // Compute global confidence adjustment based on recent performance
  const { data: recentPreds } = await supabase
    .from('predictions')
    .select('was_win')
    .not('was_win', 'is', null)
    .order('created_at', { ascending: false })
    .limit(20);

  let confidenceAdjustment = 0;
  if (recentPreds && recentPreds.length >= 5) {
    const recentWinRate = recentPreds.filter(p => p.was_win === true).length / recentPreds.length;
    if (recentWinRate < 0.4) confidenceAdjustment = -0.15; // losing — be more conservative
    else if (recentWinRate > 0.7) confidenceAdjustment = 0.1; // winning — can be slightly more confident
  }

  return {
    totalPatterns,
    totalMissPatterns,
    topMissPatterns: topMissPatterns.slice(0, 10),
    preventionRules: preventionRules.slice(0, 5),
    confidenceAdjustment,
    dozenBlacklist,
    dozenBoost,
  };
}

/**
 * Compute similarity between two contexts (0 to 1)
 */
function computeContextSimilarity(
  current: { patternType: string; entropy: number; gapStatus: string; streakStatus: string; recentSequence: number[] },
  historical: { entropy: number; gapStatus: string; streakStatus: string; patternType: string }
): number {
  let score = 0;

  // Pattern type match
  if (current.patternType === historical.patternType) score += 0.3;

  // Gap status match
  if (current.gapStatus === historical.gapStatus) score += 0.25;

  // Streak status match
  if (current.streakStatus === historical.streakStatus) score += 0.2;

  // Entropy similarity (within 0.3)
  if (Math.abs(current.entropy - historical.entropy) < 0.3) score += 0.25;

  return score;
}

// =============================================================================
// System Performance Tracking
// =============================================================================

export async function recordSystemPerformance(
  systemName: string,
  contextKey: string,
  win: boolean
): Promise<void> {
  // Try to find existing record
  const { data: existing, error: findError } = await supabase
    .from('system_performance')
    .select('*')
    .eq('system_name', systemName)
    .eq('context_key', contextKey)
    .maybeSingle();

  if (findError) {
    console.error('[DB] recordSystemPerformance find error:', findError);
  }

  if (existing) {
    const newTotal = existing.total + 1;
    const newWins = existing.wins + (win ? 1 : 0);
    const actualRate = newWins / newTotal;
    const emaAlpha = 0.1;
    const newEma = emaAlpha * actualRate + (1 - emaAlpha) * existing.ema_win_rate;

    await supabase
      .from('system_performance')
      .update({
        wins: newWins,
        total: newTotal,
        ema_win_rate: newEma,
      })
      .eq('id', existing.id);
  } else {
    await supabase.from('system_performance').insert({
      id: generateId(),
      system_name: systemName,
      context_key: contextKey,
      wins: win ? 1 : 0,
      total: 1,
      ema_win_rate: win ? 0.55 : 0.45, // slight starting bias
    });
  }
}

export async function getBestSystemForContext(contextKey: string): Promise<string> {
  const { data: records } = await supabase
    .from('system_performance')
    .select('*')
    .eq('context_key', contextKey)
    .gte('total', 3)
    .order('ema_win_rate', { ascending: false })
    .limit(1);

  if (records && records.length > 0 && records[0].ema_win_rate > 0.5) {
    return records[0].system_name;
  }

  // Fall back to global best
  const { data: globalBest } = await supabase
    .from('system_performance')
    .select('*')
    .gte('total', 5)
    .order('ema_win_rate', { ascending: false })
    .limit(1);

  return globalBest && globalBest.length > 0 ? globalBest[0].system_name : 'combined';
}

// =============================================================================
// Global Stats
// =============================================================================

export async function updateGlobalStat(key: string, value: string): Promise<void> {
  const { error } = await supabase.from('global_stats').upsert({
    key,
    value,
  }, {
    onConflict: 'key',
  });
  if (error) {
    console.error('[DB] updateGlobalStat error:', error);
  }
}

export async function getGlobalStat(key: string): Promise<string | null> {
  const { data, error } = await supabase
    .from('global_stats')
    .select('value')
    .eq('key', key)
    .maybeSingle();
  if (error || !data) return null;
  return data.value;
}

// =============================================================================
// Settings Persistence
// =============================================================================

export async function getSetting(key: string): Promise<string | null> {
  // Check environment variables first (Vercel/cloud friendly)
  // But treat empty string, "none", "empty" as "not set" — fall through to DB
  const envMap: Record<string, string | undefined> = {
    xgboostServerUrl: process.env.XGBOOST_SERVER_URL,
    xgboostEnabled: process.env.XGBOOST_ENABLED,
    modelVersion: process.env.XGBOOST_MODEL_VERSION,
  };
  const envValue = envMap[key];
  if (envValue !== undefined && envValue !== '' && envValue !== 'none' && envValue !== 'empty') {
    return envValue;
  }

  try {
    const { data, error } = await supabase
      .from('settings')
      .select('value')
      .eq('key', key)
      .maybeSingle();
    if (error || !data) return null;
    return data.value;
  } catch {
    return null;
  }
}

export async function setSetting(key: string, value: string): Promise<void> {
  const { error } = await supabase.from('settings').upsert({
    key,
    value,
  }, {
    onConflict: 'key',
  });
  if (error) {
    console.error('[DB] setSetting error:', error);
  }
}

export async function getAllSettings(): Promise<any[]> {
  const { data, error } = await supabase.from('settings').select('*');
  if (error) return [];
  return data || [];
}

// =============================================================================
// Miss Pattern Count
// =============================================================================

export async function countMissPatterns(): Promise<number> {
  const { count, error } = await supabase
    .from('miss_patterns')
    .select('*', { count: 'exact', head: true });
  if (error) return 0;
  return count || 0;
}

// =============================================================================
// Bulk Save: Save all engine pattern memory to DB (for persistence)
// =============================================================================

export interface PatternMemoryEntry {
  patternKey: string;
  predictedDozens: number[];
  hitCount: number;
  missCount: number;
  weight: number;
  emaWeight: number;
  bayesianPrior: number;
  bayesianPosterior: number;
}

export async function bulkSavePatternMemory(entries: PatternMemoryEntry[]): Promise<void> {
  for (const entry of entries) {
    await savePatternMemory(entry);
  }
}

// =============================================================================
// Get persistent stats for UI
// =============================================================================

export async function getPersistentStats(): Promise<{
  totalSpins: number;
  totalPredictions: number;
  totalWins: number;
  totalMisses: number;
  globalWinRate: number;
  totalPatternsLearned: number;
  totalMissPatterns: number;
  bestSystem: string;
  recentWinRate: number;
}> {
  const totalSpins = await getTotalSpinCount();
  const totalPredictions = await countPredictions({ wasWin: null }); // all verified predictions
  const totalWins = await countPredictions({ wasWin: true });
  const totalMisses = await countPredictions({ wasWin: false });

  // countPredictions({ wasWin: null }) counts ALL predictions, not just verified ones
  // We need to count verified ones specifically
  const { count: verifiedCount } = await supabase
    .from('predictions')
    .select('*', { count: 'exact', head: true })
    .not('was_win', 'is', null);

  const verifiedPredictions = verifiedCount || 0;
  const globalWinRate = verifiedPredictions > 0 ? totalWins / verifiedPredictions : 0;
  const totalPatternsLearned = await countPatternMemory();
  const totalMissPatterns = await countMissPatterns();

  // Recent win rate (last 20 verified predictions)
  const { data: recentPreds } = await supabase
    .from('predictions')
    .select('was_win')
    .not('was_win', 'is', null)
    .order('created_at', { ascending: false })
    .limit(20);

  const recentWins = recentPreds?.filter(p => p.was_win === true).length || 0;
  const recentWinRate = (recentPreds && recentPreds.length > 0) ? recentWins / recentPreds.length : 0;

  // Best system
  const bestSystem = await getBestSystemForContext('global');

  return {
    totalSpins,
    totalPredictions: verifiedPredictions,
    totalWins,
    totalMisses,
    globalWinRate,
    totalPatternsLearned,
    totalMissPatterns,
    bestSystem,
    recentWinRate,
  };
}
