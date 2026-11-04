# Candidate Review Pipeline Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Clear the 789-row `new_component_candidates` backlog and review new candidates nightly with no manual work, approving into `components` only what the code can prove.

**Architecture:** Pure, unit-tested TypeScript in `src/lib/candidate-review/` makes every decision: the rules, the value check, the gate and the component insert. A `tsx` CLI in `scripts/candidate-review/` wires them to Supabase. The only AI stage is a Claude Code scheduled task that spawns one Sonnet subagent per candidate, writes its JSON verdict to disk and calls the CLI's `apply` on it. The AI proposes and the code decides.

**Tech Stack:** TypeScript 5, tsx, vitest (jsdom, `src/**/*.test.ts`), `@supabase/supabase-js`, `resend` SDK, Node `fetch`.

**Spec:** `docs/superpowers/specs/2026-11-03-candidate-review-pipeline-design.md`

## Global Constraints

- Category strings come only from `src/lib/component-categories.ts` (`CATEGORY`, `normalizeCategory`). Never write category literals.
- Nothing may hard-code headphone-only fields. AI spec claims are a free `field` key, mapped to `components` columns in exactly one place (`SPEC_COLUMN_MAP`, Task 2).
- `status = 'pending'` means "no verdict yet". Every candidate write is conditional on `.eq('status', 'pending')`.
- `reviewed_by = 'candidate-review-bot'`, `review_evidence.pipeline_version = 'v1'`.
- Approval needs **no** price. Seed `price_used_min/max` from `price_observed_min/max` only when both are > 0, `listing_count >= 2`, and `max <= 2 * min`. Otherwise leave them null. (The design said to reuse route.ts L864's `hasReasonableRange`, but that check always passes for non-negative prices, so a real rule replaces it.)
- AI budget per candidate: at most 3 WebSearch and 2 WebFetch calls, one fetch at a time, one retry on 429. Candidates are processed serially.
- Mechanical fetches: serial, 15 s timeout, one retry on 429 (wait `Retry-After` seconds, capped at 30, default 5). Results cached per URL within a run.
- Nightly task at `7 3 * * *` with 50 AI candidates per night. Weekly digest at `13 9 * * 1`.
- US spelling in all copy, comments and docs ("catalog", not "catalog").
- Never push without Joe's explicit approval. Verify every import with Grep before using it. SQL with string literals goes through `npm run db -- -f file.sql`.
- Writes to the production DB (migration, real runs) happen only at the gates marked **JOE GATE**.

## Review Focus

1. **Brand/model spelling variants** ("Fiio"/"FiiO", "Audio-technica"/"Audio-Technica", "HD 660 S2"/"HD 660S2"): the duplicate check and the manufacturer-host match must treat them as the same. Pinned in Task 3 and Task 5 tests.
2. **Numbers inside other numbers or SKUs** ("300" inside "1300 Ω" or "SKU 30012"): a value check must not pass on a substring. Pinned in Task 4.
3. **Malformed AI output** (prose around the JSON, missing fields, an unknown verdict, a category outside the enum): the result is `needs_research` with a recorded reason. It never throws and never stops the run. Pinned in Task 5.
4. **A bot-wall page returned with HTTP 200** (Cloudflare challenge, JS-only shell): the model isn't found, so the outcome is `needs_research` with `identity_not_on_page`, and the page is never treated as a fetch error. Pinned in Task 4 and Task 5.
5. **A crash between the component insert and the candidate update**: the next run must not insert a second component. The rules stage sees the exact duplicate and marks the candidate `merged`. Pinned in Task 3 (exact duplicate → merged) and in Task 7's re-check before insert.

---

### Task 0: Worktree setup

**Files:** none committed.

- [ ] **Step 1:** Symlink env into the worktree: `ln -s /Users/joe/hifinder/.env.local .env.local` (it is gitignored by `.env*`). Verify with `npm run db "SELECT count(*) FROM new_component_candidates"`. Expected: `793`.
- [ ] **Step 2:** Baseline: `npm test` and `npm run type-check` both pass before any change. Record the test count.

### Task 1: Reverb price guide covers `dac_amp`

**Files:**
- Modify: `scripts/reverb-priceguide-scraper.js:463`

- [ ] **Step 1:** Replace `.in('category', ['cans', 'iems', 'dac', 'amp', 'combo'])` with `['cans', 'iems', 'dac', 'amp', 'dac_amp']`, plus a one-line comment that this mirrors `CATEGORY` in `src/lib/component-categories.ts` (the script is CommonJS JS and cannot import the TS module).
- [ ] **Step 2:** Verify that `node scripts/reverb-priceguide-scraper.js --help` or a dry flag, if the script has one (Grep for `process.argv` first), runs. Otherwise run `node -c scripts/reverb-priceguide-scraper.js` to syntax-check it, and run `npm run db "SELECT count(*) FROM components WHERE category = 'dac_amp'"` via `-f` to report how many components this un-blocks.
- [ ] **Step 3:** Commit: `fix(reverb): price-guide job skipped dac_amp (legacy 'combo' spelling)`

### Task 2: Shared component insert (extracted from the approve route)

**Files:**
- Create: `src/lib/candidate-review/insert-component.ts`
- Modify: `src/app/api/admin/component-candidates/[id]/approve/route.ts`
- Test: `src/lib/__tests__/candidate-insert-component.test.ts`

**Interfaces:**
- Produces:
  - `type CandidateRow = Database['public']['Tables']['new_component_candidates']['Row']` (Grep `src/types/supabase.ts` for the exported `Database` name first)
  - `type ComponentInsert = Database['public']['Tables']['components']['Insert']`
  - `buildComponentInsert(candidate: CandidateRow, overrides?: Partial<ComponentInsert>): ComponentInsert`: the exact field mapping the route uses today (`name ← model`, `price_new ← price_estimate_new`, expert fields, `source: 'candidate_approval'`), with `overrides` applied last
  - `insertComponentFromCandidate(client: SupabaseClient, candidate: CandidateRow, overrides?: Partial<ComponentInsert>): Promise<ComponentRow>`: inserts and returns the row, and throws the Supabase error
  - `seedUsedPriceRange(c: Pick<CandidateRow,'price_observed_min'|'price_observed_max'|'listing_count'>): { price_used_min: number|null; price_used_max: number|null }`
  - `SPEC_COLUMN_MAP: Record<string, keyof ComponentInsert>`: `{ impedance: 'impedance', driver_type: 'driver_type', msrp: 'price_new', sensitivity_db_mw: 'sensitivity_db_mw', sensitivity_db_v: 'sensitivity_db_v', manufacturer_url: 'manufacturer_url' }`. Unknown fields go to `technical_specs` jsonb.

- [ ] **Step 1: Write failing tests**
  - `buildComponentInsert maps candidate fields exactly as the approve route did`: build a full candidate fixture and assert every key of the route's old object (copy the list from the route).
  - `overrides win over candidate fields`: `brand: 'FiiO'` override over candidate `'Fiio'`.
  - `seedUsedPriceRange`: `(100,140,2) → {100,140}`; `(100,200,3) → {100,200}` (exactly 2×); `(100,140,1) → nulls` (one listing); `(100,201,5) → nulls` (spread too wide); `(0,140,3) → nulls`; `(null,140,3) → nulls`.
- [ ] **Step 2:** Run `npx vitest run src/lib/__tests__/candidate-insert-component.test.ts`. Expected: FAIL (module not found).
- [ ] **Step 3:** Implement. Then change the route to call `insertComponentFromCandidate(supabaseServer, candidate)` with no overrides, so its behavior is unchanged. Keep its auth, validation, status update, `invalidateRecommendationCache()` and error handling where they are.
- [ ] **Step 4:** Run the test file plus `npm run type-check` and `npm run lint`. Expected: PASS.
- [ ] **Step 5:** Commit: `refactor(admin): extract candidate→component insert into shared lib`

### Task 3: Rule stage

**Files:**
- Create: `src/lib/candidate-review/normalize.ts`, `src/lib/candidate-review/rules.ts`
- Test: `src/lib/__tests__/candidate-rules.test.ts`

**Interfaces:**
- Produces:
  - `normalizeName(s: string | null | undefined): string`: lowercase, `&amp;`→`&`, strip diacritics, then collapse every non-alphanumeric run, **including spaces**, so `"HD 660 S2"` and `"HD 660S2"` both become `"hd660s2"`
  - `type CatalogEntry = { id: string; brand: string; name: string; category: string; manufacturer_url: string | null }`
  - `findExactDuplicate(brand: string, model: string, catalog: CatalogEntry[]): CatalogEntry | null`: compares `normalizeName(brand) + normalizeName(name)`
  - `type RuleResult = { reasons: string[]; duplicateOf: CatalogEntry | null }`
  - `checkCandidateRules(c: { brand: string; model: string }, catalog: CatalogEntry[]): RuleResult`
  - `GENERIC_BRAND_WORDS = ['audio','acoustics','acoustic','sound','labs','lab','digital','electronics','design','hifi','pro']`

Reason codes are fixed strings: `html-entity`, `multi-product`, `listing-noise`, `not-audio`, `other-brand:<brand>`, `no-model`, `duplicate`. Port the regexes from the spike's `rules.js` (`/private/tmp/claude-501/-Users-joe-hifinder/17ec144d-8892-4b4a-b1be-59e1535ad254/scratchpad/rules.js`), with these changes:
- listing-noise: `paypal|venmo|zelle|cashapp` and `repost|bnib|bnis` **without** `\b`, `\b\d+[.,]\d{2}\b`, `[€£$]\s?\d`
- multi-product: a `/` between two alphanumeric tokens, and `\bstack\b`
- not-audio: add `power supply`, `\bpsu\b`
- other-brand: skip any catalog brand whose normalized form is in `GENERIC_BRAND_WORDS`, or that is shorter than 3 characters

- [ ] **Step 1: Write failing tests**, one `it` per row and asserting the reason code:

  | input (brand, model) | expected |
  |---|---|
  | `Etymotic`, `EJ09PayPal 475.00 Repost` | includes `listing-noise` |
  | `Schiit`, `Magnius/Modius Stack` | includes `multi-product` |
  | `Luxman`, `PL-50 power supply` | includes `not-audio` |
  | `Fiio`, `M11 Digital Audio Player` | `reasons` is `[]` (no `other-brand:audio`) |
  | `Drop`, `HD6XX Sennheiser` (fixture catalog includes brand `Sennheiser`) | includes `other-brand:sennheiser` |
  | `Sennheiser`, `HD 660 S2` vs catalog `Sennheiser`/`HD 660S2` | `duplicate`, `duplicateOf.id` set |
  | `FIIO`, `k7` vs catalog `FiiO`/`K7` | `duplicate` |
  | `Moondrop`, `Blessing 3 &amp; Chu 2` | `html-entity` and `multi-product` |
  | `Sennheiser`, `HD 6XX` | `[]` |
  | `Hifiman`, `x` | `no-model` |

  Also run the spike's 60-row sample as a regression check: load `sample60.json` and `components.json` from the spike scratchpad if they exist, otherwise skip with `it.skipIf`. Assert that flagged ≥ 19/60 (the spike flagged 32%, about 19) and that none of the four fixed rows above regress.
- [ ] **Step 2:** Run `npx vitest run src/lib/__tests__/candidate-rules.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement `normalize.ts` and `rules.ts`.
- [ ] **Step 4:** Rerun. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(candidates): rule stage for automated candidate review`

### Task 4: Page fetch and value check

**Files:**
- Create: `src/lib/candidate-review/fetch-page.ts`, `src/lib/candidate-review/value-check.ts`
- Test: `src/lib/__tests__/candidate-value-check.test.ts`, `src/lib/__tests__/candidate-fetch-page.test.ts`

**Interfaces:**
- Produces:
  - `type PageResult = { url: string; ok: boolean; status: number | null; text: string; error?: string }`
  - `createPageFetcher(opts?: { fetchImpl?: typeof fetch; timeoutMs?: number; wait?: (ms: number) => Promise<void> }): (url: string) => Promise<PageResult>`. It is serial (an internal promise chain), caches per URL, retries once on 429, and `wait` is injectable so tests don't sleep. Its User-Agent is `HiFinderCatalogBot/1.0 (+https://hifinder.app)`.
  - `htmlToText(html: string): string`: drop `<script>`/`<style>`, strip tags, decode `&nbsp; &amp; &#8364; &euro; &pound; &#36;` and numeric entities, and collapse whitespace
  - `type SpecClaim = { field: string; value: string | number | boolean; unit?: string | null; url: string }`
  - `modelAppearsOnPage(model: string, text: string): boolean`: true when `normalizeName(model)` is a substring of `normalizeName(text)`, **and** the next character after the match in the normalized text is not a digit (so "hd66" does not match "hd660s2")
  - `valueAppearsOnPage(claim: SpecClaim, text: string): boolean`

`valueAppearsOnPage` rules, which the executor implements:
- number with a unit: the number, with digit boundaries on both sides (not adjacent to another digit, `.` or `,`-digit), within 3 characters of a unit alias. The aliases are: `ohm: ['ω','Ω','ohm','ohms']`, `db: ['db']`, `mw: ['mw']`, `hz/khz`, `v`
- price (`field` is `msrp`, `price` or ends with `_price`): `unit` is a currency code (`USD`, `EUR`, `GBP`, …). It passes only if the symbol or code for that currency is within 3 characters of the number. `399` matches `399`, `399.00` and `399,00`
- string (`driver_type` etc.): case-insensitive normalized substring
- boolean: never verifiable, so always false. The gate treats it as unverified.

- [ ] **Step 1: Write failing tests** (`candidate-value-check.test.ts`):
  - `rejects $399 against a page showing €355`: claim `{field:'msrp', value:399, unit:'USD'}`, text `"Price: €355,00 incl. VAT"` → false
  - `accepts $399.00 for 399 USD` → true
  - `accepts 300 Ω and 300 ohms for impedance 300 ohm` → true for both
  - `does not match 300 inside 1300 Ω` → false
  - `does not match 300 inside SKU 30012 ohm-free text` → false
  - `modelAppearsOnPage('HD 660 S2', 'Sennheiser HD 660S2 open-back')` → true
  - `modelAppearsOnPage('HD 66', 'Sennheiser HD 660S2')` → false
  - `modelAppearsOnPage('HE-1000se (V2)', 'HIFIMAN HE1000se V2')` → true (regex-special characters)
  - `bot wall: modelAppearsOnPage('Bathys', 'Just a moment... Checking your browser')` → false
  - `htmlToText decodes &euro; and strips <script>` → the text contains `€` and not the script body
- [ ] **Step 2: Write failing tests** (`candidate-fetch-page.test.ts`), with a fake `fetchImpl` and a `wait` spy:
  - `retries once on 429 then returns ok`: first 429 (`Retry-After: 2`), then 200. `wait` is called with `2000` and the result is `ok: true`
  - `gives up after second 429`: `ok: false`, `status: 429`, and the fetch is called exactly twice
  - `caches by URL`: two calls make one `fetchImpl` call
  - `serializes`: start two different URLs at once and assert the second `fetchImpl` call starts after the first resolves
  - `timeout yields ok:false with error 'timeout'`, using an `AbortSignal`-aware fake
- [ ] **Step 3:** Run both files. Expected: FAIL.
- [ ] **Step 4:** Implement.
- [ ] **Step 5:** Rerun. Expected: PASS.
- [ ] **Step 6:** Commit: `feat(candidates): raw-page fetcher and mechanical value check`

### Task 5: AI verdict parsing and the strict gate

**Files:**
- Create: `src/lib/candidate-review/verdict.ts`, `src/lib/candidate-review/gate.ts`
- Test: `src/lib/__tests__/candidate-gate.test.ts`

**Interfaces:**
- Consumes: `SpecClaim`, `PageResult`, `modelAppearsOnPage`, `valueAppearsOnPage` (Task 4), `CatalogEntry`, `normalizeName`, `findExactDuplicate` (Task 3), `normalizeCategory`, `CATEGORY` (existing)
- Produces:
  - `type AiVerdict = { verdict: 'approve'|'merge'|'reject'|'needs_research'; brand: string; model: string; category: string|null; category_clear: boolean; merge_component_id: string|null; identity_url: string|null; specs: SpecClaim[]; conflicts: string[]; reason: string }`
  - `parseAiVerdict(raw: string): { ok: true; verdict: AiVerdict } | { ok: false; error: string }`. It takes the first `{` to the last `}` of `raw`, validates every field by hand (no zod; it isn't a dependency), and rejects unknown verdicts. `category` must pass `normalizeCategory`, and is stored normalized.
  - `REFERENCE_HOSTS = ['crinacle.com','audiosciencereview.com','rtings.com','squig.link','headphones.com','soundstagenetwork.com']`
  - `isTrustedIdentityHost(url: string, brand: string, manufacturerHosts: string[]): 'manufacturer'|'reference'|null`. It strips `www.`, and `manufacturerHosts` are the hosts of the existing `components.manufacturer_url` for this brand. A host also counts as the manufacturer's if it contains `normalizeName(brand)` (so `fiio.com` matches brand `Fiio`).
  - `type GateInput = { ai: AiVerdict; identityPage: PageResult | null; specPages: Record<string, PageResult>; sameBrandCatalog: CatalogEntry[]; manufacturerHosts: string[] }`
  - `type VerifiedSpec = SpecClaim & { verified: boolean }`
  - `type GateOutcome = { status: 'approved'|'merged'|'rejected'|'needs_research'; failed: string[]; mergeComponentId: string|null; specs: VerifiedSpec[] }`
  - `decideOutcome(input: GateInput): GateOutcome`

The failed-condition codes are fixed strings: `ai_not_approve`, `no_identity_url`, `identity_fetch_failed`, `identity_not_on_page`, `identity_host_untrusted`, `category_invalid`, `category_unclear`, `conflicts`, `duplicate`, `merge_target_unknown`, `ai_output_invalid`.

- [ ] **Step 1: Write failing tests**: one happy path plus one test per failed code. Each flips exactly one input from the happy path and asserts `status` and `failed`:
  - happy: AI approve, `identity_url` `https://www.sennheiser-hearing.com/...`, page text contains "HD 490 Pro", `manufacturerHosts` contains that host, `category: 'cans'`, clear, no conflicts, no duplicate → `approved`, `failed: []`
  - each single flip → `needs_research` with exactly that code
  - `merge with a known id → merged, mergeComponentId set`; `merge with an id not in sameBrandCatalog → needs_research [merge_target_unknown]`
  - `reject → rejected`
  - `spec whose page lacks the value → verified:false, status still approved`. Unverified specs are dropped later and do not block approval.
  - `parseAiVerdict`: JSON wrapped in prose parses; missing `identity_url` key → `ok:false`; `verdict:'maybe'` → `ok:false`; `category:'headphones'` → normalized `'cans'`; `category:'speaker'` → `ok:true` with `category` null, which the gate then fails as `category_invalid`
  - `isTrustedIdentityHost('https://www.fiio.com/k7', 'Fiio', [])` → `'manufacturer'`; `('https://www.amazon.com/...', 'Fiio', [])` → null; `('https://crinacle.com/...', 'Moondrop', [])` → `'reference'`
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Rerun. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(candidates): strict approval gate and AI verdict parser`

### Task 6: Migration for `review_evidence`

**Files:**
- Create: `migrations/add-candidate-review-evidence.sql`
- Modify: `src/types/supabase.ts` (regenerated)

- [ ] **Step 1:** Write `ALTER TABLE new_component_candidates ADD COLUMN IF NOT EXISTS review_evidence jsonb;` with a header comment explaining the column. It's additive and nullable.
- [ ] **Step 2: JOE GATE.** This changes the production schema. Ask, then run `npm run db -- -f migrations/add-candidate-review-evidence.sql`.
- [ ] **Step 3:** `npm run db:types`, then `git diff --stat src/types/supabase.ts`. Expected: only `review_evidence` lines added. If the regen pulls unrelated drift, keep only the `review_evidence` hunks and say so.
- [ ] **Step 4:** Commit: `feat(db): review_evidence column on new_component_candidates`

### Task 7: CLI — `rules`, `next`, `apply`, `report`

**Files:**
- Create: `scripts/candidate-review/review.ts`, `scripts/candidate-review/db.ts`
- Modify: `package.json` (add `"review:candidates": "tsx scripts/candidate-review/review.ts"`), `.gitignore` (add `scripts/candidate-review/runs/`)

**Interfaces:**
- Consumes: everything from Tasks 2–5. Import `scripts/eval/load-env` first, as `eval-recommendations.ts` does.
- Produces (CLI contract, used by Task 8's prompt):
  - `rules [--dry-run] [--limit N]`: for each `pending` row, run `checkCandidateRules`. An exact duplicate becomes `merged` with `merged_with_component_id`, any other reason becomes `rejected`, and no reasons leaves the row untouched. It prints `rules: X rejected, Y merged, Z survivors`.
  - `next --limit N`: prints a JSON array of `{ candidate, sameBrandCatalog, categories }` for the oldest-first `pending` rows. `categories` is `Object.values(CATEGORY)`. Same-brand matching uses `normalizeName(brand)`. It writes nothing.
  - `apply <verdict-file> [--dry-run] [--run-dir DIR]`: the file is `{ "candidate_id": "...", "raw": "<subagent output>" }`. It runs `parseAiVerdict`, fetches the identity URL and every spec URL through one `createPageFetcher`, runs `decideOutcome`, then writes. It prints one line: `<status> <brand> <model> [failed codes]`.
  - `report <run-dir>`: a markdown summary of a dry run, with counts by status, a table of every candidate (status, AI verdict, failed codes, verified/nulled specs, identity URL), and a section listing the approvals in full. It writes `<run-dir>/report.md`.

`apply` write rules:
- **evidence** = `{ pipeline_version:'v1', stage:'ai', run_id, ai: <parsed or raw+error>, identity:{url, ok, status, model_found}, specs: VerifiedSpec[], gate:{status, failed} }`. For rules: `{ pipeline_version:'v1', stage:'rules', reasons }`.
- **approved:** re-run `findExactDuplicate` against a fresh catalog fetch just before inserting. If there is now a duplicate, write `merged` instead. Otherwise call `insertComponentFromCandidate` with these overrides: AI `brand`, `model`→`name`, `category`, verified specs through `SPEC_COLUMN_MAP` (unknown fields into `technical_specs`), `manufacturer_url` = identity URL when its host is `'manufacturer'`, `seedUsedPriceRange(candidate)`, and `source: 'candidate_review_bot'`. Clear the copied candidate-only fields (`price_new` from the candidate's unverified `price_estimate_new`, `sound_signature`, `needs_amp`) unless they were verified.
- **candidate update:** `.update({...}).eq('id', id).eq('status', 'pending')`. If 0 rows are updated after an insert, log `RACE` and exit non-zero so the nightly task stops.
- **dry-run:** no DB writes. Write `<run-dir>/<candidate_id>.json` with the evidence and the would-be component.
- **after a run that approved anything** (not dry-run): `POST ${SITE_URL ?? 'https://hifinder.app'}/api/cache/invalidate` with `Authorization: Bearer ${CRON_SECRET}` and body `{"tag":"recommendations"}`. A failure here is a warning, not an error. Expose this as `invalidate` subcommand so the nightly task calls it once at the end.

- [ ] **Step 1:** Implement `db.ts`: `loadCatalog()`, `loadManufacturerHosts(brand)`, `listPending(limit)`, `getCandidate(id)`, `writeVerdict(id, patch)`. Use a service-role client built from env, as `eval-recommendations.ts` does (Grep how it builds its client).
- [ ] **Step 2:** Implement `review.ts`, parsing subcommands with `process.argv` (no new dependency).
- [ ] **Step 3:** Verify `rules --dry-run --limit 60`. Expected: the counts print, and `npm run db "SELECT status, count(*) FROM new_component_candidates GROUP BY 1"` is unchanged (793 total, 789 pending).
- [ ] **Step 4:** Verify `next --limit 2`. Expected: valid JSON with two candidates and their same-brand catalogs.
- [ ] **Step 5:** Verify `apply --dry-run` against a hand-written verdict file for the spike's `HD 660 S2` (merge into the existing HD 660S2 id) and a fake-approve file. Expected: `merged` / `needs_research` with correct codes, the JSON files are written, and the DB is unchanged.
- [ ] **Step 6:** `npm run type-check && npm run lint`. Expected: pass.
- [ ] **Step 7:** Commit: `feat(candidates): review CLI (rules/next/apply/report)`

### Task 8: Verifier prompt and nightly runbook

**Files:**
- Create: `scripts/candidate-review/verifier-prompt.md`, `scripts/candidate-review/NIGHTLY.md`

- [ ] **Step 1:** Write `verifier-prompt.md`, the subagent's whole instructions. It covers:
  - the input shape from `next`
  - the budget (≤3 WebSearch, ≤2 WebFetch, one at a time, one retry on 429)
  - preferring the manufacturer's own product page as `identity_url`
  - `merge` when a `sameBrandCatalog` entry is the same product under a different spelling
  - `reject` for non-audio, bundles, accessories or nonexistent products
  - `needs_research` when unsure
  - **cite only values you saw on the page you cite, with the currency as shown, and never convert currency**
  - output exactly one JSON object matching `AiVerdict` and nothing else

  Embed the `AiVerdict` shape verbatim from Task 5.
- [ ] **Step 2:** Write `NIGHTLY.md`, which is the scheduled task's prompt body:
  1. `cd /Users/joe/hifinder`, `git status` clean check
  2. `npm run review:candidates -- rules`
  3. `npm run review:candidates -- next --limit 50 > $RUN/batch.json`
  4. For each candidate, **serially**: spawn one subagent (`model: sonnet`) with `verifier-prompt.md` and that candidate's JSON, write `{candidate_id, raw}` to `$RUN/<id>.verdict.json`, and run `apply` on it immediately
  5. Stop on any non-zero `apply` exit
  6. `invalidate`
  7. Print a five-line summary

  `$RUN` is `scripts/candidate-review/runs/<ISO date>`. A `--dry-run` variant section passes `--dry-run` to `rules` and `apply` and ends with `report`.
- [ ] **Step 3: Smoke test (dry run, 3 candidates).** Follow `NIGHTLY.md`'s dry-run variant by hand in this session for `--limit 3`. Expected: three verdict files, three evidence files and a `report.md`, with the DB unchanged. Record the token/time cost against the spike's ~$0.05 per candidate.
- [ ] **Step 4:** Commit: `feat(candidates): verifier prompt and nightly runbook`

### Task 9: Weekly digest email

**Files:**
- Create: `src/lib/candidate-review/digest.ts`
- Modify: `scripts/candidate-review/review.ts` (add `digest`)
- Test: `src/lib/__tests__/candidate-digest.test.ts`

**Interfaces:**
- Produces: `buildDigest(input: { approved: CandidateRow[]; overridden: CandidateRow[]; counts: Record<string, number>; days: number; sample?: (rows: CandidateRow[], n: number) => CandidateRow[] }): { subject: string; text: string; html: string }`
- CLI: `digest [--days 7] [--send]`. `approved` = rows `reviewed_by='candidate-review-bot'` and `status='approved'` in the window. `overridden` = rows whose `review_evidence->'ai'->>'verdict' = 'approve'` and whose status is not `approved`. Sample 5 approvals at random. Without `--send` it prints `text`; with it, it sends via `new Resend(process.env.RESEND_API_KEY).emails.send({ from: 'HiFinder <hello@hifinder.app>', to: process.env.REVIEW_DIGEST_TO, subject, text, html })` and exits non-zero on `error`, or if `REVIEW_DIGEST_TO` is unset.

- [ ] **Step 1: Failing tests:**
  - `subject includes counts`: `"Catalog review: 3 approved, 1 overridden (7 days)"`
  - `empty week still produces a digest saying 0 approvals`
  - `samples at most 5 approvals`, with an injected deterministic `sample`
  - `each approval line shows brand, model, category and identity URL from review_evidence`
  - `html escapes model names` (`<script>` in a model name)
- [ ] **Step 2:** Run. Expected: FAIL. Implement. Rerun. Expected: PASS.
- [ ] **Step 3:** Add `REVIEW_DIGEST_TO=joenangle@gmail.com` to `/Users/joe/hifinder/.env.local`, appended, after checking the key isn't already there. Then run `digest` without `--send`. Expected: the text prints.
- [ ] **Step 4:** **JOE GATE:** this sends an email. With his OK, run `digest --send` once. Expected: no error, and Joe confirms he received it.
- [ ] **Step 5:** Commit: `feat(candidates): weekly spot-check digest email`

### Task 10: Admin page stops presenting completeness as approvability

**Files:**
- Modify: `src/app/admin/page.tsx` (`calculateQualityBreakdown` at ~L91, the list at ~L790–851, and the three fetches at L184/L326/L351), `scripts/component-candidate-extractor.js:258` (comment only)

- [ ] **Step 1:** Rename the function to `calculateCompletenessBreakdown`, relabel the visible "%"/bar to "Data completeness", and add a doc comment saying it counts filled fields and is not an approval signal.
- [ ] **Step 2:** Change the three fetches from `sortBy=quality_score&sortOrder=desc` to `sortBy=listing_count&sortOrder=desc`. Grep `src/app/api/admin/component-candidates/route.ts` to confirm `listing_count` is an accepted `sortBy`; add it there if the route whitelists columns.
- [ ] **Step 3:** Add `review_evidence` to the page's `ComponentCandidate` type. Under each candidate, when `review_evidence?.gate` exists, show `gate.status` and `gate.failed.join(', ')`; for the rules stage, show `reasons`.
- [ ] **Step 4:** Add a comment above `calculateQualityScore` in the extractor saying the same thing as in Step 1.
- [ ] **Step 5:** `npm run type-check && npm run lint`, then `preview_start` the dev server and open `/admin`. Signing in needs Joe's Google account; if the page redirects to sign-in, report "unverified in browser" rather than working around auth.
- [ ] **Step 6:** Commit: `fix(admin): candidate quality bar is data completeness, not approvability`

### Task 11: Docs

**Files:**
- Modify: `CLAUDE.md` (new "Candidate Review Pipeline" section after "Rate Limiting"), the memory file `memory/` (one new topic file plus a `MEMORY.md` pointer)

- [ ] **Step 1:** CLAUDE.md section: the source-of-truth files, the CLI commands, "AI proposes, code decides", what `needs_research` means (parked, nobody reviews it), the schedule, `REVIEW_DIGEST_TO`, and the conservative price seed.
- [ ] **Step 2:** Commit: `docs(claude): document candidate review pipeline`

---

## Rollout (after Tasks 0–11)

- [ ] **R1: Full dry run, JOE GATE.** Run `rules --dry-run` over all pending rows plus the `NIGHTLY.md` dry-run variant over 50 survivors. Publish `report.md` to Joe (`SendUserFile`). Wait for his approval.
- [ ] **R2: Real backlog runs.** After approval: `rules` for real, then the AI stage in supervised batches of 50. After each batch, check `SELECT status, count(*) …` and spot-read 3 approvals.
- [ ] **R3: Land the code where the schedule runs. JOE GATE.** The tasks run in `/Users/joe/hifinder`, so the branch must be merged into that checkout's branch, which means Joe approves the merge/push.
- [ ] **R4: Scheduled tasks.** Use `mcp__scheduled-tasks__create_scheduled_task` twice:
  - `candidate-review-nightly`, `cronExpression: '7 3 * * *'`, prompt = `NIGHTLY.md`'s real-run section
  - `candidate-review-digest`, `cronExpression: '13 9 * * 1'`, prompt = `cd /Users/joe/hifinder && npm run review:candidates -- digest --send`, then report the exit status

  Tell Joe these only run while the desktop app is open, and catch up on next launch.
