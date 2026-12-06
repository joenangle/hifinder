/**
 * Imports Crinacle graph-tool FR samples (data/crinacle-fr-samples/*.json) into
 * fr_measurements. Spec: docs/superpowers/specs/2026-12-04-fr-tone-blend-design.md §2.
 *
 *   npm run import:fr                 # dry run: report only
 *   npm run import:fr -- --execute    # upsert rows
 *
 * Only exact name matches are imported (src/lib/fr/names.ts). The rest are
 * listed with a reason and written to data/fr-matcher/import-review.json for
 * human review: an earlier fuzzy match linked some files to the wrong product.
 */
import './eval/load-env' // MUST be first: loads .env.local before anything reads process.env
import { createClient } from '@supabase/supabase-js'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { averageChannels, FR_SOURCES, parseSampleFile, type FrSource, type StoredCurve } from '../src/lib/fr/curve'
import { isExactNameMatch } from '../src/lib/fr/names'
import type { Database, Json } from '../src/types/supabase'

const SAMPLES_DIR = join(__dirname, '..', 'data', 'crinacle-fr-samples')
const MATCH_REPORT = join(__dirname, '..', 'data', 'crinacle-match-report.json')
const REVIEW_FILE = join(__dirname, '..', 'data', 'fr-matcher', 'import-review.json')

/** Channel count identifies the database: IEM 5128 stores L/R, headphones store 3 units per side. */
const SOURCE_BY_CHANNELS: Record<number, FrSource> = { 2: 'hangout-iem-5128', 6: 'hangout-cans' }
const SOURCE_BY_CATEGORY: Record<string, FrSource> = { iems: 'hangout-iem-5128', cans: 'hangout-cans' }
const RIG: Record<FrSource, string | null> = { 'hangout-iem-5128': 'B&K 5128', 'hangout-cans': null }

interface Review {
  file: string
  name: string
  reason: string
  component?: string
}

/** Exact db_name/catalog lookup for files saved without a db_id (the old import's fallback). */
function loadDbIdFallback(): Map<string, string> {
  const report = JSON.parse(readFileSync(MATCH_REPORT, 'utf8')) as Record<
    string,
    { matches?: { catalog: string; db_name: string; db_id: string }[] }
  >
  const map = new Map<string, string>()
  for (const m of [...(report.iem?.matches ?? []), ...(report.headphones?.matches ?? [])]) {
    map.set(m.db_name, m.db_id)
    map.set(m.catalog, m.db_id)
  }
  return map
}

async function main() {
  const execute = process.argv.includes('--execute')
  const supabase = createClient<Database>(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
  const fallback = loadDbIdFallback()

  const files = readdirSync(SAMPLES_DIR).filter((f) => f.endsWith('.json')).sort()
  const parsed = files.map((file) => {
    const raw = JSON.parse(readFileSync(join(SAMPLES_DIR, file), 'utf8')) as { channels?: object; db_match?: string }
    return { file, raw, sample: parseSampleFile(raw) }
  })

  const ids = new Set<string>()
  for (const p of parsed) {
    const id = p.sample?.dbId ?? (p.raw.db_match ? fallback.get(p.raw.db_match) : undefined)
    if (id) ids.add(id)
  }
  const { data: comps, error } = await supabase.from('components').select('id, brand, name, category').in('id', [...ids])
  if (error) throw error
  const byId = new Map(comps.map((c) => [c.id, c]))

  const review: Review[] = []
  const accepted = new Map<string, { file: string; name: string; componentId: string; label: string; source: FrSource; curve: StoredCurve; points: number }[]>()

  for (const { file, raw, sample } of parsed) {
    if (!sample) {
      review.push({ file, name: '?', reason: 'unparseable file' })
      continue
    }
    const viaFallback = !sample.dbId
    const id = sample.dbId ?? (raw.db_match ? fallback.get(raw.db_match) : undefined)
    if (!id) {
      review.push({ file, name: sample.name, reason: 'no db_id and no exact match-report entry' })
      continue
    }
    const comp = byId.get(id)
    if (!comp) {
      review.push({ file, name: sample.name, reason: `db_id ${id} not in components` })
      continue
    }
    const label = `${comp.brand} ${comp.name}`
    const source = SOURCE_BY_CATEGORY[comp.category ?? '']
    const fileSource = SOURCE_BY_CHANNELS[Object.keys(raw.channels ?? {}).length]
    if (!source || source !== fileSource) {
      review.push({ file, name: sample.name, component: label, reason: `category mismatch (${comp.category} vs ${fileSource ?? 'unknown'} file)` })
      continue
    }
    if (!isExactNameMatch({ name: sample.name, file }, comp)) {
      review.push({ file, name: sample.name, component: label, reason: `name is not an exact match${viaFallback ? ' (via match-report fallback)' : ''}` })
      continue
    }
    const avg = averageChannels(sample.curve)
    if (!avg) {
      review.push({ file, name: sample.name, component: label, reason: 'no valid channel' })
      continue
    }
    const list = accepted.get(id) ?? []
    list.push({ file, name: sample.name, componentId: id, label, source, curve: sample.curve, points: avg.length })
    accepted.set(id, list)
  }

  // Two exact files for one component: ambiguous, so neither is imported.
  const rows: Database['public']['Tables']['fr_measurements']['Insert'][] = []
  const counts: Record<string, number> = {}
  for (const list of accepted.values()) {
    if (list.length > 1) {
      for (const a of list) review.push({ file: a.file, name: a.name, component: a.label, reason: `ambiguous: ${list.length} exact files for one component` })
      continue
    }
    const [a] = list
    counts[a.source] = (counts[a.source] ?? 0) + 1
    rows.push({
      component_id: a.componentId,
      source: a.source,
      source_url: FR_SOURCES[a.source],
      rig: RIG[a.source],
      curve: { L: a.curve.L, R: a.curve.R } satisfies { [key: string]: Json | undefined },
      point_count: a.points,
      trust: 'imported',
      fetched_at: null,
    })
  }

  review.sort((x, y) => x.reason.localeCompare(y.reason) || x.file.localeCompare(y.file))
  console.log(`FR import: ${files.length} files\n`)
  console.log(`Matched (exact): ${rows.length}  ${JSON.stringify(counts)}`)
  console.log(`For review:      ${review.length}\n`)
  for (const r of review) console.log(`  - ${r.file} | "${r.name}"${r.component ? ` -> ${r.component}` : ''} | ${r.reason}`)

  mkdirSync(join(REVIEW_FILE, '..'), { recursive: true })
  writeFileSync(REVIEW_FILE, JSON.stringify(review, null, 2) + '\n')
  console.log(`\nReview list written to ${REVIEW_FILE}`)

  if (!execute) {
    console.log('\nDry run. Re-run with -- --execute to write.')
    return
  }

  const { data: existing, error: exErr } = await supabase.from('fr_measurements').select('component_id, source')
  if (exErr) throw exErr
  const had = new Set(existing.map((e) => `${e.component_id}|${e.source}`))
  const updated = rows.filter((r) => had.has(`${r.component_id}|${r.source}`)).length

  const { error: upErr } = await supabase.from('fr_measurements').upsert(rows, { onConflict: 'component_id,source' })
  if (upErr) throw upErr
  console.log(`\nWrote ${rows.length}: ${rows.length - updated} inserted, ${updated} updated.`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
