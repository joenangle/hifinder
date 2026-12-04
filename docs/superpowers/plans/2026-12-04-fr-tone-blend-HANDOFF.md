# Handoff: Measured tuning score + fr-matcher agent ladder

Written 2026-12-04 at the end of the design session. Branch: **`claude/fr-tone-blend`** (off `main` at `afb4150`).

## Start here (new session)

1. `git checkout claude/fr-tone-blend`
2. Read, in order:
   - Spec: `docs/superpowers/specs/2026-12-04-fr-tone-blend-design.md`
   - Plan A, scoring: `docs/superpowers/plans/2026-12-04-measured-tuning-score.md`
   - Plan B, agent ladder: `docs/superpowers/plans/2026-12-04-fr-finder-agent-ladder.md`
3. **First, get Joe's OK on Plan B's "Change from spec §8"** (fr-matcher instead of a web-searching fr-finder). It's at the top of Plan B.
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

- `package-lock.json` showed as modified at the end of the design session, not made by Claude. Check `git diff package-lock.json` and ask Joe before committing or discarding it.
- Nothing has been pushed. Pushing `claude/*` branches is pre-approved by CLAUDE.md.
