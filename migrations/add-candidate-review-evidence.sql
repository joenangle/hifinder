-- Evidence behind each candidate-review verdict.
--
-- The candidate review pipeline (fetch raw pages, mechanical value check,
-- AI verdict, strict approval gate) stores what it saw and why it decided
-- as jsonb on the candidate row, so the admin UI can show the evidence next
-- to the verdict. Additive and nullable: existing rows are unaffected.
--
-- Apply: npm run db -- -f migrations/add-candidate-review-evidence.sql

ALTER TABLE new_component_candidates
  ADD COLUMN IF NOT EXISTS review_evidence jsonb;

COMMENT ON COLUMN new_component_candidates.review_evidence IS
  'Evidence and reasoning behind the candidate-review verdict (sources, value checks, AI verdict).';
