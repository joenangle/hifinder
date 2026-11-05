/**
 * Candidate-review CLI. The AI proposes verdicts; this code decides and writes.
 *
 *   rules   [--dry-run] [--limit N] [--run-dir DIR]
 *   next    --limit N
 *   apply   <verdict.json> [--dry-run] [--run-dir DIR]
 *   report  <run-dir>
 *   invalidate
 *   digest  [--days 7] [--send]
 *
 * Exit codes: 0 ok, 1 error (including `locked`: a real rules/apply is already running), 2 RACE (a candidate changed under us; stop the run).
 * `apply` on unparseable AI output, or an approve whose trusted identity page failed
 * transiently (429, 5xx, timeout), retries: it prints `invalid <id> <error>` or
 * `retry <id> <reason>`, exits 0, and the row stays pending with only `review_evidence`
 * updated (stage 'retry'; `next` skips it for RETRY_COOLDOWN_DAYS). After MAX_RETRIES
 * the candidate parks as needs_research through the normal path.
 */
import './db' // loads env first (db.ts imports ../eval/load-env before anything else)
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs'
import { join, basename } from 'path'
import type { Json } from '@/types/supabase'
import { CATEGORY } from '@/lib/component-categories'
import { normalizeName } from '@/lib/candidate-review/normalize'
import { checkCandidateRules, findExactDuplicate, type CatalogEntry } from '@/lib/candidate-review/rules'
import { createPageFetcher, type PageResult } from '@/lib/candidate-review/fetch-page'
import { modelAppearsOnPage } from '@/lib/candidate-review/value-check'
import { invalidVerdictLine, parseAiVerdict, type AiVerdict } from '@/lib/candidate-review/verdict'
import {
  buildTrustedBrandSlugs,
  decideOutcome,
  guardRedirect,
  isTrustedIdentityHost,
  outcomeForInvalidAi,
} from '@/lib/candidate-review/gate'
import {
  buildComponentInsert,
  insertComponentFromCandidate,
  type CandidateRow,
} from '@/lib/candidate-review/insert-component'
import { buildApprovalOverrides } from '@/lib/candidate-review/approval'
import { buildDigest } from '@/lib/candidate-review/digest'
import { isCoolingDown, isTransientFetchFailure, planRetry } from '@/lib/candidate-review/retry'
import { withRunLock } from '@/lib/candidate-review/run-lock'
import { Resend } from 'resend'
import { getCandidate, getClient, listPending, loadCatalog, writeRetry, writeVerdict } from './db'

const BOT = 'candidate-review-bot'
const VERSION = 'v1'
const RUNS_DIR = join(__dirname, 'runs')
const RULES_FILE = 'rules.json'
const LOCK_FILE = join(RUNS_DIR, '.lock')

/** Failure after a component was inserted: the next run's rules stage will merge the leftover candidate. */
class OrphanError extends Error {
  constructor(
    readonly candidateId: string,
    readonly componentId: string,
    readonly race: boolean,
    readonly cause2?: unknown,
  ) {
    super(race ? `RACE ${candidateId} component ${componentId}` : `ORPHAN component ${componentId} candidate ${candidateId}`)
  }
}

/** One timestamp per process: names the default run dir and is the run_id. */
const STAMP = new Date().toISOString().replace(/:/g, '-')

// ---------------------------------------------------------------------------
// args
// ---------------------------------------------------------------------------

type Args = { positional: string[]; dryRun: boolean; limit?: number; runDir?: string; days: number; send: boolean }

function parseArgs(argv: string[]): Args {
  const out: Args = { positional: [], dryRun: false, days: 7, send: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dry-run') out.dryRun = true
    else if (a === '--send') out.send = true
    else if (a === '--days') {
      const n = Number(argv[++i])
      if (!Number.isInteger(n) || n < 1) throw new Error('--days needs a positive integer')
      out.days = n
    }
    else if (a === '--limit') {
      const n = Number(argv[++i])
      if (!Number.isInteger(n) || n < 1) throw new Error('--limit needs a positive integer')
      out.limit = n
    } else if (a === '--run-dir') {
      const d = argv[++i]
      if (!d) throw new Error('--run-dir needs a directory')
      out.runDir = d
    } else if (a.startsWith('--')) throw new Error(`unknown flag ${a}`)
    else out.positional.push(a)
  }
  return out
}

function resolveRunDir(args: Args): string {
  const dir = args.runDir ?? join(RUNS_DIR, STAMP)
  mkdirSync(dir, { recursive: true })
  return dir
}

// ---------------------------------------------------------------------------
// shared helpers
// ---------------------------------------------------------------------------

const wwwStripped = (url: string): string | null => {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '')
  } catch {
    return null
  }
}

/** Catalog rows of the candidate's brand or the AI-corrected brand (spelling-insensitive). */
function sameBrand(catalog: CatalogEntry[], ...brands: string[]): CatalogEntry[] {
  const keys = new Set(brands.map(normalizeName).filter(Boolean))
  return catalog.filter((c) => keys.has(normalizeName(c.brand)))
}

function manufacturerHostsOf(rows: CatalogEntry[]): string[] {
  const hosts = rows.map((r) => (r.manufacturer_url ? wwwStripped(r.manufacturer_url) : null))
  return [...new Set(hosts.filter((h): h is string => h !== null))]
}

const noteLine = (status: string, detail: string) => `${BOT} ${VERSION}: ${status}${detail}`

// ---------------------------------------------------------------------------
// rules
// ---------------------------------------------------------------------------

type RulesEntry = {
  id: string
  brand: string
  model: string
  reasons: string[]
  status: 'merged' | 'rejected' | 'survivor'
  duplicateOf: string | null
}

async function cmdRules(args: Args): Promise<void> {
  const [catalog, pending] = await Promise.all([loadCatalog(), listPending(args.limit)])
  const entries: RulesEntry[] = []
  let skipped = 0

  for (const c of pending) {
    const { reasons, duplicateOf } = checkCandidateRules(c, catalog)
    // Ruling R11: a duplicate merges; any other reason rejects; none leaves the row alone.
    const status: RulesEntry['status'] = reasons.includes('duplicate') && duplicateOf
      ? 'merged'
      : reasons.length > 0
        ? 'rejected'
        : 'survivor'
    entries.push({
      id: c.id,
      brand: c.brand,
      model: c.model,
      reasons,
      status,
      duplicateOf: status === 'merged' ? duplicateOf!.id : null,
    })
    if (status === 'survivor' || args.dryRun) continue

    const evidence: Json = { pipeline_version: VERSION, stage: 'rules', reasons }
    const ok = await writeVerdict(c.id, {
      status,
      merged_with_component_id: status === 'merged' ? duplicateOf!.id : null,
      review_evidence: evidence,
      review_notes: noteLine(`rules ${status}`, ` (${reasons.join(', ')})`),
      reviewed_at: new Date().toISOString(),
      reviewed_by: BOT,
    })
    if (!ok) {
      skipped++
      console.log(`skip ${c.id} not pending`)
    }
  }

  const count = (s: RulesEntry['status']) => entries.filter((e) => e.status === s).length
  console.log(`rules: ${count('rejected')} rejected, ${count('merged')} merged, ${count('survivor')} survivors`)
  if (skipped) console.log(`rules: ${skipped} skipped (no longer pending)`)

  if (args.dryRun) {
    const dir = resolveRunDir(args)
    writeFileSync(join(dir, RULES_FILE), JSON.stringify(entries, null, 2))
    console.log(`dry run: wrote ${join(dir, RULES_FILE)}`)
  }
}

// ---------------------------------------------------------------------------
// next
// ---------------------------------------------------------------------------

async function cmdNext(args: Args): Promise<void> {
  if (!args.limit) throw new Error('next needs --limit N')
  // Rule-flagged rows never reach the AI (so a dry run, which writes nothing, stays clean).
  // Oldest first; fill up to --limit with survivors.
  const now = new Date()
  const [catalog, allPending] = await Promise.all([loadCatalog(), listPending()])
  const pending = allPending
    .filter((c) => checkCandidateRules(c, catalog).reasons.length === 0)
    .filter((c) => !isCoolingDown(c.review_evidence, now))
    .slice(0, args.limit)
  const categories = Object.values(CATEGORY)
  const batch = pending.map((candidate) => ({
    candidate,
    sameBrandCatalog: sameBrand(catalog, candidate.brand),
    categories,
  }))
  console.log(JSON.stringify(batch, null, 2))
}

// ---------------------------------------------------------------------------
// apply
// ---------------------------------------------------------------------------

type VerdictFile = { candidate_id: string; raw: string }

function readVerdictFile(path: string): VerdictFile {
  const data: unknown = JSON.parse(readFileSync(path, 'utf8'))
  const d = data as Record<string, unknown> | null
  if (!d || typeof d.candidate_id !== 'string' || typeof d.raw !== 'string') {
    throw new Error(`${path} must be {"candidate_id": string, "raw": string}`)
  }
  return { candidate_id: d.candidate_id, raw: d.raw }
}

/** Dry-run evidence for unparseable AI output, so the report still lists the candidate. */
function writeInvalidEvidence(dir: string, candidate: CandidateRow, raw: string, error: string, runId: string): void {
  const outcome = outcomeForInvalidAi()
  const evidence = {
    pipeline_version: VERSION,
    stage: 'ai',
    run_id: runId,
    ai: { raw, error },
    identity: { url: null, ok: null, status: null, model_found: false },
    specs: outcome.specs,
    gate: { status: outcome.status, failed: outcome.failed },
  }
  writeFileSync(
    join(dir, `${candidate.id}.json`),
    JSON.stringify(
      { candidate_id: candidate.id, brand: candidate.brand, model: candidate.model, status: outcome.status, evidence, component: null },
      null,
      2,
    ),
  )
}

async function cmdApply(args: Args): Promise<void> {
  const file = args.positional[0]
  if (!file) throw new Error('apply needs <verdict-file>')
  const { candidate_id, raw } = readVerdictFile(file)

  const candidate = await getCandidate(candidate_id)
  if (!candidate) throw new Error(`candidate ${candidate_id} not found`)
  if (candidate.status !== 'pending') {
    console.log(`skip ${candidate_id} not pending`)
    return
  }

  const runDir = args.dryRun ? resolveRunDir(args) : null
  const runId = args.runDir ? basename(args.runDir) : STAMP

  const now = new Date()
  const parsed = parseAiVerdict(raw)
  if (!parsed.ok) {
    const dir = resolveRunDir(args)
    writeFileSync(
      join(dir, `${candidate_id}.invalid.json`),
      JSON.stringify({ candidate_id, raw, error: parsed.error }, null, 2),
    )
    const plan = planRetry(candidate.review_evidence, `ai_output_invalid: ${parsed.error}`, now)
    if (plan.action === 'retry') {
      // Usually transient: the row stays pending (only review_evidence changes) and is retried later.
      if (runDir) console.log(`${invalidVerdictLine(candidate_id, parsed.error)}  [dry run]`)
      else if (!(await writeRetry(candidate_id, plan.evidence as unknown as Json))) {
        console.log(`skip ${candidate_id} not pending`)
      } else console.log(invalidVerdictLine(candidate_id, parsed.error))
      return
    }
    // Out of retries: park through the normal needs_research path.
    const outcome = outcomeForInvalidAi()
    if (runDir) {
      writeInvalidEvidence(runDir, candidate, raw, parsed.error, runId)
      console.log(`${outcome.status} ${candidate.brand} ${candidate.model} ${outcome.failed.join(',')}  [dry run]`)
      return
    }
    const ok = await writeVerdict(candidate_id, {
      status: outcome.status,
      merged_with_component_id: null,
      review_evidence: {
        pipeline_version: VERSION,
        stage: 'ai',
        run_id: runId,
        ai: { raw, error: parsed.error },
        identity: { url: null, ok: null, status: null, model_found: false },
        specs: [],
        gate: { status: outcome.status, failed: outcome.failed },
      } as unknown as Json,
      review_notes: noteLine(outcome.status, ` (${outcome.failed.join(', ')})`),
      reviewed_at: now.toISOString(),
      reviewed_by: BOT,
    })
    console.log(ok ? `${outcome.status} ${candidate.brand} ${candidate.model} ${outcome.failed.join(',')}` : `skip ${candidate_id} not pending`)
    return
  }
  const ai = parsed.verdict

  const catalog = await loadCatalog()
  const brandRows = sameBrand(catalog, candidate.brand, ai.brand)
  const manufacturerHosts = manufacturerHostsOf(brandRows)
  const trustedBrandSlugs = buildTrustedBrandSlugs(candidate.brand, catalog)

  // One fetcher: serial, cached, retries 429 once. Only an approval needs pages.
  const fetchPage = createPageFetcher()
  const specPages: Record<string, PageResult> = {}
  let identityPage: PageResult | null = null
  if (ai.verdict === 'approve') {
    // Only trusted hosts are fetched; the gate fails untrusted URLs without a page.
    const trusted = (url: string) =>
      isTrustedIdentityHost(url, ai.brand, manufacturerHosts, trustedBrandSlugs) !== null
    // A redirect to an untrusted host is a failed fetch.
    const fetchTrusted = async (url: string) => guardRedirect(await fetchPage(url), trusted)
    if (ai.identity_url && trusted(ai.identity_url)) identityPage = await fetchTrusted(ai.identity_url)
    for (const url of new Set(ai.specs.map((s) => s.url))) {
      if (trusted(url)) specPages[url] = await fetchTrusted(url)
    }
  }
  // A trusted identity page that failed transiently is not evidence about the product:
  // retry later instead of parking a real product (the gate is skipped).
  if (ai.verdict === 'approve' && isTransientFetchFailure(identityPage)) {
    const why = `identity_fetch: ${identityPage!.status ?? identityPage!.error ?? 'no response'}`
    const plan = planRetry(candidate.review_evidence, why, now)
    if (plan.action === 'retry') {
      const retryLine = `retry ${candidate_id} ${why}`
      if (runDir) {
        writeFileSync(
          join(runDir, `${candidate_id}.retry.json`),
          JSON.stringify({ candidate_id, brand: candidate.brand, model: candidate.model, evidence: plan.evidence }, null, 2),
        )
        console.log(`${retryLine}  [dry run -> ${join(runDir, `${candidate_id}.retry.json`)}]`)
      } else if (await writeRetry(candidate_id, plan.evidence as unknown as Json)) console.log(retryLine)
      else console.log(`skip ${candidate_id} not pending`)
      return
    }
    // park: fall through, the gate records identity_fetch_failed.
  }
  let outcome = decideOutcome({
    ai,
    identityPage,
    specPages,
    sameBrandCatalog: brandRows,
    manufacturerHosts,
    trustedBrandSlugs,
  })

  // A crash between insert and update must not double-insert: re-check against fresh data.
  if (outcome.status === 'approved') {
    const fresh = sameBrand(await loadCatalog(), candidate.brand, ai.brand)
    const freshDuplicate = findExactDuplicate(ai.brand, ai.model, fresh)
    if (freshDuplicate) {
      outcome = { ...outcome, status: 'merged', failed: ['duplicate_at_insert'], mergeComponentId: freshDuplicate.id }
    }
  }

  const catalogBrands = brandRows.map((r) => r.brand)
  const hostKind = ai.identity_url
    ? isTrustedIdentityHost(ai.identity_url, ai.brand, manufacturerHosts, trustedBrandSlugs)
    : null

  const evidence = {
    pipeline_version: VERSION,
    stage: 'ai',
    run_id: runId,
    ai,
    identity: {
      url: ai.identity_url,
      ok: identityPage ? identityPage.ok : null,
      status: identityPage ? identityPage.status : null,
      model_found: !!(identityPage?.ok && modelAppearsOnPage(ai.model, identityPage.text)),
    },
    specs: outcome.specs,
    gate: { status: outcome.status, failed: outcome.failed },
  }

  const wouldBeComponent =
    outcome.status === 'approved'
      ? buildComponentInsert(candidate, buildApprovalOverrides(candidate, ai, outcome.specs, hostKind, catalogBrands))
      : null

  const failedText = outcome.failed.length ? ` ${outcome.failed.join(',')}` : ''
  const line = `${outcome.status} ${ai.brand} ${ai.model}${failedText}`

  if (runDir) {
    writeFileSync(
      join(runDir, `${candidate_id}.json`),
      JSON.stringify(
        { candidate_id, brand: candidate.brand, model: candidate.model, status: outcome.status, evidence, component: wouldBeComponent },
        null,
        2,
      ),
    )
    console.log(`${line}  [dry run -> ${join(runDir, `${candidate_id}.json`)}]`)
    return
  }

  let detail = outcome.failed.length ? ` (${outcome.failed.join(', ')})` : ''
  const status = outcome.status
  let insertedId: string | null = null
  if (status === 'approved') {
    const row = await insertComponentFromCandidate(
      getClient(),
      candidate,
      buildApprovalOverrides(candidate, ai, outcome.specs, hostKind, catalogBrands),
    )
    insertedId = row.id
    detail = ` → component ${row.id}`
  } else if (status === 'merged') {
    detail = ` → component ${outcome.mergeComponentId}`
  }

  let ok: boolean
  try {
    ok = await writeVerdict(candidate_id, {
      status,
      merged_with_component_id: status === 'merged' ? outcome.mergeComponentId : null,
      review_evidence: evidence as unknown as Json,
      review_notes: noteLine(status, detail),
      reviewed_at: new Date().toISOString(),
      reviewed_by: BOT,
    })
  } catch (e) {
    if (insertedId) throw new OrphanError(candidate_id, insertedId, false, e)
    throw e
  }
  if (!ok) {
    if (insertedId) throw new OrphanError(candidate_id, insertedId, true)
    console.log(`skip ${candidate_id} not pending`)
    return
  }
  console.log(line)
}

// ---------------------------------------------------------------------------
// report
// ---------------------------------------------------------------------------

type RunFile = {
  candidate_id: string
  brand: string
  model: string
  status: string
  evidence: {
    ai: Partial<AiVerdict> & { raw?: string; error?: string }
    identity: { url: string | null; ok: boolean | null; model_found: boolean }
    specs: { field: string; value: unknown; verified: boolean }[]
    gate: { status: string; failed: string[] }
  }
  component: Record<string, unknown> | null
}

/** Run dirs also hold the batch and each candidate's input, verdict and invalid files. */
const isEvidenceFile = (f: string) =>
  f.endsWith('.json') && f !== RULES_FILE && f !== 'batch.json' && !/\.(input|verdict|invalid|retry)\.json$/.test(f)

const cell = (s: unknown) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ')

function cmdReport(args: Args): void {
  const dir = args.positional[0]
  if (!dir || !existsSync(dir)) throw new Error('report needs an existing <run-dir>')
  const files = readdirSync(dir).filter(isEvidenceFile).sort()
  const runs: RunFile[] = []
  for (const f of files) {
    try {
      const data = JSON.parse(readFileSync(join(dir, f), 'utf8'))
      if (data?.evidence?.gate && data.evidence.stage === 'ai') runs.push(data)
      else console.error(`warning: skipping ${f} (not an evidence file)`)
    } catch (e) {
      console.error(`warning: skipping ${f} (${e instanceof Error ? e.message : String(e)})`)
    }
  }
  const rulesPath = join(dir, RULES_FILE)
  const rules: RulesEntry[] = existsSync(rulesPath) ? JSON.parse(readFileSync(rulesPath, 'utf8')) : []

  const tally = (items: string[]) => {
    const m = new Map<string, number>()
    for (const s of items) m.set(s, (m.get(s) ?? 0) + 1)
    return [...m].sort().map(([k, v]) => `- ${k}: ${v}`).join('\n') || '- none'
  }

  const out: string[] = [`# Candidate review dry run: ${basename(dir)}`, '']

  if (rules.length) {
    out.push('## Rules stage', '', tally(rules.map((r) => r.status)), '')
    const hit = rules.filter((r) => r.status !== 'survivor')
    if (hit.length) {
      out.push('| Would-be status | Brand | Model | Reasons |', '|---|---|---|---|')
      for (const r of hit) out.push(`| ${r.status} | ${cell(r.brand)} | ${cell(r.model)} | ${cell(r.reasons.join(', '))} |`)
      out.push('')
    }
  }

  out.push('## AI stage', '', `Candidates: ${runs.length}`, '', tally(runs.map((r) => r.status)), '')
  if (runs.length) {
    out.push(
      '| Status | Brand | Model | AI verdict | Failed codes | Specs (verified / nulled) | Identity URL |',
      '|---|---|---|---|---|---|---|',
    )
    for (const r of runs) {
      const ev = r.evidence
      const verified = ev.specs.filter((s) => s.verified).map((s) => s.field)
      const nulled = ev.specs.filter((s) => !s.verified).map((s) => s.field)
      out.push(
        `| ${r.status} | ${cell(r.brand)} | ${cell(r.model)} | ${cell(ev.ai.verdict ?? 'invalid')} | ${cell(ev.gate.failed.join(', '))} | ${cell(verified.join(', ') || '-')} / ${cell(nulled.join(', ') || '-')} | ${cell(ev.identity.url ?? '-')} |`,
      )
    }
    out.push('')
  }

  const approvals = runs.filter((r) => r.status === 'approved')
  out.push('## Approvals', '')
  if (!approvals.length) out.push('None.', '')
  for (const r of approvals) {
    out.push(
      `### ${r.brand} ${r.model}`,
      '',
      `Identity: ${r.evidence.identity.url ?? '-'}`,
      '',
      '```json',
      JSON.stringify(r.component, null, 2),
      '```',
      '',
    )
  }

  writeFileSync(join(dir, 'report.md'), out.join('\n'))
  console.log(`wrote ${join(dir, 'report.md')}`)
}

// ---------------------------------------------------------------------------
// invalidate
// ---------------------------------------------------------------------------

async function cmdInvalidate(): Promise<void> {
  const base = process.env.SITE_URL ?? 'https://hifinder.app'
  const secret = process.env.CRON_SECRET
  if (!secret) {
    console.warn('warning: CRON_SECRET not set, skipping cache invalidation')
    return
  }
  try {
    const res = await fetch(`${base}/api/cache/invalidate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ tag: 'recommendations' }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) console.warn(`warning: cache invalidation returned ${res.status}`)
    else console.log('cache invalidated')
  } catch (e) {
    console.warn(`warning: cache invalidation failed: ${e instanceof Error ? e.message : String(e)}`)
  }
}

// ---------------------------------------------------------------------------
// digest
// ---------------------------------------------------------------------------

async function cmdDigest(args: Args): Promise<void> {
  const to = process.env.REVIEW_DIGEST_TO
  if (args.send && !to) throw new Error('REVIEW_DIGEST_TO is not set')

  const since = new Date(Date.now() - args.days * 24 * 60 * 60 * 1000).toISOString()
  const db = getClient()
  const rows: CandidateRow[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db
      .from('new_component_candidates')
      .select('*')
      .eq('reviewed_by', BOT)
      .gte('reviewed_at', since)
      .order('reviewed_at')
      .order('id')
      .range(from, from + 999)
    if (error) throw error
    rows.push(...data)
    if (data.length < 1000) break
  }

  const counts: Record<string, number> = {}
  for (const r of rows) counts[r.status ?? 'unknown'] = (counts[r.status ?? 'unknown'] ?? 0) + 1
  const approved = rows.filter((r) => r.status === 'approved')
  // The AI said approve but the gate decided otherwise.
  const overridden = rows.filter((r) => {
    const ev = r.review_evidence as { ai?: { verdict?: unknown } } | null
    return r.status !== 'approved' && ev?.ai?.verdict === 'approve'
  })

  const { subject, text, html } = buildDigest({ approved, overridden, counts, days: args.days })
  if (!args.send) {
    console.log(`Subject: ${subject}\n\n${text}`)
    return
  }
  const { error } = await new Resend(process.env.RESEND_API_KEY).emails.send({
    from: 'HiFinder <hello@hifinder.app>',
    to: to!,
    subject,
    text,
    html,
  })
  if (error) throw new Error(`digest send failed: ${error.message}`)
  console.log(`digest sent to ${to}`)
}

// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2)
  const args = parseArgs(rest)
  switch (cmd) {
    // Real runs are exclusive: overlapping runs could double-insert.
    case 'rules': return args.dryRun ? cmdRules(args) : withRunLock(LOCK_FILE, () => cmdRules(args))
    case 'next': return cmdNext(args)
    case 'apply': return args.dryRun ? cmdApply(args) : withRunLock(LOCK_FILE, () => cmdApply(args))
    case 'report': return cmdReport(args)
    case 'invalidate': return cmdInvalidate()
    case 'digest': return cmdDigest(args)
    default:
      throw new Error('usage: review.ts rules|next|apply|report|invalidate|digest (see file header)')
  }
}

// Set exitCode instead of calling process.exit so piped stdout is flushed.
main().then(
  () => {
    process.exitCode = 0
  },
  (e: unknown) => {
    if (e instanceof OrphanError) {
      console.error(e.message)
      if (e.cause2) console.error(e.cause2 instanceof Error ? e.cause2.message : JSON.stringify(e.cause2))
      process.exitCode = 2
      return
    }
    console.error(e instanceof Error ? e.message : JSON.stringify(e))
    process.exitCode = 1
  },
)
