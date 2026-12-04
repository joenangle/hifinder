# Measured Tuning Score (FR tone blend) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn stored frequency-response curves into a 0–10 `fr_tone_score` and blend it into the tone slot of the headphone/IEM expert score, gated by agreement with Crinacle's tone grades.

**Architecture:** Curves live in a new `fr_measurements` table. Pure TS modules (`src/lib/fr/*`, `src/lib/fr-scoring.ts`) resample, normalize and featurize curves, fit a small linear model, and run a repeated-split Spearman gate. A recompute script writes the score onto `components`. The recommendation route reads only that precomputed column through one new pure function, `computeHeadphoneExpertScore`, which keeps today's behavior exactly while a category's blend weight is 0.

**Tech Stack:** Next.js 16 / TypeScript 5, Supabase Postgres (`npm run db`), vitest, tsx scripts.

**Spec:** `docs/superpowers/specs/2026-12-04-fr-tone-blend-design.md` (read it first). The agent work is a separate plan: `docs/superpowers/plans/2026-12-04-fr-finder-agent-ladder.md`.

## Global Constraints

- Scoring version becomes **v3.6**. Update CLAUDE.md's "Recommendation Scoring" section in Task 7.
- The route never loads raw curves. It reads `components.fr_tone_score` only.
- Published Harman coefficients are **not** used (unverified). Coefficients are fitted (§3.4 of the spec).
- Gate: **200** fixed-seed half-splits, gated per category on the **median** held-out Spearman ρ vs `crin_tone`. ≥ 0.5 → blend weight **0.5**; 0.3–0.5 → **0.25**; < 0.3 → **0** (off). Rank substitution only if the median ρ vs `crin_rank` ≥ **0.5**. The shipped coefficients are refit on all overlap rows.
- `frOnlyMultiplier` = **0.9**; `noExpertDataMultiplier` stays **0.85**; `calculateExpertConfidence` keeps counting **Crinacle fields only**.
- Merge bar: mean gold-scenario nDCG@5 may not drop by more than **0.02**.
- Sources: `hangout-iem-5128` (`https://graph.hangout.audio/iem/5128/`) and `hangout-cans` (`https://graph.hangout.audio/headphones/`). Approved by Joe 2026-12-04. Show attribution and a link wherever a measured score appears.
- DB writes default to dry run; `-- --execute` writes. SQL with string literals runs via `npm run db -- -f file.sql`.
- US English in all copy.

## Review Focus

1. **A category whose blend weight is 0 must rank exactly as it does today.** That is the default until the gate passes, and every non-headphone path depends on it. Test: Task 6 `legacy parity`.
2. **Malformed curves** (too few points, NaN, unsorted Hz, missing 500 Hz–1 kHz band) must yield `null`, never a number. Agent-sourced data will hit this. Test: Task 3 `scoreCurve returns null for malformed input`.
3. **A product with measurements from two sources** must score deterministically: prefer `trust='imported'`, then the newest `fetched_at`. Test: Task 5 `pickMeasurement`.
4. **Predictions outside 0–10** (extrapolation on odd curves) must clamp. Test: Task 3 `predictTone clamps`.
5. **`fr_tone_score` on a non-headphone row** (data error) must be ignored. Test: Task 6 `ignores fr on electronics` (the route only calls the function for cans/iems; the test pins that the function returns the legacy result when `cfg` is the OFF config).

---

### Task 1: Storage migration

**Files:**
- Create: `migrations/add-fr-measurements.sql`
- Modify: `src/types/supabase.ts` (regenerated, not hand-edited)

**Interfaces:**
- Produces: table `fr_measurements(id uuid pk default gen_random_uuid(), component_id uuid not null references components(id) on delete cascade, source text not null, source_url text not null, rig text, curve jsonb not null, point_count int not null, trust text not null check (trust in ('imported','agent','user')), fetched_at timestamptz, created_at timestamptz not null default now(), unique (component_id, source))`. Columns `components.fr_tone_score numeric` and `components.fr_score_meta jsonb`. `curve` shape: `{ "L": [[hz, db], ...], "R": [[hz, db], ...] }` (either channel may be absent).

- [ ] **Step 1:** Write the migration in the repo's style (header comment with the run command, `BEGIN;`…`COMMIT;`, safe to re-run: `IF NOT EXISTS`). Enable RLS, and add one `SELECT` policy for `anon, authenticated` using `(true)`. No write policies: only the service role writes.
- [ ] **Step 2:** Run `npm run db -- -f migrations/add-fr-measurements.sql`. Expected: `COMMIT`, no errors.
- [ ] **Step 3:** Verify: `npm run db "SELECT count(*) FROM fr_measurements"` → `0`; `npm run db "SELECT fr_tone_score FROM components LIMIT 1"` → one null row.
- [ ] **Step 4:** `npm run db:types`, then `npm run type-check`. Expected: passes, and `fr_measurements` appears in `src/types/supabase.ts`.
- [ ] **Step 5:** Commit: `feat(fr): fr_measurements table and fr_tone_score columns`.

### Task 2: Curve parsing + import of the 216 matched files

**Files:**
- Create: `src/lib/fr/curve.ts`, `src/lib/__tests__/fr-curve.test.ts`, `scripts/import-fr-measurements.ts`
- Modify: `package.json` (script `"import:fr": "tsx scripts/import-fr-measurements.ts"`)

**Interfaces:**
- Produces (in `src/lib/fr/curve.ts`):
  - `type Point = [hz: number, db: number]`; `type Curve = Point[]`
  - `interface StoredCurve { L?: Curve; R?: Curve }`
  - `parseSampleFile(json: unknown): { dbId: string | null; name: string; curve: StoredCurve } | null`. Reads `db_id`, `name`, and `channels[*].full` from `data/crinacle-fr-samples/*.json`. The two channel keys map to L and R in file order.
  - `isValidCurve(c: Curve): boolean`. True when ≥ 50 points, all finite, Hz strictly increasing, and both ≥ 20 Hz and ≥ 10 kHz covered.
  - `averageChannels(c: StoredCurve): Curve | null`. Averages dB per point when both channels exist, otherwise uses the valid one. Null if neither is valid.
  - `FR_GRID: number[]`. 100 log-spaced Hz values from 20 to 20000 inclusive.
  - `resampleToGrid(c: Curve): number[]`. Linear interpolation in log-Hz.
  - `normalizeMidband(dbOnGrid: number[]): number[]`. Subtracts the mean over grid points in [500, 1000] Hz.
  - `FR_SOURCES = { 'hangout-iem-5128': 'https://graph.hangout.audio/iem/5128/', 'hangout-cans': 'https://graph.hangout.audio/headphones/' } as const`

- [ ] **Step 1: Write failing tests** in `fr-curve.test.ts`:
  - `parseSampleFile` on a minimal object `{ db_id: 'x', name: 'N', channels: { a: { full: [[20,70],[1000,80]] }, b: { full: [[20,72],[1000,82]] } } }` → `{ dbId: 'x', name: 'N', curve: { L: [[20,70],[1000,80]], R: [[20,72],[1000,82]] } }`; returns `null` for `{}`.
  - `isValidCurve` is false for 10 points, for a NaN entry, and for decreasing Hz; true for 100 log-spaced points from 20 Hz to 20 kHz.
  - `averageChannels` with L = 70 dB flat and R = 72 dB flat → 71 dB flat; with only R valid → R.
  - `FR_GRID.length === 100`, `FR_GRID[0] === 20`, `FR_GRID[99] === 20000`.
  - `normalizeMidband` of a flat 80 dB curve → all 0; of a +1 dB/octave tilt → mean over 500–1000 Hz ≈ 0 (±1e-9).
- [ ] **Step 2:** `npx vitest run src/lib/__tests__/fr-curve.test.ts` → FAIL (module missing).
- [ ] **Step 3:** Implement `src/lib/fr/curve.ts` to the signatures above.
- [ ] **Step 4:** Same command → PASS.
- [ ] **Step 5:** Write `scripts/import-fr-measurements.ts`, following `scripts/seed-stereo-catalog.ts`: `import './eval/load-env'` first, a service-role client, dry run unless `--execute`. For each file: parse, average-validate, and look up `components` by `db_id`. Source by the component's category: `iems` → `hangout-iem-5128`, `cans` → `hangout-cans`. `source_url` comes from `FR_SOURCES`; `trust: 'imported'`; `fetched_at: null` (the true fetch date is unknown); `rig`: `'B&K 5128'` for IEMs, `null` for cans. Upsert on `(component_id, source)`. Print: matched, inserted/updated, and the unmatched list (file name + name + reason), never guessed.
- [ ] **Step 6:** `npm run import:fr` (dry run). Expected: **216 matched**, 26 listed as unmatched or without `db_id`. Any other count: stop and investigate before `--execute`.
- [ ] **Step 7:** `npm run import:fr -- --execute`, then `npm run db "SELECT source, count(*) FROM fr_measurements GROUP BY 1"` → `hangout-cans 123`, `hangout-iem-5128 93`.
- [ ] **Step 8:** Commit: `feat(fr): curve parsing and import of Crinacle FR samples`.

### Task 3: Features, stats and the curve score

**Files:**
- Create: `src/lib/fr/stats.ts`, `src/lib/fr-scoring.ts`, `src/lib/__tests__/fr-stats.test.ts`, `src/lib/__tests__/fr-scoring.test.ts`

**Interfaces:**
- Consumes: `Curve`, `StoredCurve`, `FR_GRID`, `resampleToGrid`, `normalizeMidband`, `averageChannels`, `isValidCurve` (Task 2).
- Produces (`src/lib/fr/stats.ts`):
  - `spearman(a: number[], b: number[]): number` (average ranks for ties; returns `NaN` if n < 3)
  - `fitLinear(X: number[][], y: number[]): number[]`. OLS with an intercept prepended: returns `[b0, b1..bk]`.
  - `mulberry32(seed: number): () => number`
  - `median(xs: number[]): number`; `percentile(xs: number[], p: number): number`
- Produces (`src/lib/fr-scoring.ts`):
  - `type FrCategory = 'cans' | 'iems'`
  - `interface FrFeatures { sd: number; slope: number; mae: number }`
  - `interface FrCategoryModel { coefficients: [number, number, number, number]; references: Record<string, number[]>; offset: number[] | null; blendWeight: number; substituteRank: boolean; gate: GateStats }`
  - `interface GateStats { n: number; medianRho: number; p5: number; p95: number; mae: number; medianRhoRank: number; offsetUsed: boolean }`
  - `interface FrModel { version: string; fittedAt: string; categories: Partial<Record<FrCategory, FrCategoryModel>> }`
  - `curveToGrid(c: StoredCurve): number[] | null`. Average, validate, resample, normalize. Null if invalid.
  - `extractFeatures(grid: number[], reference: number[], offset: number[] | null): FrFeatures`. error = grid − (reference + offset). Over grid points with 20 ≤ Hz ≤ 10000: `sd` = std dev of error, `slope` = least-squares slope of error vs log10(Hz) (dB per decade), `mae` = mean |error|.
  - `predictTone(f: FrFeatures, coefficients: [number, number, number, number]): number`. `b0 + b1·sd + b2·slope + b3·mae`, clamped to [0, 10].
  - `scoreCurve(c: StoredCurve, category: FrCategory, source: string, model: FrModel): number | null`. Null if the curve is invalid, or there's no model for the category, or no reference for the source.

- [ ] **Step 1: Write failing tests** in `fr-stats.test.ts`:
  - `spearman([1,2,3,4],[10,20,30,40]) === 1`; reversed → `-1`; `spearman([1,1,2],[1,2,3])` is finite; n = 2 → `NaN`.
  - `fitLinear` on y = 2 + 3·x1 − x2 (exact, 10 rows) → `[2, 3, -1]` within 1e-6.
  - `mulberry32(42)` gives the same first 3 values on two instances.
  - `median([3,1,2]) === 2`; `percentile([1..100], 5)` ≈ 5.
- [ ] **Step 2: Write failing tests** in `fr-scoring.test.ts`:
  - `extractFeatures(ref, ref, null)` → sd, slope, mae all 0 (±1e-9).
  - A grid equal to ref + a tilt of 1 dB/octave → `slope` ≈ 3.32 dB/decade (±0.05) and `sd > 0`.
  - `predictTone clamps`: coefficients `[50,0,0,0]` → 10; `[-5,0,0,0]` → 0.
  - `scoreCurve returns null for malformed input`: an empty curve, a NaN point, and a model without the category each → `null`.
- [ ] **Step 3:** `npx vitest run src/lib/__tests__/fr-stats.test.ts src/lib/__tests__/fr-scoring.test.ts` → FAIL.
- [ ] **Step 4:** Implement both modules (OLS through the normal equations is enough at k = 3).
- [ ] **Step 5:** Same command → PASS.
- [ ] **Step 6:** Commit: `feat(fr): curve features, stats helpers and scoreCurve`.

### Task 4: Fit + agreement gate

**Files:**
- Modify: `src/lib/fr-scoring.ts`, `src/lib/__tests__/fr-scoring.test.ts`
- Create: `scripts/fr-gate.ts`, `src/lib/fr-scoring.model.json` (written by the script)
- Modify: `package.json` (script `"fr:gate": "tsx scripts/fr-gate.ts"`)

**Interfaces:**
- Produces:
  - `interface FrSample { componentId: string; category: FrCategory; source: string; grid: number[]; crinTone: string | null; crinRank: string | null }`
  - `buildReferences(samples: FrSample[]): Record<string, number[]>`. Per-source, per-grid-point median.
  - `buildOffset(samples: FrSample[], refs: Record<string, number[]>): number[] | null`. Mean of (grid − ref[source]) over samples whose `gradeToNumeric(crinTone) ≥ 8.0`. Null if there are fewer than 5 such samples.
  - `runGate(samples: FrSample[], opts: { splits: number; seed: number }): Record<FrCategory, GateStats>`. Per category, only rows with `crinTone`. For each split: shuffle with `mulberry32`, fit references/offset/coefficients on half A, compute ρ(pred, gradeToNumeric(tone)) and ρ(pred, gradeToNumeric(rank)) on half B. Run the whole loop with and without the offset, and keep the variant with the higher median tone ρ (`offsetUsed`).
  - `gateDecision(s: GateStats): { blendWeight: 0 | 0.25 | 0.5; substituteRank: boolean }`
  - `buildModel(samples: FrSample[], gate: Record<FrCategory, GateStats>, version: string): FrModel`. Refits on all of each category's rows with the gate's chosen offset variant.

- [ ] **Step 1: Write failing tests:**
  - `gateDecision`: medianRho 0.62 → `{0.5, …}`; 0.41 → 0.25; 0.12 → 0. `substituteRank` is true only when medianRhoRank ≥ 0.5.
  - `runGate` on 40 synthetic samples, where tone grade is a deterministic function of the curve tilt (the steeper the tilt, the worse the grade), gives medianRho > 0.8. The same seed twice gives identical `GateStats`.
  - `buildReferences` of two sources keeps them separate (two keys).
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5:** Write `scripts/fr-gate.ts`. Load all `fr_measurements` joined with each component's category, `crin_tone` and `crin_rank`; convert with `curveToGrid`; `runGate(samples, { splits: 200, seed: 20261204 })`. Print a table per category: n, median ρ (tone), p5–p95, MAE, median ρ (rank), offset used, and `gateDecision`. With `--write`, call `buildModel` (version `fr-1`) and write `src/lib/fr-scoring.model.json` with `blendWeight` / `substituteRank` from `gateDecision`.
- [ ] **Step 6:** `npm run fr:gate`. Expected n: cans ≈ 87, IEMs ≈ 66. **Paste the printed table into the PR description.** If both categories decide 0, stop the plan here and report to Joe (spec §4).
- [ ] **Step 7:** `npm run fr:gate -- --write`, then commit the script, code and `fr-scoring.model.json`: `feat(fr): fitted tone model and agreement gate`.

### Task 5: Recompute `fr_tone_score`

**Files:**
- Create: `scripts/fr-recompute-scores.ts`
- Modify: `src/lib/fr-scoring.ts` (add `pickMeasurement`), `src/lib/__tests__/fr-scoring.test.ts`, `package.json` (`"fr:recompute": "tsx scripts/fr-recompute-scores.ts"`)

**Interfaces:**
- Produces: `pickMeasurement<T extends { trust: string; fetched_at: string | null }>(rows: T[]): T | null`. Prefers `trust === 'imported'`, then the newest `fetched_at` (nulls last), then the first row.
- `fr_score_meta` shape: `{ source: string, modelVersion: string, computedAt: string }`.

- [ ] **Step 1:** Failing test `pickMeasurement`: [agent newer, imported older] → imported; [agent 2026-01, agent 2026-06] → 2026-06; [] → null.
- [ ] **Step 2:** Run → FAIL; implement; run → PASS.
- [ ] **Step 3:** Script: dry run unless `--execute`. For every component with measurements, `pickMeasurement` → `scoreCurve(..., model)` from the committed JSON → write `fr_tone_score` (rounded to 2 decimals) and `fr_score_meta`. Components whose score is `null` get both columns set to null. Print counts per category and the 5 highest and 5 lowest scored names.
- [ ] **Step 4:** `npm run fr:recompute` (dry run). Sanity-check the top/bottom names with Joe *before* `--execute`. This is an eyeball check, not a gate.
- [ ] **Step 5:** `npm run fr:recompute -- --execute`; `npm run db "SELECT count(*) FROM components WHERE fr_tone_score IS NOT NULL"` → ≈ 216.
- [ ] **Step 6:** Commit: `feat(fr): recompute script for fr_tone_score`.

### Task 6: Blend into the expert score (behavior-neutral until enabled)

**Files:**
- Modify: `src/types/audio.ts:29-35` (`ScoringComponent` gains `fr_tone_score?: number | null`)
- Modify: `src/lib/crinacle-scoring.ts`, `src/lib/__tests__/crinacle-scoring.test.ts`
- Modify: `src/app/api/recommendations/v2/route.ts` (`SCORING_CONFIG` ~L55, expert block ~L784–817, select list ~L1279, output object ~L844)

**Interfaces:**
- Produces (in `crinacle-scoring.ts`):
  - `calculateExpertScore(component: ScoringComponent, overrides?: { tone?: number; rank?: number }): number`. Overrides replace the numeric tone/rank slot; existing callers are unchanged.
  - `blendTone(crinTone: string | null | undefined, frTone: number | null | undefined, weight: number): number`. **Joe writes this body** (see Step 3).
  - `interface FrCategoryConfig { blendWeight: number; substituteRank: boolean }`; `FR_OFF: FrCategoryConfig = { blendWeight: 0, substituteRank: false }`
  - `computeHeadphoneExpertScore(c: ScoringComponent, cfg: FrCategoryConfig, m: { noExpertData: number; frOnly: number }): { expertScore: number; hasThinExpertData: boolean; frOnly: boolean }`
- Route: `SCORING_CONFIG.frOnlyMultiplier: 0.9`. The cans/iems config comes from `fr-scoring.model.json` (`categories[cat]?.blendWeight ?? 0`, `substituteRank ?? false`). Select `fr_tone_score` and `fr_score_meta`. Each output component gains `frOnly` and `frToneScore` / `frSourceUrl` (for the UI).

- [ ] **Step 1: Write failing tests** in `crinacle-scoring.test.ts` (`m = { noExpertData: 0.85, frOnly: 0.9 }`):
  - `legacy parity`: with `FR_OFF`, for (a) Susvara S/S/S/1, (b) a 2-field row, (c) no data, and (d) no data but `fr_tone_score: 8`, the result equals today's route math: `calculateExpertScore × calculateExpertConfidence`, or `5 × 0.85 = 4.25` for no data. `frOnly` is false in every case.
  - FR-only, `{blendWeight: 0.5, substituteRank: true}`, fr 8 → `expertScore` ≈ **6.12**, `frOnly: true`, `hasThinExpertData: true`.
  - Same with `substituteRank: false` → ≈ **5.31**.
  - Both present: crin_tone `A` (8.0), fr 6, weight 0.5, all four Crinacle fields → equals `calculateExpertScore(c, { tone: 7.0 }) × 1.0`.
  - `ignores fr on electronics`: the route only calls this for cans/iems, so pin that with `FR_OFF` a SINAD-only row gives the same result as the legacy expression.
  - `blendTone`: (A, 6, 0.5) → 7.0; (A, null, 0.5) → 8.0; (null, 6, 0.5) → 6.0; (null, null, 0.5) → 5.0; (A, 6, 0) → 8.0.
- [ ] **Step 2:** Run `npx vitest run src/lib/__tests__/crinacle-scoring.test.ts` → FAIL.
- [ ] **Step 3: Learn-by-doing hand-off.** Implement everything except `blendTone`. Leave it as a stub that throws, with a single `TODO(human)` comment above it, and ask Joe to write its body (5–10 lines) using the Learn by Doing format. Context: the tone slot is 30% of the expert score. Guidance: what each missing-side case should return, and why weight 0 must mean "Crinacle only". Wait for Joe's code before continuing.
- [ ] **Step 4:** Run → PASS (including Joe's `blendTone` cases).
- [ ] **Step 5:** Before touching the route, run `npm run eval:reco -- --json > /tmp/pre-wire.json`. Then wire it: replace the headphone branches (~L794–804) with `computeHeadphoneExpertScore`, and leave the electronics branches untouched. Add `frOnlyMultiplier`, the select columns and the output fields.
- [ ] **Step 6:** `npm test && npm run type-check` → all pass. Set both categories' `blendWeight` to 0 in `fr-scoring.model.json` **locally**, then run `npm run eval:reco -- --baseline /tmp/pre-wire.json`. Expected: **every delta 0.0000** (wiring alone changes nothing). Then restore the JSON with `git checkout src/lib/fr-scoring.model.json`.
- [ ] **Step 7:** Commit: `feat(reco): computeHeadphoneExpertScore with FR tone blend (v3.6)`.

### Task 7: Gold labels, eval bar, enable, docs

**Files:**
- Modify: `scripts/eval/fixtures.ts` (`gold` on the 8 cans/iems scenarios), `src/lib/fr-scoring.model.json` (if weights are lowered), `CLAUDE.md` (scoring section → v3.6), memory index (handled in the session, not in git)

- [ ] **Step 1: Joe supplies gold labels.** For each of the 8 headphone/IEM `SCENARIOS`, print the current top 15 with `scripts/_rank-snapshot.ts`. Joe grades ≥ 5 per scenario, 0–3, using `normalizeKey(brand, name)` keys, **from their own judgment, not from Crinacle grades**. Add the labels as `gold`.
- [ ] **Step 2:** With FR weights forced to 0 (local edit of the JSON, not committed), run `npm run eval:reco -- --json > /tmp/pre-fr.json`.
- [ ] **Step 3:** Restore the gate's weights and run `npm run eval:reco -- --baseline /tmp/pre-fr.json`. **Bar:** the mean nDCG@5 delta over the 8 gold scenarios must be ≥ −0.02. If it's lower, halve that category's `blendWeight` in the JSON and rerun once. If it still fails, set that category to 0 and report.
- [ ] **Step 4:** Rank-snapshot diff (top 10 before/after) for `cans-300-neutral`, `iems-100-neutral` and `iems-500-bright`, pasted into the PR.
- [ ] **Step 5:** Update CLAUDE.md's "Recommendation Scoring": v3.6, the FR tone blend (tone slot, per-category weights from `fr-scoring.model.json`), the FR-only path ×0.9, how to rerun `fr:gate` / `fr:recompute`, and the eval caveat that gold labels now exist.
- [ ] **Step 6:** `npm test && npm run type-check && npm run lint` → pass. Commit: `feat(reco): enable FR tone blend (v3.6) with gold-label eval`.

### Task 8: UI: measured tuning line and chip

**Files:**
- Modify: `src/lib/recommendation-reasons.ts` (~L33 input type, ~L165 chip), `src/lib/__tests__/recommendation-reasons.test.ts`
- Modify: `src/components/recommendations/ExpertAnalysisPanel.tsx`, `src/components/recommendations/HeadphoneCard.tsx` (pass-through props)

**Interfaces:**
- Consumes: `frOnly`, `frToneScore`, `frSourceUrl` from Task 6's route output.

- [ ] **Step 1: Failing test:** when `frOnly: true` and `hasThinExpertData: true`, chips include `{ label: 'Measured tuning only', tone: 'expert' }` and **not** 'Limited data'. The existing 'Limited data' test still passes when `frOnly` is false.
- [ ] **Step 2:** Run → FAIL; implement; run → PASS.
- [ ] **Step 3:** `ExpertAnalysisPanel`: when `frToneScore` is present, render a line "Measured tuning: {score}/10", with "Measurements: Crinacle" linking to `frSourceUrl` (`target="_blank" rel="noopener noreferrer"`). Grade badges are unchanged.
- [ ] **Step 4:** Visual check with the `run` skill: open `/recommendations` for an IEM budget where an FR-only product appears, and screenshot the card. Confirm the chip and line render in light and dark themes.
- [ ] **Step 5:** `npm test && npm run type-check && npm run lint`. Commit: `feat(ui): show measured tuning score and source`.
