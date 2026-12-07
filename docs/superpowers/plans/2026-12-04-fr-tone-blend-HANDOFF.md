# Handoff: Measured tuning score + fr-matcher agent ladder

Written 2026-12-04 at the end of the design session. Branch: **`claude/fr-tone-blend`** (off `main` at `afb4150`).

## Resume here (status 2026-12-07)

**Done and pushed** (through `8acdcef`): Plan A Tasks 1–6, Plan B B1. **Next: Plan B B2, Joe's hand-off.**

| Done | Commit | Result |
|---|---|---|
| A1 storage | 179bcea | `fr_measurements` table + `components.fr_tone_score` / `fr_score_meta` (migration applied) |
| A2 import | 1e85372 | **187** exact matches imported (113 cans / 74 IEMs), not 216. 65 near-misses → `data/fr-matcher/import-review.json` (B3/B4 test material) |
| B1 snapshot | 3d39c2d | Tool catalog 2026-12-06: IEM 489 entries (was 452 in March, still growing), cans 292 (static) |
| A3–A4 score + gate | 931ef07, 270b59e | Fitted 4-parameter model, 200-split gate |
| Bass-level fix | a7352c9 | Joe asked to fix closed-back/wireless under-scoring. Spec §3.3 amended. Chosen after seeing data, so gate numbers are mildly optimistic: **disclose in the PR** |
| A5 recompute | 2c52ee6 | Model **fr-2**: cans ρ 0.534 → weight 0.5; IEMs ρ 0.427 → weight 0.25; no rank substitution. Joe approved the lists; 187 scores written to the DB |
| A6 blend | 8acdcef | Route v3.6 wired. Weights at 0 → rankings byte-identical to before (`_rank-snapshot`, 10 scenarios × top 20). Weights on → one top-5 swap (cans-300-neutral: +HD 620S, −BLON B20), two reorders |

**Next steps, in order:**

1. **B2 (Joe):** in `scripts/fr-matcher/fr-matcher.agent.md`, replace the `TODO(human)` under "## What counts as the same product" with 4–8 plain-English rules. The draft and its contracts are committed; only the rules are missing. Re-issue the Learn by Doing request with the real near-misses from `import-review.json` (Aria vs Aria 2/SE, DT880 Pro vs `(32Ω)`, HE6 vs `(Velour)`, Auteur vs `(perflamb)`, Thror vs Bog Oak, SR-404 vs Limited, MEST vs Mini MEST). Then install the copy to `.claude/agents/fr-matcher.md` and commit `feat(fr-matcher): agent definition`.
2. B3 (Joe grades 5 hand runs). **Also check empirically that the agent has only `Glob`** (see ruling below).
3. B4 (Joe: flag vs reject, test-set pass mark). The test set uses the 187 accepted matches, not the plan's "252".
4. A7 (Joe: gold labels, ≥ 5 per headphone/IEM scenario). **Important:** `eval:reco` has no gold labels yet, so it grades on a Crinacle-derived proxy that `scripts/eval/fixtures.ts` itself calls circular for expert-score changes. That's why blend-on reads nDCG@5 −0.006 / P@5 −0.02. The merge bar (gold nDCG@5 drop ≤ 0.02) only means something once the gold labels exist.
5. A8 (CLAUDE.md v3.6, UI: `frOnly`, `frToneScore`, `frSourceUrl` are already in the route output), then B5 (Joe: per-run budget), then B6 (Joe: "When to alert me").
6. Final whole-branch review, then superpowers:finishing-a-development-branch.

**Rulings made during execution** (full list in the git-ignored ledgers `.superpowers/sdd/2026-12-04-*/progress.md`; trust those + `git log`):

- **B2, security:** the plan said an empty `tools:` makes a tool-less agent. Claude Code docs say an omitted `tools` field **inherits every tool**, and there's no documented zero-tool option. The draft uses `tools: Glob` (lists file names only) plus "do not call any". Verify in B3.
- A2: exact-name matches only, including a file-stem match whose display name carries a config label (S2, pads, switch setting). Never guessed.
- A4: references use all curves in a category (labels unused). NaN ρ counts as 0; < 12 graded rows → not gated.
- A5: tilt measured over 200 Hz–10 kHz after the bass fix. Cans weight follows the gate mechanically (0.5), with A7's gold-label bar as the backstop (halve the weight if gold nDCG@5 drops > 0.02).
- A6: `frSourceUrl` is derived from `fr_score_meta.source` via `FR_SOURCES` (no extra join), so future agent rows from a new source show no link. `npm run eval:reco -- --json > f` captures npm's banner; use `npx tsx scripts/eval-recommendations.ts --json > f`.

**Known issues, out of scope (pre-existing, tell Joe; not fixed):** `components.fr_data` graphs may show wrong-product curves (225 rows). `components.fit` / `driver_type` hold shifted `crin_comments` text on about 40 cans.

## Start here (original, 2026-12-04)

1. `git checkout claude/fr-tone-blend`
2. Read, in order:
   - Spec: `docs/superpowers/specs/2026-12-04-fr-tone-blend-design.md`
   - Plan A, scoring: `docs/superpowers/plans/2026-12-04-measured-tuning-score.md`
   - Plan B, agent ladder: `docs/superpowers/plans/2026-12-04-fr-finder-agent-ladder.md`
3. ~~Get Joe's OK on Plan B's change~~ — approved 2026-12-06 (fr-matcher).
4. Execute **natively** (superpowers:executing-plans), not subagent-driven: several steps stop for Joe (below), and subagents can't talk to Joe.
5. Recommended order: Plan A Tasks 1–2 → Plan B B1 (catalog counts tell us whether the source still grows) → Plan A Tasks 3–5 → Plan B B2–B4 → Plan A Tasks 6–8 → Plan B B5–B6.

## Why this exists

- The headphone catalogue stopped growing about 11 months ago, and **every headphone added since Q4 2025 (36/36) lacks a Crinacle grade**. Crinacle stopped publishing grades, so new models fall back to neutral × 0.85 on the 55%-weighted expert term.
- Fix: a score computed from frequency-response curves fills the **tone slot** (option 2, "blend"). Options 1 (fill gaps only) and 3 (replace Crinacle) were considered. Option 3 is deferred until the gate numbers exist.
- **Joe is learning to build and run agents**, to automate tasks and workflows. The agent work is a hands-on ladder: define → hand-run → test → validate → batch → schedule. Explain each rung. Use the Learn by Doing format at the marked hand-offs. Don't do Joe's parts for Joe.

## Decisions already made (don't reopen)

| Decision | By |
|---|---|
| Option 2 (blend into the tone slot); option 3 deferred | Joe |
| Build the agent part as a learning ladder | Joe |
| Source: Crinacle's graph tool `graph.hangout.audio` (IEM 5128 + headphones DBs) | Joe, 2026-12-04 |
| Fitted coefficients, not published Harman ones (paywalled, unverified) | Claude, in spec |
| Rig-independent per-source median reference | Claude, in spec |
| Gate: 200 splits, per category, median ρ 0.5 / 0.3 thresholds, refit on all | Claude, in spec (builder check) |
| FR-only path: `calculateExpertScore(substituted) × 0.9`, no confidence factor | Claude, in spec (builder check) |
| Merge bar: gold nDCG@5 drop ≤ 0.02 | Claude, in spec |

## Joe's hands-on points (stop and ask, in this order)

| Where | What Joe does |
|---|---|
| A5 Step 4 | Eyeballs the top/bottom 5 scored products before `--execute` |
| A6 Step 3 | Writes `blendTone()` (Learn by Doing) |
| A7 Step 1 | Gold labels: ≥ 5 per headphone/IEM scenario, own judgment |
| B1 | Hears the catalog counts (does the source still grow?) |
| B2 | Writes "What counts as the same product" rules |
| B3 | Grades 5 hand runs |
| B4 | Picks flag-vs-reject; sets the test-set pass mark |
| B5 | Sets the per-run budget |
| B6 | Writes "When to alert me" |

## Facts verified 2026-12-04 (re-verify if stale)

- 543 cans/IEMs. 252 FR files in `data/crinacle-fr-samples/`, 480 points each, L/R, raw SPL, extracted via Playwright from the `activePhones` JS global. 216 match live components (123 cans, 93 IEMs). The 153 that also have Crinacle grades are the calibration set.
- `data/crinacle-match-report.json` (2026-03-06): tool lists 452 IEMs / 292 cans; exact-name matches 118 / 134.
- `graph.hangout.audio/robots.txt` → HTTP 403 (no published policy); the tool page → 200.
- `.claude/` is gitignored. Agent definitions are tracked under `scripts/<pipeline>/*.agent.md` and installed by copying them in.
- The candidate-review pipeline (branch `claude/gifted-proskuriakova-6c854e`, unmerged, never run for real) is the reference pattern for agent runbooks: `scripts/candidate-review/NIGHTLY.md`.
- Cost reference: one builder-check subagent ≈ 90k tokens; the earlier candidate verifier ≈ 100k tokens per item. Measure fr-matcher yourself (tool-less, so it should be far cheaper).

## Housekeeping

- ~~`package-lock.json` drift~~: discarded with Joe's OK, 2026-12-06.
- The branch is pushed through `8acdcef` plus this handoff update. Pushing `claude/*` branches is pre-approved by CLAUDE.md.
- Playwright needs its Chromium shell: `npx playwright install --only-shell chromium` (done once on this machine).
