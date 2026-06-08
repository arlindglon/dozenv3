-- =============================================================================
-- Roulette AI Prediction Engine - Supabase PostgreSQL Schema
-- =============================================================================
-- HOW TO USE:
-- 1. Go to https://supabase.com/dashboard
-- 2. Select your project
-- 3. Click "SQL Editor" in the left sidebar
-- 4. Paste this ENTIRE script and click "Run"
-- 5. All tables, indexes, and triggers will be created automatically
-- =============================================================================

-- Enable UUID extension (needed for gen_random_uuid)
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- =============================================================================
-- TABLES
-- =============================================================================

-- Every spin entered by users - the core data
CREATE TABLE IF NOT EXISTS spins (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  number INTEGER NOT NULL,
  dozen INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Every prediction made by the AI system
CREATE TABLE IF NOT EXISTS predictions (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  spin_id TEXT NOT NULL REFERENCES spins(id) ON DELETE CASCADE,
  predicted_dozens TEXT NOT NULL,
  pattern_type TEXT NOT NULL,
  confidence DOUBLE PRECISION NOT NULL,
  source TEXT NOT NULL,
  system_label TEXT NOT NULL,
  was_win BOOLEAN,
  verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  verified_by_spin_id TEXT REFERENCES spins(id) ON DELETE SET NULL
);

-- Pattern memory - persistent learning across sessions
CREATE TABLE IF NOT EXISTS pattern_memory (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  pattern_key TEXT UNIQUE NOT NULL,
  predicted_dozens TEXT NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 0,
  miss_count INTEGER NOT NULL DEFAULT 0,
  weight DOUBLE PRECISION NOT NULL DEFAULT 1.0,
  ema_weight DOUBLE PRECISION NOT NULL DEFAULT 1.0,
  bayesian_prior DOUBLE PRECISION NOT NULL DEFAULT 0.333,
  bayesian_posterior DOUBLE PRECISION NOT NULL DEFAULT 0.333,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Miss Pattern tracking - WHAT went wrong and WHY
CREATE TABLE IF NOT EXISTS miss_patterns (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  pattern_memory_id TEXT NOT NULL REFERENCES pattern_memory(id) ON DELETE CASCADE,
  actual_dozen INTEGER NOT NULL,
  predicted_dozens TEXT NOT NULL,
  context_snapshot TEXT NOT NULL,
  spin_sequence TEXT NOT NULL,
  miss_type TEXT NOT NULL,
  severity DOUBLE PRECISION NOT NULL,
  occurrence_count INTEGER NOT NULL DEFAULT 1,
  last_occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- System performance tracking - which AI system works best when
CREATE TABLE IF NOT EXISTS system_performance (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  system_name TEXT NOT NULL,
  context_key TEXT NOT NULL,
  wins INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL DEFAULT 0,
  ema_win_rate DOUBLE PRECISION NOT NULL DEFAULT 0.5,
  last_updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (system_name, context_key)
);

-- Global stats - aggregate statistics persisted across sessions
CREATE TABLE IF NOT EXISTS global_stats (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  key TEXT UNIQUE NOT NULL,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Settings - persistent configuration
CREATE TABLE IF NOT EXISTS settings (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  key TEXT UNIQUE NOT NULL,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- XGBoost Model Training History
CREATE TABLE IF NOT EXISTS xgboost_training_logs (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  model_version TEXT NOT NULL,
  training_spins INTEGER NOT NULL,
  accuracy DOUBLE PRECISION NOT NULL DEFAULT 0,
  features TEXT NOT NULL,
  hyperparams TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT false,
  trained_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- =============================================================================
-- INDEXES
-- =============================================================================

CREATE INDEX IF NOT EXISTS idx_predictions_was_win ON predictions (was_win);
CREATE INDEX IF NOT EXISTS idx_predictions_pattern_type ON predictions (pattern_type);
CREATE INDEX IF NOT EXISTS idx_predictions_system_label ON predictions (system_label);
CREATE INDEX IF NOT EXISTS idx_predictions_created_at ON predictions (created_at);
CREATE INDEX IF NOT EXISTS idx_predictions_spin_id ON predictions (spin_id);
CREATE INDEX IF NOT EXISTS idx_pattern_memory_pattern_key ON pattern_memory (pattern_key);
CREATE INDEX IF NOT EXISTS idx_pattern_memory_weight ON pattern_memory (weight);
CREATE INDEX IF NOT EXISTS idx_miss_patterns_miss_type ON miss_patterns (miss_type);
CREATE INDEX IF NOT EXISTS idx_miss_patterns_actual_dozen ON miss_patterns (actual_dozen);
CREATE INDEX IF NOT EXISTS idx_miss_patterns_occurrence_count ON miss_patterns (occurrence_count);
CREATE INDEX IF NOT EXISTS idx_miss_patterns_pattern_memory_id ON miss_patterns (pattern_memory_id);
CREATE INDEX IF NOT EXISTS idx_system_performance_system_name ON system_performance (system_name);
CREATE INDEX IF NOT EXISTS idx_system_performance_ema_win_rate ON system_performance (ema_win_rate);
CREATE INDEX IF NOT EXISTS idx_spins_created_at ON spins (created_at);
CREATE INDEX IF NOT EXISTS idx_spins_session_id ON spins (session_id);

-- =============================================================================
-- AUTO-UPDATE TRIGGERS (replaces Prisma @updatedAt)
-- =============================================================================

CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = now();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trigger_pattern_memory_updated_at
  BEFORE UPDATE ON pattern_memory
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER trigger_miss_patterns_updated_at
  BEFORE UPDATE ON miss_patterns
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER trigger_system_performance_updated_at
  BEFORE UPDATE ON system_performance
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER trigger_global_stats_updated_at
  BEFORE UPDATE ON global_stats
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER trigger_settings_updated_at
  BEFORE UPDATE ON settings
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- =============================================================================
-- ROW LEVEL SECURITY (RLS) - Service role bypasses this automatically
-- =============================================================================

ALTER TABLE spins ENABLE ROW LEVEL SECURITY;
ALTER TABLE predictions ENABLE ROW LEVEL SECURITY;
ALTER TABLE pattern_memory ENABLE ROW LEVEL SECURITY;
ALTER TABLE miss_patterns ENABLE ROW LEVEL SECURITY;
ALTER TABLE system_performance ENABLE ROW LEVEL SECURITY;
ALTER TABLE global_stats ENABLE ROW LEVEL SECURITY;
ALTER TABLE settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE xgboost_training_logs ENABLE ROW LEVEL SECURITY;

-- Policy: Allow service role full access (service role key bypasses RLS by default,
-- but we add explicit policies for clarity)
CREATE POLICY "Allow full access to spins" ON spins FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY "Allow full access to predictions" ON predictions FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY "Allow full access to pattern_memory" ON pattern_memory FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY "Allow full access to miss_patterns" ON miss_patterns FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY "Allow full access to system_performance" ON system_performance FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY "Allow full access to global_stats" ON global_stats FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY "Allow full access to settings" ON settings FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY "Allow full access to xgboost_training_logs" ON xgboost_training_logs FOR ALL USING (true) WITH CHECK (true);

-- =============================================================================
-- DONE! Your Supabase database is ready.
-- =============================================================================
