# Measured Tuning Score (FR tone blend) + fr-finder agent — Design

Date: 2026-12-04 · Status: draft for approval · Branch: `claude/fr-tone-blend`

## Intent

The headphone/IEM catalogue has stopped growing and is losing its expert signal.
Crinacle no longer publishes letter grades, so **every headphone added since
Q4 2025 (36 of 36) has no `crin_rank`**, and any new model falls back to neutral
defaults with a ×0.85 penalty on the 55%-weighted expert term. Adding newer models
is pointless until they can earn a real score.

Frequency-response (FR) measurements are still published for new models. A score
computed from an FR curve puts old and new products on one scale. Option 2
("blend") uses that score **in the tone slot** of the existing expert formula,
alongside Crinacle grades where they exist.

Second intent, equal weight: **Joe is learning to build and run agents** in order
to automate tasks and workflows. The data-collection agent is built as a guided
ladder (below), with Joe hands-on for the decision-heavy parts. The lessons have
to carry over to agent work outside HiFinder.

## Goals

1. Products with an FR measurement get a `fr_tone_score` (0–10, Crinacle scale).
2. The expert score blends it into the tone slot. FR-only products stop being
   scored as "no data".
3. A gated rollout: the score ships only if it agrees with Crinacle's tone grades
   on held-out products.
4. An `fr-finder` agent that finds measurement sources for products that lack
   them, with a test set, a code validator, batch running with measured cost,
   and a schedule.
5. Joe can explain and repeat each rung of the ladder on a different problem.

## Non-goals

- Replacing Crinacle grades (option 3). Revisit with the agreement numbers in hand.
- Scoring technicalities, comfort or build from FR. A curve measures tuning only.
- Reviewer verdicts, RTINGS or ASR headphone scores (option B). That is a later project.
- Finding *new products* (the candidate pipeline's job). fr-finder only finds
  measurements for products already in the catalogue.
- DACs and amps. They already have SINAD.

## Anti-goals (failure even if it "works")

- Rankings that get quietly worse because the eval can't see expert-score changes
  (the proxy is circular, see `scripts/eval/README.md`).
- Constants that look plausible but are made up, e.g. Harman coefficients copied
  from memory.
- An agent whose output is trusted without a code check, or whose cost is unknown.
- Curves from different rigs or sources scored as though they were comparable.
- Joe ends up with working code but no ability to build it again.

## Constraints

- The scoring source of truth stays `filterAndScoreComponents` in
  `src/app/api/recommendations/v2/route.ts` and `src/lib/crinacle-scoring.ts`.
  This becomes **v3.6**, and CLAUDE.md's scoring section is updated.
- The route must not load raw curves per request. It reads a precomputed score column.
- Every external measurement keeps a `source_url`. Use only sources Joe approves,
  and respect robots.txt and site terms.
- Agents that read untrusted web pages get web tools only, never file or DB
  access (the `candidate-verifier` pattern).
- Agent token spend is measured with `ccusage`. The earlier verifier cost ~100k
  tokens per item, which is the planning figure until fr-finder is measured.
- US English in copy and docs. Direct SQL through `npm run db -- -f` for string
  literals.

## Approaches considered

| | Approach | Trade-off | Decision |
|---|---|---|---|
| 1 | Fill gaps only: FR score used only where Crinacle is absent | Smallest ranking change; two sources never meet, so no calibration | Not picked |
| **2** | **Blend: FR score fills the tone slot, mixed with `crin_tone` where both exist** | Moderate ranking movement; needs calibration onto Crinacle's scale; builds all the data work option 3 would need | **Picked by Joe** |
| 3 | Replace: FR-only expert score | Consistent long term; drops the tech signal with no replacement; needs ~327 more curves first; v4.0-sized UI change | Deferred; option 2 is a step toward it |

Why 2: it gets new products a real score now, keeps Crinacle's judgment where it
exists, and lets the 1-or-3 question be settled with data later.

## Current state (verified 2026-12-04)

- 543 cans/IEMs. 252 FR files in `data/crinacle-fr-samples/`, all from source
  `activePhones` (Crinacle's graph tool), 480 log-spaced points from 20 Hz to
  20 kHz, L+R channels, raw (uncompensated) SPL. 242 carry a `db_id`, and 216 of
  those match live components (123 cans, 93 IEMs).
- Overlap with Crinacle grades (the calibration set): **153** (87 cans, 66 IEMs).
  FR-only: 63. Crinacle-only: ~280. Neither: ~47.
- Prior art: `scripts/archive/unreferenced-2026-11/enrichment/classify-fr-signatures.js`
  normalized curves at 500 Hz–1 kHz and measured deviation from the **median curve
  per category**. That reference is rig-independent and no published target is
  needed. Reuse that idea.
- Expert scoring: `calculateExpertScore` (30 rank / 30 tone / 20 tech / 20 value),
  `calculateExpertConfidence` (count of present Crinacle fields → 1.0/0.9/0.75/0.5/0),
  and the route's branches at ~L784–817. `noExpertDataMultiplier` is 0.85.

## Design

### 1. Storage

- New table `fr_measurements`: `id`, `component_id` (FK), `source` (e.g.
  `crinacle-graph`), `source_url`, `rig` (nullable text), `curve` JSONB (L/R arrays
  of `[hz, db]`), `point_count`, `trust` (`imported` | `agent` | `user`),
  `fetched_at`, `created_at`. Unique on (`component_id`, `source`). Public read;
  writes only through the service role. A table rather than the old planned
  `fr_data` column because a product can have several sources and the rig must
  be recorded.
- New columns on `components`: `fr_tone_score` (numeric, nullable) and
  `fr_score_meta` (JSONB: source, model version, computed_at). The route reads
  only these.

### 2. Import

A script imports the 216 matched files into `fr_measurements` (dry run by
default, `--execute` to write, the same convention as `seed:stereo`). The 26
unmatched or `db_id`-less files are listed for hand matching and not guessed.

### 3. Scoring the curve: `src/lib/fr-scoring.ts` (pure, unit-tested)

1. Average L/R and normalize to 0 dB over 500 Hz–1 kHz.
2. Error vs. a **reference curve**, computed per **source** from that source's
   own population (rig-independent, as in the archived script). *(Builder check,
   Claude's call)* A **source = one measurement database on one rig**, not a
   site. Crinacle's tool holds two (`graph.hangout.audio/iem/5128/`, 452 phones,
   2 channels L/R, and `graph.hangout.audio/headphones/`, 292 phones, 6 channels
   L1–L3/R1–R3; counts corrected 2026-12-06 from the files' `allPhonesCount`),
   so they're two sources, named e.g.
   `hangout-iem-5128` and `hangout-cans`. That database's tool URL is the
   import's `source_url`.
3. Features, following the structure of Harman's in-ear model (size, standard
   deviation and slope of the error against a target; Olive, Welti &
   Khonsaripour, AES): standard deviation of the error, the slope of the error
   versus log-frequency, and mean absolute error, all over 20 Hz–10 kHz.
   *Amended 2026-12-07 (Joe asked to fix a closed-back blind spot):* the error's
   mean **level** over 20–200 Hz is removed first (bass shape still counts), and
   the slope is taken over 200 Hz–10 kHz. Crinacle tone grades don't track bass
   level (cans ρ −0.04 excess / −0.11 deficit), but closed-backs carry a ~3 dB
   shelf over the open-heavy reference, which under-scored them by ~0.75. Chosen
   after seeing the data, so the post-fix gate numbers are mildly optimistic.
4. **The coefficients are fitted, not copied.** The published coefficients are
   paywalled and unverified, so fit a small linear model (≤4 parameters) mapping
   the features to `gradeToNumeric(crin_tone)` on a **random half** of the 153
   overlap, separately for cans and IEMs. Clamp the output to 0–10.
5. The "preferred shape" is learned as an offset from the source median: fit on
   the training half as the mean deviation of tone-A-or-better products. This keeps
   it rig-independent; ignore the offset if the gate shows it doesn't help.

Model version, coefficients and fit statistics are saved to a committed JSON file
(`src/lib/fr-scoring.model.json`) so scores can be reproduced, plus a recompute
script that rewrites `fr_tone_score` when the model changes.

### 4. Agreement gate (go / no-go)

*(Builder check, Claude's call)* One half-split of ~33 IEMs leaves ρ uncertain by
about ±0.3, so the gate uses **200 repeated random half-splits with a fixed seed**.
It gates on the **median held-out ρ** and reports the 5th–95th percentile.
Spearman ρ is computed between `fr_tone_score` and `crin_tone`, **per category,
and each category is gated on its own**. Also report ρ against `crin_rank` (feeds
§5c). Once the gate passes, the shipped coefficients are **refit on all 153**:
the gate validates the procedure, and the shipped model uses all the data.

| ρ vs. tone (held out) | Action |
|---|---|
| ≥ 0.5 | Ship the blend at the default weight |
| 0.3–0.5 | Ship at a reduced FR weight (0.25) and note why |
| < 0.3 | Stop. Do not wire into scoring. Report back. |

A category that fails keeps its stored `fr_tone_score` but is not wired into
scoring. So `FR_TONE_BLEND_WEIGHT` is a **per-category map**
(`{ cans, iems }`, with 0 meaning off). The gate script prints a table (n, median
ρ, 5–95% band, MAE per category) that goes in the PR.

### 5. Blending into the expert score

a. **Both present:** tone slot =
`FR_TONE_BLEND_WEIGHT · fr_tone_score + (1 − w) · gradeToNumeric(crin_tone)`.
Default w = 0.5, a named and exported constant. **Joe writes this function**
(ladder aside).

b. **Confidence is unchanged** *(builder check, Claude's call)*.
`calculateExpertConfidence` keeps counting **Crinacle fields only**. For a product
with Crinacle data, FR changes only the tone *value*, never the confidence.

c. **FR-only products** (no Crinacle fields, FR wired for that category) take a
new route branch ahead of the no-data branch:
`expertScore = calculateExpertScore(substituted) × frOnlyMultiplier`, with
**no confidence factor**. Here `substituted` has tone = FR score, rank = FR score
**only if** that category's median ρ(FR, rank) ≥ 0.5 (otherwise neutral), and tech
and value neutral. `frOnlyMultiplier` = 0.9 in `SCORING_CONFIG`. Worked example
(FR = 8): with rank substituted, raw 6.8 → **6.12**; without, raw 5.9 → **5.31**.
A product with no data at all scores 5 × 0.85 = **4.25**. Any FR ≥ 5 therefore
ranks above no data, and a mediocre curve can't outrank a real grade.

d. `hasThinExpertData` stays true for FR-only products. The UI says *why* (§7).

### 6. Evaluation

`eval:reco`'s proxy can't judge expert-score changes. Before the blend merges,
`scripts/eval/fixtures.ts` gets hand-curated `gold` labels for the headphone and
IEM scenarios (≥5 per scenario). **Joe supplies the labels**, from their own
judgment, not from Crinacle grades. The PR reports the `--baseline` delta
against a fresh pre-change JSON, plus a before/after top-10 diff from
`scripts/_rank-snapshot.ts` for 3 scenarios. *(Builder check, Claude's call)*
**Merge bar:** mean nDCG@5 over the gold-labeled headphone/IEM scenarios may not
drop by more than 0.02. A larger drop blocks the merge until it is explained or
the weights are lowered.

### 7. UI (minimal)

`ExpertAnalysisPanel` shows a "Measured tuning" line (score + source link) when
`fr_tone_score` exists. FR-only products show the chip "Measured tuning only"
instead of "Limited data". No grade badges change.

### 8. The fr-finder agent: the learning ladder

Each step is a separate, reviewable piece. Joe's part is in **bold**.

1. **Define** `.claude/agents/fr-finder.md`: input is one catalogue product
   (brand, name, category, known aliases), output is one JSON object
   `{ status: found|not_found|ambiguous, source, page_url, data_url, matched_name, notes }`.
   Web tools only, a fixed call budget, untrusted-content rules copied from
   `candidate-verifier`. **Joe writes the source-trust rules**, the list of
   approved sources and what makes a match exact.
2. **Run by hand** on 5 products that already have curves. **Joe grades each result**
   and notes where the agent guessed.
3. **Test set:** a script runs the agent over a sample of the 216 known products
   (starting at 20, to control cost) and reports hit rate, wrong-product rate and
   tokens per item. **Joe sets the pass mark.**
4. **Code checks it:** a validator downloads `data_url` itself, parses it into
   the curve format, and rejects anything that doesn't parse, has too few points,
   or doesn't name the product on `page_url`. Data never passes through the
   model. **Joe picks reject versus flag-for-review.**
5. **Batches:** a runner over products without a curve, writing
   `fr_measurements` rows with `trust: 'agent'` and recomputing scores. Model
   choice (Haiku vs. Sonnet) is decided from step 3's numbers. **Joe sets the
   per-run budget.**
6. **Schedule:** a scheduled task runs the batch and posts a summary (found /
   rejected / spent). **Joe decides what counts as an alert.**

Sources: start with the source the 252 came from (the same rig, so the
calibration holds). *Unverified: that Crinacle's graph tool still adds new models.*
Step 1 checks this first. A new source is added only after it has ≥30 products
in the catalogue, so its own median reference is meaningful.

## Decided by Joe

- Option 2 (blend), with option 3 deferred.
- Build it as a learning ladder for agents, with Joe hands-on at the decision points.
- Missing data (new models, more expert signal) is the priority.
- **Source approved (2026-12-04):** Crinacle's graph tool (`graph.hangout.audio`,
  both the IEM 5128 and headphone databases) for the import and for fr-finder.
  Its robots.txt returned 403 (no published policy). Attribution and a source
  link are shown wherever a measured score appears.

## Claude's calls (correctable)

- `fr_measurements` table instead of a `fr_data` column, plus a precomputed score column.
- Rig-independent median reference instead of a published Harman target.
- Fitted coefficients with a held-out gate, instead of the published formula.
- Gate thresholds (0.5 / 0.3), blend default 0.5, `frOnlyMultiplier` 0.9,
  rank substitution only when ρ ≥ 0.5.
- From the builder check: FR-only scoring skips confidence (§5c); the gate uses
  repeated splits, is per category, and refits on all 153 (§4); a source is one
  database on one rig (§3); the eval merge bar is −0.02 nDCG@5 (§6).
- The agent returns URLs, never data. Code fetches and parses.
- Order: storage → import → scoring + gate → (gate passes) → blend + eval + UI →
  agent ladder. Ladder steps 1–3 can start in parallel after the import, because
  they only need the known 216 as answers.

## Left to the builder

Migration file location and naming, exact feature windows and regression method,
test file layout, script names in `package.json`, and how the validator parses each
source's data format.

## Open risks

- The fit may be weak on 66 IEMs per half. The gate exists for this.
- Joe's source-trust rules may rule out the only high-volume source for new models.
- Agent cost per item may make full coverage expensive. Step 3 measures it before any batch.
