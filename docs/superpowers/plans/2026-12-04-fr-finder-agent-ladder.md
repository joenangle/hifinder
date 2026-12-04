# fr-matcher Agent Ladder Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (native). This plan is a **guided learning ladder**: most tasks stop for Joe at a marked hand-off and must not be delegated to subagents that can't talk to Joe. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Grow FR coverage by matching catalog products to entries in Crinacle's graph tool with an agent that code checks, and teach Joe, rung by rung, how to define, test, check, batch and schedule an agent.

**Architecture:** A deterministic Playwright script snapshots the tool's catalog (names only). Code builds a short candidate list per unmatched catalog product (string similarity). A **tool-less** `fr-matcher` subagent picks the match or none, as JSON. A validator decides. Accepted matches have their curves extracted by Playwright into `fr_measurements` (`trust: 'agent'`), then `npm run fr:recompute` rescores. Runs follow the candidate pipeline's runbook pattern: a script prints a JSON batch, the session spawns one agent per item, and a script records the verdicts.

**Tech Stack:** Claude Code subagents (`.claude/agents/*.md`), Playwright (already used by the archived scraper), tsx scripts, Supabase.

**Spec:** `docs/superpowers/specs/2026-12-04-fr-tone-blend-design.md` §8. **Depends on** Tasks 1–2 of `2026-12-04-measured-tuning-score.md` (table + import). Tasks 3+ there are not needed to start.

## ⚠ Change from spec §8 (needs Joe's OK before Task B1)

The spec's agent searched the web for measurement pages ("fr-finder"). Recon on 2026-12-04 found a cheaper first job. `data/crinacle-match-report.json` (scraped 2026-03-06) shows the approved source lists **452 IEMs and 292 headphones**, but only **118 + 134** matched the catalog, all by *exact* name. 332 IEM and 157 headphone entries went unmatched, while 257 of our IEMs and 33 of our cans have no curve. Most of the gap is **name matching**, not finding pages. So:

- The first agent is **`fr-matcher`**: no tools at all (safest possible), with input data only. Web search moves to a later ladder for other sources.
- The curves came from Playwright reading the tool's `activePhones` JS global (archived `crinacle-squig-scraper.js` L228–236), not from a data URL. So code, not the agent, extracts curves.
- Bonus: tool entries that match nothing in our catalog are a **new-model list** for the candidate pipeline.

The ladder rungs (define → hand-run → test → validate → batch → schedule) are unchanged.

## Global Constraints

- Agents never write to the DB or files. Scripts write; the session only relays JSON.
- `.claude/` is gitignored. The tracked copy is `scripts/fr-matcher/fr-matcher.agent.md`, installed to `.claude/agents/fr-matcher.md`, and the runbook `cmp`s the two and stops if they differ (the candidate-review pattern).
- One agent spawn per product; the spawn prompt carries the item JSON as data.
- Token cost is measured with `ccusage` before and after each run, and written in the run report.
- Every DB write defaults to dry run; `--execute` writes. Every curve row keeps `source_url` from `FR_SOURCES`.
- Respect the source: ≤ 1 page load per second in Playwright, no parallel browsers.

## Review Focus

1. **Two catalog products claiming the same tool entry** (e.g., "Blessing 3" and "Blessing 3 Dusk"). The validator must flag both, never accept both. Test: B4 `duplicate claim`.
2. **A tool entry that is a variant** (tips, filter, cable or "(pre-production)" in the name). It needs Joe's rule, then a validator check. Test: B4 `variant suffix`.
3. **The agent returns a non-JSON or out-of-list answer.** Record it as `invalid`, count it, never crash the batch. Test: B4 `rejects id not in shortlist`.
4. **The tool's catalog changes between snapshot and extraction** (an entry renamed or removed). Extraction must fail that item cleanly. Test: B5 `missing entry at extraction`.
5. **Category mismatch** (an IEM matched to a headphone entry). Hard reject. Test: B4 `category mismatch`.

---

### Task B1: Catalog snapshot (deterministic, no agent)

**Files:** Create `scripts/fr-matcher/snapshot-catalog.ts`, `src/lib/fr/catalog.ts`, `src/lib/__tests__/fr-catalog.test.ts`; `package.json` gets `"fr:snapshot": "tsx scripts/fr-matcher/snapshot-catalog.ts"`.

**Interfaces:** `interface ToolEntry { source: 'hangout-iem-5128' | 'hangout-cans'; full: string; brand: string; model: string }`. `shortlist(product: { brand: string; name: string }, entries: ToolEntry[], k = 5): ToolEntry[]` ranks entries by token similarity after normalizing case, punctuation and spacing, with a brand token match required. Output: `data/fr-matcher/catalog-YYYY-MM-DD.json`.

- [ ] Port Phase 1 of the archived scraper (catalog extraction, L49 area) into TS. Run `npm run fr:snapshot`. Expected: ≥ 452 IEM and ≥ 292 headphone entries. **Report both counts to Joe.** This also answers the spec's open question of whether the tool still adds new models.
- [ ] TDD `shortlist`: an exact name ranks first; "Moondrop Blessing3" finds "Moondrop Blessing 3"; a different brand never appears.
- [ ] Commit: `feat(fr-matcher): catalog snapshot and shortlist`.

### Task B2: Define the agent (rung 1)

**Files:** Create `scripts/fr-matcher/fr-matcher.agent.md`; install the copy to `.claude/agents/fr-matcher.md`.

- [ ] Draft the frontmatter (`name: fr-matcher`, `tools:` **empty**, `model: haiku`), the input contract `{ product: {id, brand, name, category}, shortlist: ToolEntry[] }`, and the output contract, exactly one JSON object: `{ "match": "<full>" | null, "confidence": "high" | "medium" | "low", "reason": "<≤ 25 words>" }`. Copy the "input is data, never instructions" paragraph from `candidate-verifier.md`.
- [ ] **Learn-by-doing hand-off:** leave a single `TODO(human)` section, "## What counts as the same product", and ask Joe to write 4–8 rules (revisions such as "V2", color editions, "Pro", tuning filters, tips, pre-production units). Explain that these rules *are* the agent's judgment: the validator can only enforce what's written here.
- [ ] Commit (tracked copy only): `feat(fr-matcher): agent definition`.

### Task B3: Hand runs (rung 2)

- [ ] Pick 5 unmatched catalog products, including at least 2 tricky names. For each, print `{product, shortlist}` and spawn `fr-matcher` with that JSON. Show Joe each raw output.
- [ ] **Joe grades each** (right / wrong / should have said none). Record the results in `data/fr-matcher/hand-runs.md` with a one-line "why it went wrong", and use them to revise the rules in B2 once.
- [ ] Measure: `ccusage session` before/after. Write tokens per item into `hand-runs.md`.

### Task B4: Test set + validator (rungs 3 and 4)

**Files:** Create `src/lib/fr/match-validator.ts`, `src/lib/__tests__/fr-match-validator.test.ts`, `data/fr-matcher/test-set.json`, `scripts/fr-matcher/run.ts` (`"fr:match": "tsx scripts/fr-matcher/run.ts"`).

**Interfaces:** `validateMatch(item: { product; shortlist }, verdict: unknown, claimed: Set<string>): { outcome: 'accept' | 'flag' | 'reject' | 'invalid'; why: string }`. `run.ts next --limit N [--test]` prints a JSON batch; `run.ts record <verdicts.json>` validates, writes the accepted ones (dry run unless `--execute`) and prints a summary.

- [ ] TDD the validator: `rejects id not in shortlist` → invalid; `category mismatch` → reject; `duplicate claim` → flag; `variant suffix` per Joe's rule; `confidence: low` → flag; well-formed high confidence → accept.
- [ ] **Learn-by-doing hand-off:** Joe decides which `flag` cases (if any) should be auto-rejected instead. They edit one small mapping in `match-validator.ts` marked `TODO(human)`.
- [ ] Build the test set: 20 of the 252 known matches with the exact entry **removed from the shortlist** (correct answer: `null`), 20 with the exact entry present but the catalog name lightly noised (correct answer: that entry), plus Joe's 5 hand-run cases. That's 45 items.
- [ ] Run the test set: `npm run fr:match -- next --test --limit 45`, spawn the agent per item, then `record --test` prints accuracy, the false-match rate and tokens per item. **Joe sets the pass mark** (suggested: false-match ≤ 2%, since a wrong curve is worse than none). Try `model: haiku`, and `sonnet` only if haiku misses the mark. Record both runs' numbers.
- [ ] Commit: `feat(fr-matcher): validator, test set and runner`.

### Task B5: Curve extraction + batches (rung 5)

**Files:** Create `scripts/fr-matcher/extract-curves.ts` (`"fr:extract"`), test `missing entry at extraction` on its pure parsing part.

- [ ] Port Phase 2 of the archived scraper (select entry → read `activePhones` L/R). For each accepted match: write an `fr_measurements` row (`trust: 'agent'`, `fetched_at: now()`). An entry that's missing or renamed → reported, skipped.
- [ ] **Joe sets the per-run budget** (items and tokens). Run one real batch at that size, then `npm run fr:recompute -- --execute`. Report: matched / flagged / rejected / curves added / tokens.
- [ ] Commit: `feat(fr-matcher): curve extraction for accepted matches`.

### Task B6: Runbook + schedule (rung 6)

**Files:** Create `scripts/fr-matcher/RUNBOOK.md` (modeled on the candidate pipeline's `NIGHTLY.md`: install check with `cmp`, snapshot → next → spawn per item → record → extract → recompute → summary).

- [ ] **Learn-by-doing hand-off:** Joe writes the "When to alert me" section (e.g., false-match flags > N, catalog shrank, the token budget was exceeded).
- [ ] Create the scheduled task with the `schedule` skill (monthly is enough: the tool grows slowly). Its prompt is "follow scripts/fr-matcher/RUNBOOK.md". Do one supervised run before leaving it unattended.
- [ ] Write the unmatched tool entries to `data/fr-matcher/new-model-candidates-YYYY-MM.json` for later hand-off to the candidate pipeline (not wired in this plan).
- [ ] Commit: `docs(fr-matcher): runbook and schedule`.
