# Automated review of `new_component_candidates` — design

Status: DRAFT, open questions answered 2026-11-03, awaiting Joe's final OK. No code written yet.

## Why

The used-listing scrapers extract "new component" candidates into
`new_component_candidates`. 789 are pending (created 2025-11-18 → 2026-10-02),
2 were ever approved, last review 2026-03-15, none enriched. About half are
malformed, and `quality_score` (fields-filled count) rates junk like
"Drop Razor Kraken v3 Pro" at 80. Joe wants the queue to clear itself with
**no manual review**, starting simple, and new candidates reviewed nightly.

The pipeline is also the planned verification path for a future stereo
catalog (speakers, amps, subs), so nothing in it may hard-code headphone
categories or headphone-only spec fields.

## Goals / non-goals / anti-goals

- **Goal:** backlog cleared by unattended nightly runs; each candidate ends as
  `approved` (inserted into `components`), `merged`, `rejected`, or
  `needs_research`, with the evidence that decided it stored on the row.
- **Goal:** a dry-run that reports verdicts and writes nothing.
- **Non-goal:** anyone reviewing `needs_research`. It is a parking state.
- **Non-goal (v1):** re-trying `needs_research` rows later, enriching rows
  that get merged into existing components, Crinacle/ASR enrichment.
- **Anti-goal:** a wrong product getting into `components`. When in doubt the
  code says `needs_research`. False negatives are cheap and false positives aren't.
- **Anti-goal:** any value written to `components` that we cannot show on a
  page we actually downloaded.

## Facts that shaped this (verified in-session)

- `new_component_candidates.status` CHECK already allows
  `pending | approved | rejected | needs_research | merged`, and the table has
  `merged_with_component_id`, `review_notes`, `reviewed_at`, `reviewed_by`.
  **`status = 'pending'` is "no verdict yet".** The only new column needed is
  `review_evidence jsonb`.
- `components` has **no unique constraint on (brand, name)**. The approve
  route's `23505` handler can never fire for a catalog duplicate (the
  `unique_brand_model` index is on the candidates table). Duplicate prevention
  must be an explicit check in code.
- Recommendations filter on `price_used_min/max` (route.ts ~L401). All 715
  existing components have a price. A component inserted with no used price is
  in the catalog but never recommended. Only 274/789 pending candidates have
  `price_observed_min`.
- `invalidateRecommendationCache()` calls `revalidateTag`, which only works
  inside the Next runtime. A CLI script cannot call it. The existing
  `POST /api/cache/invalidate` (Bearer `CRON_SECRET`, present in `.env.local`)
  can be called from a script instead.
- Claude Code's `WebFetch` returns a model-summarized page, not raw text. That
  explains the spike's unsupported citations. The mechanical check below must
  use a plain Node `fetch` of the raw page, independent of the AI.
- Scheduled tasks in the desktop app only run while the app is open. A missed
  night runs on the next launch.

## Architecture

Everything that decides runs as deterministic, unit-tested TypeScript. The AI
only proposes.

```
src/lib/candidate-review/        (pure, vitest-covered, no Next imports)
  rules.ts          stage 1: checkCandidateRules(candidate, catalog) → reasons[]
  value-check.ts    stage 3: valueAppearsOnPage(field, value, pageText) → boolean
  gate.ts           stage 4: decideOutcome(aiVerdict, checks, catalog) → {status, failed[]}
  insert-component.ts  shared insertComponentFromCandidate(client, candidate, fields)
                        (extracted from the approve route, which then calls it)
scripts/candidate-review/
  review.ts         CLI (tsx), subcommands below
  verifier-prompt.md   fixed instructions + JSON schema for the AI stage
```

### Stage 1: rules (no AI)

Runs over every `pending` row and writes `rejected` immediately, with
`review_evidence = {stage:'rules', reasons}`. Starts from the spike's
`rules.js` (32% of a 60-row sample flagged), plus fixes for its known misses:

- **listing noise:** match `paypal` etc. *without* word boundaries (catches
  "EJ09PayPal"), `repost`, `bnib`, decimal money amounts (`475.00`), and `€`/`£`/`$`
  amounts
- **multi-product:** `A/B` between two model-like tokens, and the word
  `stack` ("Magnius/Modius Stack")
- **non-audio / accessory:** `power supply`, `psu`, and phones and laptops as before
- **second-brand check:** ignore generic brand words (`audio`, `acoustics`,
  `sound`, `labs`, `digital`, `electronics`, …). That fixes the false positive
  on "Digital Audio Player".
- **HTML entities, no-model, exact duplicate** of `components` (normalized
  brand+name) as in the spike. An exact duplicate becomes `merged` with
  `merged_with_component_id` set, not `rejected`.

### Stage 2: AI verifier (survivors only)

Runs inside the nightly Claude Code task. For each candidate, the task spawns
**one Sonnet subagent, serially** (one page fetch at a time across the whole
run; a fresh context per candidate keeps cost near the spike's ~$0.05). The
subagent gets `verifier-prompt.md` and a JSON input containing:

- the candidate row
- **all existing catalog models for the same brand** (id, name, category)
- the canonical category list, read from `component-categories.ts` at run
  time (not copied into the prompt)

Budget: at most 3 WebSearch and 2 WebFetch calls, one at a time, one retry on
429. Output is strict JSON:

```jsonc
{
  "verdict": "approve" | "merge" | "reject" | "needs_research",
  "brand": "Sennheiser", "model": "HD 660S2",
  "category": "cans", "category_clear": true,
  "merge_component_id": null,              // required for "merge"
  "identity_url": "https://…",             // page that names this exact model
  "specs": [ { "field": "impedance", "value": 300, "unit": "ohm", "url": "https://…" } ],
  "conflicts": [ "…" ],                    // sources that disagree
  "reason": "one sentence"
}
```

`specs[].field` is a free key, not a headphone enum. That keeps the stage
category-agnostic.

### Stage 3: mechanical value check

`review.ts apply` re-downloads `identity_url` and every cited spec URL with
plain `fetch` (serial, one retry on 429, 15s timeout, cached per URL within a
run). It strips the HTML to text and checks:

- **identity:** the normalized model string appears on the identity page
- **each spec:** the value appears in a unit-aware form (e.g. `300 Ω` / `300 ohm`;
  a price must match number **and** currency, so "$399" against a page showing
  €355 fails)

A failed or missing check sets that spec to `null`. Every check result is
stored in `review_evidence.checks`.

### Stage 4: strict gate (code, not model)

`approved` only if **all** of these hold. Otherwise the row goes to `needs_research`,
with the failed conditions recorded:

1. AI verdict is `approve`
2. `identity_url` re-fetched OK and contains the exact model
3. `identity_url` is a manufacturer or reference page. Manufacturer domains
   come from the hosts of existing `components.manufacturer_url` for that
   brand, or a host containing the brand slug. References come from a short
   allowlist in code (crinacle.com, audiosciencereview.com, rtings.com, …).
4. category is in the canonical list and `category_clear` is true
5. `conflicts` is empty
6. no normalized brand+model match in `components` (also re-checked just
   before insert)

`merge` is accepted if `merge_component_id` is one of the same-brand IDs we
supplied; otherwise `needs_research`. `reject` is accepted as-is. AI rejects
are cheap to be wrong about, and they stay visible in the digest sample.

### Stage 5: writes

One candidate at a time, written as soon as its verdict exists:

- candidate row: `status`, `review_evidence`, a one-line `review_notes`,
  `reviewed_at`, `reviewed_by = 'candidate-review-bot'`, and
  `merged_with_component_id` for merges
- approved: `insertComponentFromCandidate()` with the verified brand, model,
  category and surviving specs. `price_used_min/max` come from the candidate's
  own listing prices, and only under the conservative-seed rule (see
  Decisions). Otherwise they stay null for the Reverb job to fill.
- once per run, if anything was approved: `POST /api/cache/invalidate`

The candidate update is conditional on `status = 'pending'`, so two
overlapping runs cannot double-process a row. Killing the run at any point
loses at most the candidate in flight.

## CLI

```
npm run review:candidates -- rules   [--dry-run] [--limit N]
npm run review:candidates -- next    --limit 50        # batch JSON for the AI stage
npm run review:candidates -- apply   <verdict.json> [--dry-run]
npm run review:candidates -- report  <run-dir>         # markdown dry-run report
npm run review:candidates -- digest  [--days 7] [--send]
```

In dry-run, `apply` writes the verdict and evidence to a run directory
(`scripts/candidate-review/runs/<timestamp>/`, gitignored) instead of the DB,
so `report` can summarize it for Joe.

## Rollout

1. Build, unit-test (rules fixtures from the spike's misses and its false
   positive, gate truth table, value-check cases including €355 vs $399).
2. Migration adding `review_evidence jsonb`, applied with `npm run db -- -f`.
3. Dry run: rules over all 789 rows, plus the AI stage over ~50 survivors →
   report to Joe.
4. After Joe approves: real runs over the backlog (about 50 AI candidates
   per night, or a few larger supervised batches).
5. Scheduled tasks: nightly at **03:07** local, weekly digest **Mon 09:13**.
6. `calculateQualityBreakdown` / the admin list: relabel the bar as "Data
   completeness", stop sorting the review queue by it, and show the pipeline
   verdict and gate failures from `review_evidence` instead.
   `calculateQualityScore` in the extractor stays a completeness count with
   a comment saying it is not an approval signal.

## Weekly digest

5 random `approved` rows from the last 7 days (brand, model, category,
identity URL, verified specs) plus every row where the gate overrode an AI
`approve` because of `conflicts`, plus weekly counts by outcome. Sent by email
(see Decisions).

## Decisions (Joe, 2026-11-03)

1. **No price requirement for approval.** 515/789 candidates have no price at
   all, and identity is what this pipeline verifies. Price is filled in
   afterwards by the daily Reverb price-guide job, which sets
   `price_used_min/max` on components that lack them. Unpriced components are
   excluded from recommendations in SQL until then.
   **Conservative seed:** that job only ever *widens* a range, so the first
   write wins. Copy a candidate's listing prices into
   `price_used_min/max` only when it has at least 2 listings and `max ≤ 2 × min`.
   Otherwise leave the price null. (The first idea, reusing route.ts ~L864's
   `hasReasonableRange`, turned out to be a no-op: `max − min ≤ 2.5 × (min+max)/2`
   holds for all non-negative prices. That dead filter is a separate bug.)
2. **Digest goes out by email.** `digest --send` uses the repo's existing `resend` SDK
   and `RESEND_API_KEY` from a verified `hifinder.app` sender, sending to Joe's
   address. No MCP involved. It is sent even when empty ("0 approvals this week")
   so silence means something broke.
3. **Cache invalidation:** the script calls production `/api/cache/invalidate`
   with `CRON_SECRET` (my call; the cache also expires after 5 minutes).

## Related bug, handled separately

`reverb-priceguide-scraper.js` selects
`['cans','iems','dac','amp','combo']`. The legacy `combo` spelling never
matches `dac_amp`, so portable DAC/amps never get Reverb prices. Fix: use
`CATEGORY` from `component-categories.ts`. This pipeline relies on that job to
price `dac_amp` approvals, so the fix should land first or alongside.

## Builder's calls (decided by me, flag if wrong)

- The scheduled task runs in the main checkout `/Users/joe/hifinder` (it
  needs `.env.local`), so the code must be on that checkout's branch before
  the task is enabled.

- Serial subagents, not parallel, to respect "one page at a time".
- Exact duplicates found by rules become `merged`, not `rejected`.
- AI `reject` verdicts are trusted without a gate.
- Merges only link the candidate. They never modify the existing component.
- `review_evidence` stores a `pipeline_version` so later rule changes can be
  audited.
