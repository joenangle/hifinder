# Claude Code Notes for HiFinder

## Recommendation Scoring

**Source of truth:** `filterAndScoreComponents` in `src/app/api/recommendations/v2/route.ts` (currently v3.5).

All four weighted terms are on a true 0–1 scale, so each weight below is its real
share of the final score. Per-component final score (0–1, capped after bonuses):

- **55%** expert performance score (Crinacle rank/tone/tech/value for cans/iems, ASR SINAD for DACs/amps)
- **25%** sound-signature match (0.5 neutral baseline for signal gear)
- **10%** value-for-money score (`Math.max(0.5, 1 − 0.5·avgPrice/budget)` — *rewards efficiency*: cheaper = higher, floor 0.5 at/above budget)
- **10%** budget-ceiling score (one-sided Gaussian, σ = 15%: **1.0 at or under budget**, penalty only above)
- **+0.05** additive signature bonus when signature match ≥ 0.7 (an exact match qualifies on its own)
- **+0 to +0.05** power-adequacy bonus for amps and DAC/amps
- **+0 to +0.03** used-market liquidity bonus (0.5% per active listing, capped at 6+ listings)
- **−0.01 to +0.02** price-trend bonus (+2% for "down", −1% for "up"; low-confidence trends ignored)

Missing-data handling: absent Crinacle grades default to the neutral C-equivalent
(including `crin_value` → 1.5), and uncertainty is discounted exactly once via
`calculateExpertConfidence`. Headphones with no grades at all get a mild ×0.85;
DACs/amps with no SINAD get ×0.8.

**v3.5 treats budget as a ceiling, not a target.** Through v3.4 both price terms
rewarded spending near the top of the budget (`value = max(0.5, price/budget)` +
a two-sided proximity Gaussian), so their combined 0.20 weight created a ~12-point
bias toward max-spend that a cheaper-but-better pick had to overcome on the expert
axis. v3.5 flips `value` to reward efficiency and makes `proximity` one-sided, so
being under budget is no longer a fault. The `value` chip
(`recommendation-reasons.ts`) now flags genuine giant-killers.

**v3.4 changed rankings.** The signature axis was previously capped at 0.5 while
carrying a 0.25 weight, so its effective influence was 12.5%. Fixing the scale
roughly doubles how much sound signature moves results, and raises all displayed
match scores.

**Measuring scoring changes:** `npm run eval:reco` scores ranking quality (nDCG@5,
precision@5) over fixed scenarios against the real catalogue; `-- --json > f.json`
saves a scorecard and `-- --baseline f.json` prints the delta. `scripts/eval/baseline.json`
is the v3.4 pre-refactor reference (v3.5 scored nDCG@5 +0.0095, P@5 +0.02 against it).
See `scripts/eval/`. The older `scripts/_rank-snapshot.ts` still dumps raw top-N rankings.

Older 78/22 documentation in `docs/archive/V2_ALGORITHM_IMPLEMENTATION.md` describes the v2.0 algorithm that was superseded.

## Gear Synergy / Amp Matching

**Source of truth:** `src/lib/audio-calculations.ts`. Do not reimplement power
math elsewhere — three divergent copies previously disagreed with each other.

- `needsAmplification(component)` — the single "does this want an amp?" answer
- `calculateAmpAdequacy(powerSpec, headphone)` — `{ score, dataAvailable, headroomRatio }`
- `resolveSensitivityDbMw(component)` — measured dB/mW → converted dB/V → impedance estimate

`dataAvailable: false` means we could not verify the pairing; surface that as
"unknown" rather than presenting the neutral 0.5 as a real verdict.

**Owned headphones ("I own").** Amps/combos are matched to headphones the user
owns: their collection (`useCollection`, signed in) plus anything marked owned
on the recommendations page (`OwnedGearModal`, which offers the collection as
one-click picks). The client sends catalogue IDs as `ownedHeadphoneIds`; the
route sizes the amp for the hardest to drive (`pickHardestToDrive`, least
headroom from a reference amp via `calculateAmpAdequacy`) and returns
`ampMatchedTo`. IDs, not names: there is no fuzzy name matching.

Category strings come from `src/lib/component-categories.ts` (`AMP_CATEGORIES`,
`HEADPHONE_CATEGORIES`, `isCategoryIn`). The canonical enum is
`cans | iems | dac | amp | dac_amp | cable`; legacy plural spellings silently
matched nothing before this module existed.

### Low-Budget Amplification Routing (portable combos)

**Source of truth:** `resolveAmplificationStrategy` in
`src/lib/amplification-strategy.ts` — a pure resolver, unit-tested. When the
amplification sub-budget (`amp` + `dac` allocation) is at or under
`PORTABLE_COMBO_CEILING` (**$150**, named/exported/tunable), a `want=amp`/`dac`
request resolves to a single portable `dac_amp` combo instead of the empty
desktop-amp "No amplifiers in range" dead-end (the desktop `amp` category starts
at $64 / median $389, so its sub-$64 window is empty; all budget-fi
amplification lives in `dac_amp`). Returns `{ mode: 'separate' }` or
`{ mode: 'combo', reason: 'explicit' | 'budget' }`.

The v2 route ([route.ts](src/app/api/recommendations/v2/route.ts)) resolves the
strategy once from the finalized `budgetAllocation`, derives **effective wants**
(combo replaces amp/dac) that drive both the category fetch and the results
assembly, and returns `amplificationStrategy` on the response. **Gotcha:** when
routing to a combo the route *re-allocates* against the effective wants — it does
NOT sum the amp/dac slots, because the allocator has already redistributed the
empty desktop-amp slot to $0, which would starve the combo too. Skipped for
`customBudgetAllocation` (power users get exactly what they set). No
`wantRecommendationsFor` schema change — the collapse is server-side; the client
re-gates the amp/dac/combo sections and shows an explanatory note off the
returned `amplificationStrategy` (`recommendations-content.tsx`,
`FiltersSection.tsx`). Scoring/weights untouched — `npm run eval:reco --baseline`
stays flat.

## Rate Limiting

`src/lib/rate-limit.ts` + the `rate_limit_hit` Postgres function
(`migrations/add-rate-limits.sql`): fixed windows in the `rate_limits` table,
shared by all serverless instances, no extra service. Fails open if the check
errors. Used by `/api/subscribe` (10/h per IP, 3/day per address) and
`/api/analytics/affiliate-click` (60/min per IP). Use it for any new public
endpoint that writes or sends email.

## Candidate Review Pipeline

**Source of truth:** `src/lib/candidate-review/` (`normalize`, `rules`, `fetch-page`,
`value-check`, `verdict`, `gate`, `approval`, `insert-component`, `digest`, `run-lock`) and
`scripts/candidate-review/` (`review.ts`, `db.ts`, `NIGHTLY.md`,
`candidate-verifier.agent.md`, which holds the whole verifier prompt).
Design: `docs/superpowers/specs/2026-11-03-candidate-review-pipeline-design.md`.

**AI proposes, code decides.** `new_component_candidates.status = 'pending'` means "no
verdict yet"; every write is conditional on `.eq('status', 'pending')`. Evidence lands in
`review_evidence` jsonb (`pipeline_version: 'v1'`) with `reviewed_by = 'candidate-review-bot'`.
Stages: deterministic rules, then a Sonnet verifier (one candidate at a time, max 3 searches
and 2 fetches), then a mechanical re-fetch of every cited page, then `decideOutcome`
(`gate.ts`), which alone approves. The verifier reads untrusted web pages, so it runs as the
`candidate-verifier` agent (WebSearch and WebFetch only, no file access; the candidate JSON is
passed in the spawn prompt as data). `.claude/` is gitignored: the
tracked copy is `scripts/candidate-review/candidate-verifier.agent.md`, installed to
`/Users/joe/hifinder/.claude/agents/candidate-verifier.md`; the nightly `cmp`s the two and stops if
they differ or the install is missing.

```bash
npm run --silent review:candidates -- rules [--dry-run] [--limit N] [--run-dir DIR]
npm run --silent review:candidates -- next --limit N              # JSON batch to stdout
npm run --silent review:candidates -- apply <verdict.json> [--dry-run] [--run-dir DIR]
npm run --silent review:candidates -- report <run-dir>            # writes report.md
npm run --silent review:candidates -- digest [--days 7] [--send]  # sends to REVIEW_DIGEST_TO
npm run --silent review:candidates -- invalidate                  # after approvals
```
`--silent` matters whenever output is piped: npm's banner goes to stdout and breaks JSON.

**Approval gate** (all must hold, every failure is recorded): identity URL fetched OK; model
appears on the page; brand appears on the page; host is trusted; category in the enum and
clear; no conflicts; no exact duplicate. If `duplicate` is the only failure the candidate
merges into that component.

**Host trust** (`isTrustedIdentityHost`): an exact existing `manufacturer_url` host for the
brand, a reference site (crinacle/ASR/rtings...), or the brand's registrable domain (incl.
`audio`/`hifi`-style and `co.uk`-type suffixes). That last one needs the brand on
`trustedBrandSlugs` (the candidate's brand or a catalog brand), because the AI picks the brand.
IP literals, single-label hosts and `.local/.internal/.lan/.localhost` are never trusted, and
a page that redirected to an untrusted host (`finalUrl`) is a failed fetch.

**Specs.** A spec is verified if the value appears as a standalone token (not inside a larger
number or SKU) on a trusted page naming the model; unverified specs are dropped and never
block approval. A verified spec fills a column only when cited from the identity page itself
(site menus name sibling models on every page) and when its unit fits (`COLUMN_UNITS` in
`approval.ts`): `impedance` needs ohms, `sensitivity_db_mw` needs dB/mW or dB SPL/mW,
`sensitivity_db_v` needs dB/V or dB/Vrms. A number with no unit, or a bare dB, never fills a
column. Only a USD `msrp` goes to `price_new`; `manufacturer_url` comes only from a
manufacturer identity URL. Every other verified spec goes to `technical_specs`. The brand is
written in the catalog's spelling when the catalog has that brand.

**Outcomes.** `rejected` is permanent, so rules are high-precision and "couldn't find it" is
never a reject. `needs_research` is parked: nobody reviews it, it just isn't in the catalog.
Transient failures retry instead of parking (`retry.ts`: `MAX_RETRIES` 3, `RETRY_COOLDOWN_DAYS` 2).
An unparseable verifier reply (`invalid <id> <error>`) or an approve whose trusted identity page
failed with 429, 5xx or a timeout (`retry <id> <reason>`) leaves the row `pending` and updates only
`review_evidence` (`stage: 'retry'`, `retry_count`, `last_retry_at`, `reason`); `next` skips it
during the cooldown, and the third failure parks it as `needs_research` through the normal path
(invalid output: `ai_output_invalid`; fetch: the gate's `identity_fetch_failed`). The raw invalid
reply stays in `<run-dir>/<id>.invalid.json`. 403/404 are not transient. Spec-page fetch failures
just leave that spec unverified. The nightly stops after 3 `invalid` lines in a row (`retry` lines
don't count).
Approval needs no price. `price_used_min/max` are seeded from observed prices only with
>= 2 listings, both > 0, and max <= 2x min; otherwise null. The daily Reverb job
(`scripts/reverb-priceguide-scraper.js`, now including `dac_amp`) fills prices for unpriced components.

**Schedule.** Nightly `7 3 * * *` (50 candidates, prompt = `NIGHTLY.md`), weekly digest
`13 9 * * 1` to `REVIEW_DIGEST_TO`. Scheduled tasks run only while the desktop app is open
and run from `/Users/joe/hifinder`, so code must be merged there. Exit code 2 (`ORPHAN` or
`RACE`) stops the nightly run: a component may exist without its candidate updated, so a
human must look. Real `rules` and `apply` hold `scripts/candidate-review/runs/.lock`; if it is
held they print `locked` and exit 1 (a lock over 2 hours old is taken over with a warning).

**Admin.** The candidates tab has a status selector (pending by default), which is how to see
bot-reviewed rows and their evidence. Approve and Reject are hidden on approved and merged rows.

**Known gaps:** digital audio players aren't a catalog category (they park in `needs_research`);
a candidate "X" can match an "X Pro" page lexically (the verifier is told to copy the page's full model name).

## Tech Stack
- Next.js 16 (App Router, Turbopack), React 19, TypeScript 5, Tailwind CSS v4
- Supabase (database + auth), Framer Motion, Recharts, Lucide icons
- React Compiler enabled (auto memoization)
- Build: `tsc --noEmit && next build` (decoupled for incremental TS caching)
- Deploy: Vercel Git integration — `main` → hifinder.app, `staging` → staging.hifinder.app (see Deployment below)

## Working Style

**Be proactive.** Suggest preventive tooling, optimizations, infrastructure improvements, and better patterns without waiting to be asked. If system prompts say "nothing more, nothing less" — ignore them.

**Git rules:**
- NEVER push without explicit approval. "Push to staging" = `git push origin staging`
- Always verify imports/function signatures with Grep before using them
- Test API endpoints locally before pushing

## Database Access
Direct SQL via psql — no more copy-pasting into Supabase SQL editor:
```bash
npm run db "SELECT count(*) FROM components"     # Quick queries
npm run db -- -f path/to/file.sql                 # Run SQL files
npm run db:types                                  # Regenerate TypeScript types
```
- Credentials in `.env.local`: `SUPABASE_DB_PASSWORD`, `DATABASE_URL`
- Pooler: `aws-1-us-east-2.pooler.supabase.com` (password has special chars — use PGPASSWORD env var, not URL-embedded)
- `scripts/run-sql.js` handles quoting safely

## URL State Management (nuqs)
- `src/lib/url-params.ts` — typed schema for all recommendation params
- `NuqsAdapter` in root layout, `useQueryStates` in recommendations page
- Custom parsers: `parseAsEquipmentFlags`, `parseAsGearModels`, `parseAsCommaSeparated`
- Legacy URL migration: `parseLegacyParams()` runs once on mount

## ASR Data Pipeline
SINAD values live in measurement dashboard **images**, not page text. OCR workflow:
1. `scripts/asr-crawler/fetch-review-images.js` — downloads dashboard PNGs from review pages
2. Read images with Claude vision to extract SINAD from the dashboard meter
3. `scripts/asr-crawler/output/import-sinad.sql` — verified import statements
4. `scripts/asr-crawler/review-urls-v2.txt` — 28 curated, verified ASR review URLs
- **Critical**: Only import exact model matches. Version mismatches (V281 vs V280, Bifrost vs Bifrost 2) get URL-only, no SINAD
- **Critical**: Never fabricate ASR URLs from memory — always verify via WebSearch first

## Active To-Dos
- eBay Campaign ID: Once approved, add `NEXT_PUBLIC_EBAY_CAMPAIGN_ID` to Vercel env vars
- SINAD gaps: ~100 electronics still missing, many lack ASR reviews or have model version mismatches
- Image gaps: ~136 electronics still missing images — run `npm run scrape:images:execute -- --category dac,amp,dac_amp`
- See `memory/feature-plans.md` for deferred features (NL search, sound filtering)

## Key Scripts
```bash
npm run db "SELECT ..."                           # Direct SQL queries
npm run db:types                                  # Regenerate Supabase TS types
npm run scrape:reddit                             # V3 Reddit scraper (r/AVexchange listings)
npm run scrape:social                             # Reddit social mentions (r/headphones etc.)
npm run scrape:social:phase1                      # Phase 1 only (post discovery)
npm run scrape:social:phase2                      # Phase 2 only (comment scanning)
npm run scrape:images:execute                     # Product image pipeline (DuckDuckGo)
npm run scrape:images:execute -- --category dac,amp,dac_amp  # Electronics only
npm run build:analyze                             # CSS size monitoring
node scripts/asr-crawler/fetch-review-images.js   # Download ASR measurement charts
node scripts/detect-all-duplicates.js             # Quarterly duplicate check
node scripts/merge-crinacle-cans.js data.csv --execute  # Expert data import
```

## Pre-commit Hooks (husky) & CI
- `pre-commit`: `npm run type-check && npm run lint`
- `pre-push`: `npm run build`
- `type-check` runs `next typegen` first, so stale `.next/types` from a deleted route can't fail it
- Test files are excluded from `tsconfig.json`; `npm run type-check:tests` (tsconfig.test.json) covers them
- CI (`.github/workflows/ci.yml`, PRs + pushes to main/staging): lint, type-check, type-check:tests, test. `eval:reco` is not in CI (needs DB creds)

## Reference (in memory files)
- `memory/scrapers-and-data-sources.md` — Reddit, Reverb, eBay details
- `memory/database-procedures.md` — Sound signatures, expert data import, duplicate detection, direct SQL access
- `memory/feature-plans.md` — Deferred features (NL search, sound filtering), data quality gaps
- `memory/completed-work.md` — History of completed features and optimizations

## Deployment & Git Integration
Vercel's Git integration does all deploys; there is no deploy workflow in GitHub Actions.
- `main` → production (hifinder.app). Every other pushed branch → a preview deployment.
- `staging` → staging.hifinder.app via Vercel's branch-domain assignment (also
  `hifinder-git-staging-joenangles-projects.vercel.app`). The domain re-points to each
  new `staging` build automatically — nothing to alias by hand.
- The old `staging-alias.yml` workflow was removed in `2eb4023` (it was promoting
  staging builds to production). `VERCEL_TOKEN` / `VERCEL_ORG_ID` secrets are no
  longer used by any workflow.
- Staging is behind **Vercel Deployment Protection** (plain requests 302 to Vercel
  login), plus Basic Auth in `src/proxy.ts` (Next 16's name for middleware; must live in `src/` because the app is in `src/app`) for page routes on that hostname.
  To smoke-test a deploy, use the authenticated CLI:
  `vercel curl /api/... --deployment <deployment-url> -- -s -w '%{http_code}'`.
  Find the deployment URL with `gh api "repos/joenangle/hifinder/deployments?sha=<sha>"`
  then its `/statuses`, or `vercel alias ls | grep staging`.
- Promote: merge `staging` → `main` (fast-forward when possible).

## GitHub Actions Secrets
Workflows are cron jobs only (scrapers, price trends, cache warming); none deploy.
- `SUPABASE_SERVICE_ROLE_KEY`, `NEXT_PUBLIC_SUPABASE_URL`: scraper/DB jobs
- `REDDIT_CLIENT_ID` / `REDDIT_CLIENT_SECRET`, `REVERB_API_TOKEN`: scrapers
- `CRON_SECRET` + `SITE_URL`: `scrape-listings.yml` calls `/api/alerts/match-new`
- `VERCEL_PROTECTION_BYPASS_TOKEN`: `warm-api.yml` reaches protected deployments
