# Nightly candidate review

Prompt body for the scheduled task (`7 3 * * *`). Run unattended. Never push, never edit code. Use US spelling in the summary.

Work in `/Users/joe/hifinder` (the main checkout, which has `.env.local`). `scripts/candidate-review/verifier-prompt.md` holds the verifier instructions.

## Real run

1. `cd /Users/joe/hifinder`. Run `git status --porcelain`. If it prints anything, stop and report that the tree is dirty. Do not stash, reset, or clean.
2. Set up the run directory:
   `RUN=scripts/candidate-review/runs/$(date -u +%Y-%m-%dT%H-%M-%SZ)` then `mkdir -p $RUN`. Use this same `$RUN` for every command below (the shell does not persist, so repeat the value).
3. `npm run review:candidates -- rules`
4. `npm run review:candidates -- next --limit 50 > $RUN/batch.json` (always redirect to the file; do not read the whole batch into your context). If it is an empty array, skip to step 7.
5. For each element of `batch.json`, strictly one at a time (no parallel subagents):
   a. Spawn one subagent with `model: sonnet`. Its prompt is the full text of `verifier-prompt.md`, then that element's JSON object (`candidate`, `sameBrandCatalog`, `categories`).
   b. Take the subagent's final reply exactly as returned and write `{"candidate_id": "<candidate.id>", "raw": "<reply>"}` to `$RUN/<candidate.id>.verdict.json` (build it with a script or `JSON.stringify` so quoting is correct; do not edit the reply).
   c. Immediately run `npm run review:candidates -- apply $RUN/<id>.verdict.json --run-dir $RUN`. It prints one line: `<status> <brand> <model> [failed codes]`, or `skip <id> not pending`.
   d. Exit 0 (including `skip ... not pending`): continue. Any non-zero exit: stop the whole run now, do not process more candidates, and report the exact line it printed. Exit 1 is an error. Exit 2 (`ORPHAN ...` or `RACE ...`) means a component may exist without its candidate updated; Joe must look at it.
6. Keep each line `apply` printed.
7. If any line began with `approved`, run `npm run review:candidates -- invalidate` once. Otherwise skip it.
8. Print a five-line summary: counts by status (approved, merged, rejected, needs_research, skipped); any ORPHAN/RACE or error line; candidates processed vs. batch size; whether invalidate ran; the run dir.

## Dry run

Same as the real run with these changes. Nothing is written to the database.

- Step 3: `npm run review:candidates -- rules --dry-run --run-dir $RUN`
- Step 5c: add `--dry-run`: `npm run review:candidates -- apply $RUN/<id>.verdict.json --dry-run --run-dir $RUN` (it writes `$RUN/<id>.json` evidence and prints a line ending in `[dry run -> ...]`).
- Skip step 7 (no `invalidate`).
- After the loop: `npm run review:candidates -- report $RUN` (writes `$RUN/report.md`), then print the summary and the report path.
