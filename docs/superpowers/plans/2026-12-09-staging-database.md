# Staging Database Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give staging.hifinder.app (and every Vercel Preview deploy) its own Supabase database, so schema changes and write paths can be tested without touching production data.

**Architecture:** A second free Supabase project, `hifinder-staging`, gets production's `public` schema (tables, RLS policies, functions) and a copy of the catalog tables only, never user data. Vercel's three Supabase variables are split: Production (and Development, for now) keep the production project, Preview points at staging. `npm run db:staging` and a catalog-refresh script make staging a one-command target, guarded so they can never write to production.

**Tech Stack:** Supabase (Free plan), Postgres 17 (`pg_dump`/`psql` 17), Vercel CLI, Node `node:test` for the script tests.

**Spec:** None separate. The design was agreed with Joe in conversation on 2026-12-09; its decisions are recorded under "Decisions" below.

## Decisions (2026-12-09)

- **Separate free project, not Supabase Branching.** The org (`acsuviaiskxjqwpvykbx`, "hifinder") is on the Free plan with one project; Branching needs Pro ($25/mo) and expects `supabase/migrations/`, but this repo applies hand-written SQL from `migrations/`.
- **Catalog data only.** User and private tables are created (schema) but never filled. This keeps real people's data out of staging and means staging can never email a real user.
- **Preview, not just the staging branch.** All Preview deploys (`staging` and `claude/*`) move to the staging database. Development (`.env.local`, Vercel Development) stays on production for now; revisit separately.
- **Every outward write needs Joe's OK at execution time:** creating the project, changing Vercel variables, redeploying.

## Global Constraints

- Production project ref `dqvuvieggqltkznluvol` must never be a staging target. Every staging tool refuses a URL containing it.
- Staging project: name `hifinder-staging`, org `acsuviaiskxjqwpvykbx`, region `us-east-2`, Free plan, cost $0.
- Never print a key, password or connection string in chat or logs. Joe enters secret values himself (`! vercel env add …`, or editing `.env.local`).
- Never copy a table on the PRIVATE list (Task 3) into staging.
- `main` is protected by a ruleset (PR + passing `check`): all repo changes go through a `claude/*` branch and a PR.
- US English in all copy and docs.

## Review Focus

1. **A typo points a staging command at production.** Expect a refusal naming the problem, before any SQL runs. Pinned by the `db-target` tests in Task 2.
2. **A new table holding user data is added later and the refresh copies it.** Expect the refresh to stop and list every unclassified table rather than guess. Pinned by the `tables` tests and the runtime check in Task 3.
3. **Removing a Vercel variable from Preview also removes it from Production.** Expect production to stay untouched. Task 4 checks `vercel env ls` and hifinder.app after each removal, before continuing.
4. **Staging still serves the old database after the variables change** (`NEXT_PUBLIC_*` values are inlined at build time). Expect a redeploy, then proof that requests reach the staging project. Task 4, Steps 6–7.
5. **Staging has paused** (Free projects pause after 7 days without activity). Expect the refresh and `db:staging` to fail with a hint to restore it in the dashboard, not a bare connection error. Pinned by the connection-check step in Task 3.

---

### Task 1: Create the staging project

**Gate:** ask Joe before Step 2. This creates a cloud resource.

**Files:**
- Modify: `.env.local` (Joe edits it: never commit, never print)

**Interfaces:**
- Produces: `.env.local` keys `STAGING_DATABASE_URL` and `STAGING_SUPABASE_DB_PASSWORD` (same formats as `DATABASE_URL` and `SUPABASE_DB_PASSWORD`: pooler URL without the password, password separately); a staging project ref, recorded in the PR description.

- [ ] **Step 1: Check the free-tier slot.** Supabase MCP `list_projects`: expect exactly one project (`hifinder`). If there are two, stop: the Free plan allows two active projects.
- [ ] **Step 2: Create the project.** Load MCP `create_project`'s schema and follow whatever cost confirmation it requires (as of 2026-12-09 the available tools had no separate cost tool; check again at execution). Show Joe the cost ($0 expected on the Free plan), then create it with name `hifinder-staging`, region `us-east-2`, org `acsuviaiskxjqwpvykbx`. If the Dashboard is simpler, Joe can create it there with the same values.
- [ ] **Step 3: Wait until healthy.** `get_project` until status is `ACTIVE_HEALTHY`.
- [ ] **Step 4: Joe adds the two `STAGING_*` keys to `.env.local`.** He copies the pooler connection string from Dashboard → Connect and the database password set at creation. Verify with names only: `grep -oE '^STAGING_[A-Z_]+' .env.local` lists both keys.

### Task 2: `npm run db:staging`

**Files:**
- Create: `scripts/staging/db-target.cjs`
- Create: `scripts/staging/db-target.test.cjs`
- Modify: `scripts/run-sql.js` (use `resolveDbTarget` in place of its inline `get('DATABASE_URL')` / `get('SUPABASE_DB_PASSWORD')`)
- Modify: `package.json` (scripts `db:staging`, `test:scripts`)
- Modify: `.github/workflows/ci.yml` (run `npm run test:scripts` next to `test:hooks`)

**Interfaces:**
- Produces: `resolveDbTarget(get: (key: string) => string | null, target: 'prod' | 'staging') => { url: string, password: string }`. It throws `Error` with the messages below. `PROD_REF = 'dqvuvieggqltkznluvol'` is exported too.
- `package.json`: `"db:staging": "DB_TARGET=staging node scripts/run-sql.js"`, `"test:scripts": "node --test scripts/staging/"`

- [ ] **Step 1: Write the failing tests** in `db-target.test.cjs` (`node:test` + `node:assert/strict`):
  - `prod target reads DATABASE_URL and SUPABASE_DB_PASSWORD`
  - `staging target reads STAGING_DATABASE_URL and STAGING_SUPABASE_DB_PASSWORD`
  - `staging URL containing the production ref throws` with message `/points at production/`
  - `missing key throws naming it`: staging with no `STAGING_DATABASE_URL` throws `/STAGING_DATABASE_URL/`
  - `unknown target throws`: `'stage'` throws `/unknown DB_TARGET/`
- [ ] **Step 2: Run `npm run test:scripts`.** Expect FAIL (module not found).
- [ ] **Step 3: Implement `resolveDbTarget`, then wire it into `run-sql.js`** with `process.env.DB_TARGET || 'prod'`. When the target is `staging`, a failed `psql` connection prints `Staging may be paused: restore it at Supabase Dashboard → hifinder-staging`.
- [ ] **Step 4: Run `npm run test:scripts`.** Expect PASS, 5 tests.
- [ ] **Step 5: Smoke test.** `npm run db "select current_database()"` still works (prod). `npm run db:staging "select count(*) from pg_tables where schemaname='public'"` returns `0` (empty staging project).
- [ ] **Step 6: Commit** `feat(staging): db:staging target with production guard`.

### Task 3: Copy the schema and catalog data

**Files:**
- Create: `scripts/staging/tables.cjs`
- Create: `scripts/staging/tables.test.cjs`
- Create: `scripts/staging/refresh-catalog.sh`
- Modify: `package.json` (script `staging:refresh`: `bash scripts/staging/refresh-catalog.sh`)

**Interfaces:**
- Consumes: `resolveDbTarget`, `PROD_REF` (Task 2).
- Produces: `CATALOG`, `PRIVATE`, `OPS` (string arrays) and `unclassified(tableNames: string[]) => string[]`, exported from `tables.cjs`.

Classification, from the production inventory of 2026-12-09 (32 public tables):

| List | Tables |
|---|---|
| `CATALOG` (copied) | `components`, `component_specifications`, `curated_systems`, `configurations`, `fr_measurements`, `price_trends`, `reverb_priceguide_mappings`, `used_listings`, `used_listings_archive`, `reddit_mentions`, `new_component_candidates` |
| `PRIVATE` (never copied) | `users`, `accounts`, `sessions`, `verification_tokens`, `user_gear`, `user_stacks`, `stack_components`, `user_preferences`, `wishlists`, `saved_searches`, `price_alerts`, `alert_history`, `email_subscribers`, `component_ratings`, `affiliate_clicks`, `affiliate_revenue` |
| `OPS` (schema only) | `rate_limits`, `reddit_scraper_state`, `aggregation_errors`, `aggregation_stats`, `listing_moderation` |

`stack_components` has no `user_id` column but belongs to `user_stacks`, so it is PRIVATE.

- [ ] **Step 1: Write the failing tests** in `tables.test.cjs`:
  - `lists are disjoint`: no table appears in two lists
  - `inventory of 2026-12-09 is fully classified`: `unclassified(<the 32 names above>)` deep-equals `[]`
  - `new table is reported`: `unclassified(['components', 'user_badges'])` deep-equals `['user_badges']`
  - `private list includes users and email_subscribers`
- [ ] **Step 2: Run `npm run test:scripts`.** Expect FAIL, then implement `tables.cjs`, then expect PASS.
- [ ] **Step 3: Install pg_dump 17.** `brew install postgresql@17`; `/opt/homebrew/opt/postgresql@17/bin/pg_dump --version` prints `17.x`. The Homebrew default is 14, which refuses to dump a Postgres 17 server.
- [ ] **Step 4: Match extensions.** MCP `list_extensions` on both projects; enable on staging any extension installed in production but not in staging.
- [ ] **Step 5: Copy the schema once (Joe OK).** Run pg_dump 17 with `--schema-only --schema=public --no-owner` against production, and apply the output with `npm run db:staging -- -f <dump>`. Keep privileges (staging has the same `anon` / `authenticated` roles). Write the dump to the scratchpad, never into the repo.
- [ ] **Step 6: Verify the schema.** Run on both databases and expect equal results: the public table count (32), `select count(*) from pg_policies where schemaname='public'`, and `select count(*) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public'`. Also check that `rate_limit_hit` exists on staging.
- [ ] **Step 7: Write `refresh-catalog.sh`.** In order:
  1. Resolve both targets through `db-target.cjs` and refuse if the staging URL contains `PROD_REF`.
  2. Run a connection check against staging, with the "paused" hint from Task 2 on failure.
  3. Fetch production's public table names and stop if `unclassified()` returns any, printing `Classify <names> in scripts/staging/tables.cjs`.
  4. In one transaction on staging: `TRUNCATE <CATALOG> CASCADE`, then pg_dump 17 `--data-only` of the CATALOG tables piped into `psql`.
  5. Print row counts per CATALOG table for both databases.

  The script never names a PRIVATE table in any write.
- [ ] **Step 8: Run `npm run staging:refresh` (Joe OK).** Expect equal counts for every CATALOG table (`components` was 791 on 2026-12-09), and `select count(*) from users` on staging returns `0`.
- [ ] **Step 9: Commit** `feat(staging): catalog refresh with table classification`.

### Task 4: Point Vercel Preview at staging

**Gate:** ask Joe before Step 2. This changes live deployment settings. Run every `vercel` command with `--cwd /Users/joe/hifinder` (the folder linked to the `hifinder` project). Never use `--yes`.

**Files:** none in the repo.

**Interfaces:**
- Consumes: staging project URL and keys (Task 1).
- Produces: Preview deploys read `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY` from staging. Production and Development are unchanged.

- [ ] **Step 1: Record the starting state.** `vercel env ls` shows each of the three names, with the environments it covers. Today each is a single variable covering Production, Preview and Development.
- [ ] **Step 2: Detach Preview from one variable, `NEXT_PUBLIC_SUPABASE_URL`, first.** The syntax (checked 2026-12-09, CLI 50.37.3) is `vercel env rm NEXT_PUBLIC_SUPABASE_URL preview`. Answer its confirmation prompt only after Joe's OK. `--yes` means something different in each Vercel command (for `curl` it creates a project), so don't use it.
- [ ] **Step 3: Verify immediately.** `vercel env ls` still shows Production and Development for that name, and `curl -s -o /dev/null -w '%{http_code}' https://hifinder.app/` returns `200`. If Production lost the variable, stop and restore it before anything else.
- [ ] **Step 4: Add the staging value for Preview.** The URL comes from MCP `get_project_url`. The publishable key comes from MCP `get_publishable_keys`. Joe adds the secret key himself: `! vercel env add SUPABASE_SERVICE_ROLE_KEY preview`.
- [ ] **Step 5: Repeat Steps 2–4** for the other two names.
- [ ] **Step 6: Redeploy staging (Joe OK).** `vercel redeploy` on the current staging deployment (find it with `vercel alias ls | grep staging`). `NEXT_PUBLIC_*` values are inlined at build time, so the existing build still points at production.
- [ ] **Step 7: Prove each site reaches the right database.**
  - `vercel curl /api/components --cwd /Users/joe/hifinder --deployment <new staging url>` returns `200`, and MCP `query_logs` (API logs; check its schema for the exact parameters) on the **staging** project shows that request.
  - hifinder.app returns `200`, and production's API log shows its traffic.

### Task 5: Docs and workflow

**Files:**
- Modify: `CLAUDE.md` (new "Staging Database" section; add `db:staging` and `staging:refresh` to Key Scripts; update Deployment, "Promote" and the staging description)
- Modify: `.env.example` (add `STAGING_DATABASE_URL=` and `STAGING_SUPABASE_DB_PASSWORD=` with a comment)

- [ ] **Step 1: Write the CLAUDE.md section.** It covers:
  - the migration order: `npm run db:staging -- -f migrations/x.sql`, test on staging.hifinder.app, then `npm run db -- -f migrations/x.sql`, then merge;
  - `npm run staging:refresh` re-copies the catalog, and staging data goes stale between refreshes;
  - PRIVATE tables are never copied, and a new table must be classified in `scripts/staging/tables.cjs`;
  - free projects pause after 7 days and are restored from the dashboard;
  - Preview deploys use staging, while Development still uses production.
- [ ] **Step 2: Fix the promote line.** Promotion is a PR from `staging` to `main`, landed with `/land`. Direct pushes to `main` are rejected by the "Protect main" ruleset.
- [ ] **Step 3: Run `npm run lint && npm run test:scripts`.** Expect PASS. Commit `docs(staging): staging database workflow`, push the `claude/*` branch, and open a PR.
