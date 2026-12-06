-- Measured tuning score (FR tone blend), spec:
-- docs/superpowers/specs/2026-12-04-fr-tone-blend-design.md §1.
--
-- fr_measurements: one frequency-response curve per (component, source).
--   source  = one measurement database on one rig, e.g. 'hangout-iem-5128'.
--   curve   = { "L": [[hz, db], ...], "R": [[hz, db], ...] } (either may be absent).
--   trust   = imported (bulk import) | agent (fr-matcher) | user.
-- components.fr_tone_score / fr_score_meta: the precomputed 0-10 score the
-- recommendation route reads. The route never loads raw curves.
--
-- Not touched: components.fr_data (an older import used by the FR graph UI).
--
-- Public read; no write policies, so only the service role writes.
-- Safe to re-run.
--
-- Apply: npm run db -- -f migrations/add-fr-measurements.sql
-- Then:  npm run db:types

BEGIN;

CREATE TABLE IF NOT EXISTS fr_measurements (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  component_id UUID NOT NULL REFERENCES components(id) ON DELETE CASCADE,
  source       TEXT NOT NULL,
  source_url   TEXT NOT NULL,
  rig          TEXT,
  curve        JSONB NOT NULL,
  point_count  INT NOT NULL,
  trust        TEXT NOT NULL CHECK (trust IN ('imported', 'agent', 'user')),
  fetched_at   TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (component_id, source)
);

ALTER TABLE fr_measurements ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Public read access for fr_measurements" ON fr_measurements;
CREATE POLICY "Public read access for fr_measurements" ON fr_measurements
  FOR SELECT TO anon, authenticated USING (true);

ALTER TABLE components ADD COLUMN IF NOT EXISTS fr_tone_score NUMERIC;
ALTER TABLE components ADD COLUMN IF NOT EXISTS fr_score_meta JSONB;

COMMIT;
