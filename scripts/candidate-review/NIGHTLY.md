# Nightly candidate review

Prompt body for the scheduled task (`7 3 * * *`). Run unattended. Never push, never edit code. Use US spelling in the summary.

Work in `/Users/joe/hifinder` (the main checkout, which has `.env.local`). The shell does not persist between commands: prefix EVERY command with `cd /Users/joe/hifinder &&`, and after step 2 substitute the literal absolute `$RUN` path string (never a shell variable) everywhere `$RUN` appears, including Write tool paths and the subagent prompt.

## Real run

1. `cd /Users/joe/hifinder && git status --porcelain`. If it prints anything, stop and report that the tree is dirty. Do not stash, reset, or clean.
2. Compute the run dir once: `cd /Users/joe/hifinder && echo /Users/joe/hifinder/scripts/candidate-review/runs/$(date -u +%Y-%m-%dT%H-%M-%SZ)`. Call that literal absolute output `$RUN` (it starts with `/Users/joe/hifinder/`), then `cd /Users/joe/hifinder && mkdir -p $RUN`.
3. `cd /Users/joe/hifinder && npm run --silent review:candidates -- rules` (keep its `rules:` count lines). Non-zero exit: stop and report.
4. `cd /Users/joe/hifinder && npm run --silent review:candidates -- next --limit 50 > $RUN/batch.json`. Non-zero exit: stop and report. Then print count and ids:
   `cd /Users/joe/hifinder && node -e 'const b=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));if(!Array.isArray(b))throw new Error("not an array");console.log(b.length);b.forEach((x,i)=>console.log(i,x.candidate.id))' "$RUN/batch.json"`
   If it fails to parse or is not a JSON array, stop and report. An empty array is the only "nothing to do" case: skip to step 6.
5. For each index `i` of the batch, strictly one at a time (no parallel subagents):
   a. Write element i to its input file:
      `cd /Users/joe/hifinder && node -e 'const fs=require("fs");const b=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));const x=b[+process.argv[2]];fs.writeFileSync(process.argv[3],JSON.stringify(x))' "$RUN/batch.json" <i> "$RUN/<id>.input.json"`
   b. Spawn one subagent with `model: sonnet` and this short prompt: "Read /Users/joe/hifinder/scripts/candidate-review/verifier-prompt.md and follow it exactly; your input JSON is in $RUN/<id>.input.json; do not spawn subagents or modify files; your final message must be exactly the one JSON verdict."
   c. Save the subagent's final reply verbatim with the Write tool to the absolute path `$RUN/<id>.raw.txt`. Never echo or heredoc the reply. Then build the verdict file:
      `cd /Users/joe/hifinder && node -e 'const fs=require("fs");const [r,id,o]=process.argv.slice(1);fs.writeFileSync(o,JSON.stringify({candidate_id:id,raw:fs.readFileSync(r,"utf8")}))' "$RUN/<id>.raw.txt" "<id>" "$RUN/<id>.verdict.json"`
   d. Immediately: `cd /Users/joe/hifinder && npm run --silent review:candidates -- apply $RUN/<id>.verdict.json --run-dir $RUN`. It prints one line on stdout: `<status> <brand> <model> [failed codes]`, or `skip <id> not pending`.
   e. Exit 0 (including `skip ... not pending`): keep the line and continue. Any non-zero exit: stop the whole run, process no more candidates, and report the line printed on stderr. Exit 1 is an error. Exit 2 (`ORPHAN ...` or `RACE ...`) means a component may exist without its candidate updated; Joe must look at it.
6. If any line began with `approved`, run `cd /Users/joe/hifinder && npm run --silent review:candidates -- invalidate` once. Otherwise skip it.
7. Print a five-line summary: the `rules:` stage counts; counts by status (approved, merged, rejected, needs_research, skipped); any ORPHAN/RACE or error line; processed vs. batch size and whether invalidate ran; the run dir.

## Dry run

Same as the real run with these changes. Nothing is written to the database.

- Step 3: `cd /Users/joe/hifinder && npm run --silent review:candidates -- rules --dry-run --run-dir $RUN`
- Step 5d: `cd /Users/joe/hifinder && npm run --silent review:candidates -- apply $RUN/<id>.verdict.json --dry-run --run-dir $RUN` (writes `$RUN/<id>.json` evidence; prints a line ending in `[dry run -> ...]`).
- Skip step 6 (no `invalidate`).
- After the loop: `cd /Users/joe/hifinder && npm run --silent review:candidates -- report $RUN` (writes `$RUN/report.md`), then print the summary and the report path.
