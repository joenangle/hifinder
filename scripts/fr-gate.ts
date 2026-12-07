/**
 * Agreement gate for the measured tuning score (spec §4).
 *
 *   npm run fr:gate              # print the per-category gate table
 *   npm run fr:gate -- --write   # also refit on all rows → src/lib/fr-scoring.model.json
 *
 * Paste the printed table into the PR description.
 */
import './eval/load-env' // MUST be first: loads .env.local before anything reads process.env
import { createClient } from '@supabase/supabase-js'
import { writeFileSync } from 'fs'
import { join } from 'path'
import { buildModel, curveToGrid, gateDecision, runGate, type FrCategory, type FrSample } from '../src/lib/fr-scoring'
import type { StoredCurve } from '../src/lib/fr/curve'
import type { Database } from '../src/types/supabase'

const SPLITS = 200
const SEED = 20261204
const VERSION = 'fr-2' // fr-1 (270b59e) predates the bass-level fix; it never scored the DB
const MODEL_FILE = join(__dirname, '..', 'src', 'lib', 'fr-scoring.model.json')

async function main() {
  const write = process.argv.includes('--write')
  const supabase = createClient<Database>(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)

  const { data, error } = await supabase
    .from('fr_measurements')
    .select('component_id, source, curve, components(category, crin_tone, crin_rank)')
  if (error) throw error

  const seen = new Set<string>()
  const samples: FrSample[] = []
  let invalid = 0
  for (const row of data) {
    const c = row.components
    if (!c || (c.category !== 'cans' && c.category !== 'iems')) continue
    if (seen.has(row.component_id)) throw new Error(`Two measurements for ${row.component_id}: add pickMeasurement (Task 5) first`)
    seen.add(row.component_id)
    const grid = curveToGrid(row.curve as StoredCurve)
    if (!grid) {
      invalid++
      continue
    }
    samples.push({ componentId: row.component_id, category: c.category, source: row.source, grid, crinTone: c.crin_tone, crinRank: c.crin_rank })
  }

  console.log(`FR gate: ${samples.length} curves (${invalid} invalid), ${SPLITS} half-splits, seed ${SEED}\n`)
  const gate = runGate(samples, { splits: SPLITS, seed: SEED })

  const f = (x: number) => (Number.isNaN(x) ? '  n/a' : x.toFixed(2).padStart(5))
  console.log('| category | n (graded) | median ρ tone | p5–p95 | MAE | median ρ rank | offset | decision |')
  console.log('|---|---|---|---|---|---|---|---|')
  for (const cat of ['cans', 'iems'] as FrCategory[]) {
    const g = gate[cat]
    const d = gateDecision(g)
    const decision = d.blendWeight === 0 ? 'off' : `weight ${d.blendWeight}${d.substituteRank ? ', rank substituted' : ''}`
    console.log(`| ${cat} | ${g.n} | ${f(g.medianRho)} | ${f(g.p5)}–${f(g.p95)} | ${f(g.mae)} | ${f(g.medianRhoRank)} | ${g.offsetUsed ? 'yes' : 'no'} | ${decision} |`)
  }

  if (!write) {
    console.log('\nNo model written. Re-run with -- --write to refit on all rows.')
    return
  }
  const model = buildModel(samples, gate, VERSION)
  const round = (_k: string, v: unknown) => (typeof v === 'number' ? Math.round(v * 1e6) / 1e6 : v)
  writeFileSync(MODEL_FILE, JSON.stringify(model, round, 2) + '\n')
  console.log(`\nModel ${VERSION} → ${MODEL_FILE}`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
