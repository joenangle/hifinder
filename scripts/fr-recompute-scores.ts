/**
 * Recomputes components.fr_tone_score from fr_measurements with the committed
 * model (src/lib/fr-scoring.model.json). Run after the model or the curves change.
 *
 *   npm run fr:recompute                # dry run: counts + top/bottom 5
 *   npm run fr:recompute -- --execute   # write scores
 */
import './eval/load-env' // MUST be first: loads .env.local before anything reads process.env
import { createClient } from '@supabase/supabase-js'
import { pickMeasurement, scoreCurve, type FrCategory, type FrModel } from '../src/lib/fr-scoring'
import type { StoredCurve } from '../src/lib/fr/curve'
import type { Database, Json } from '../src/types/supabase'
import modelJson from '../src/lib/fr-scoring.model.json'

const model = modelJson as unknown as FrModel

interface Scored {
  id: string
  label: string
  category: FrCategory
  crinTone: string | null
  score: number | null
  source: string
}

async function main() {
  const execute = process.argv.includes('--execute')
  const supabase = createClient<Database>(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)

  const { data, error } = await supabase
    .from('fr_measurements')
    .select('component_id, source, curve, trust, fetched_at, components(brand, name, category, crin_tone)')
  if (error) throw error

  const byComponent = new Map<string, typeof data>()
  for (const row of data) byComponent.set(row.component_id, [...(byComponent.get(row.component_id) ?? []), row])

  const scored: Scored[] = []
  for (const [id, rows] of byComponent) {
    const m = pickMeasurement(rows)!
    const c = m.components
    if (!c || (c.category !== 'cans' && c.category !== 'iems')) continue
    const raw = scoreCurve(m.curve as StoredCurve, c.category, m.source, model)
    scored.push({
      id,
      label: `${c.brand} ${c.name}`,
      category: c.category,
      crinTone: c.crin_tone,
      score: raw === null ? null : Math.round(raw * 100) / 100,
      source: m.source,
    })
  }

  // Scores left on components that no longer have a measurement are stale.
  const { data: stale, error: staleErr } = await supabase.from('components').select('id').not('fr_tone_score', 'is', null)
  if (staleErr) throw staleErr
  const staleIds = stale.map((s) => s.id).filter((id) => !byComponent.has(id))

  console.log(`FR recompute with model ${model.version}\n`)
  for (const cat of ['cans', 'iems'] as FrCategory[]) {
    const rows = scored.filter((s) => s.category === cat)
    console.log(`${cat}: ${rows.filter((s) => s.score !== null).length} scored, ${rows.filter((s) => s.score === null).length} null`)
  }
  console.log(`stale scores to clear: ${staleIds.length}`)

  // Per category: each has its own fitted model, so scores only compare within one.
  const line = (s: Scored) => `  ${s.score!.toFixed(2).padStart(5)}  ${s.label}${s.crinTone ? `  (Crinacle tone ${s.crinTone})` : ''}`
  for (const cat of ['cans', 'iems'] as FrCategory[]) {
    const ranked = scored.filter((s) => s.category === cat && s.score !== null).sort((a, b) => b.score! - a.score!)
    if (ranked.length === 0) continue
    const mid = ranked[Math.floor(ranked.length / 2)].score!
    console.log(`\n${cat}: range ${ranked[ranked.length - 1].score!.toFixed(2)}–${ranked[0].score!.toFixed(2)}, median ${mid.toFixed(2)}`)
    console.log('Top 5:')
    ranked.slice(0, 5).forEach((s) => console.log(line(s)))
    console.log('Bottom 5:')
    ranked.slice(-5).forEach((s) => console.log(line(s)))
  }

  if (!execute) {
    console.log('\nDry run. Re-run with -- --execute to write.')
    return
  }

  const computedAt = new Date().toISOString()
  for (const s of scored) {
    const meta: Json = s.score === null ? null : { source: s.source, modelVersion: model.version, computedAt }
    const { error: upErr } = await supabase.from('components').update({ fr_tone_score: s.score, fr_score_meta: meta }).eq('id', s.id)
    if (upErr) throw upErr
  }
  if (staleIds.length) {
    const { error: clrErr } = await supabase.from('components').update({ fr_tone_score: null, fr_score_meta: null }).in('id', staleIds)
    if (clrErr) throw clrErr
  }
  console.log(`\nWrote ${scored.length} scores, cleared ${staleIds.length} stale.`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
