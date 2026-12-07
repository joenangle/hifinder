/**
 * Measured tuning score: an FR curve → a 0-10 tone score on Crinacle's scale.
 * Spec: docs/superpowers/specs/2026-12-04-fr-tone-blend-design.md §3-4.
 *
 * Error is measured against a per-source median reference (rig-independent, no
 * published target), plus an optional learned "preferred shape" offset. Features
 * follow the structure of Harman's in-ear model (spread, tilt and size of the
 * error); the coefficients are fitted on Crinacle tone grades, never copied.
 */
import { gradeToNumeric } from './crinacle-scoring'
import { averageChannels, FR_GRID, normalizeMidband, resampleToGrid, type StoredCurve } from './fr/curve'
import { fitLinear, median, mulberry32, percentile, spearman } from './fr/stats'

export type FrCategory = 'cans' | 'iems'

export interface FrFeatures {
  /** Standard deviation of the error, dB. */
  sd: number
  /** Least-squares slope of the error vs log10(Hz) over 200 Hz–10 kHz, dB per decade. */
  slope: number
  /** Mean absolute error, dB. */
  mae: number
}

export interface GateStats {
  n: number
  medianRho: number
  p5: number
  p95: number
  mae: number
  medianRhoRank: number
  offsetUsed: boolean
}

export interface FrCategoryModel {
  coefficients: [number, number, number, number]
  references: Record<string, number[]>
  offset: number[] | null
  blendWeight: number
  substituteRank: boolean
  gate: GateStats
}

export interface FrModel {
  version: string
  fittedAt: string
  categories: Partial<Record<FrCategory, FrCategoryModel>>
}

/** Feature band, per spec §3.3: 20 Hz–10 kHz. */
const FEATURE_BAND: [number, number] = [20, 10000]
const BAND_IDX = FR_GRID.map((hz, i) => (hz >= FEATURE_BAND[0] && hz <= FEATURE_BAND[1] ? i : -1)).filter((i) => i >= 0)
const LOG_HZ = BAND_IDX.map((i) => Math.log10(FR_GRID[i]))

/**
 * Bass-level band. The error's mean over it is removed before features: Crinacle
 * tone grades don't track bass *level* (cans: ρ −0.04 for excess, −0.11 for
 * deficit, n = 91), but closed-backs carry a ~3 dB shelf over the open-heavy
 * reference, which used to sink them. Shape within the band still counts.
 */
const BASS_LEVEL_BAND: [number, number] = [20, 200]
const BASS_IDX = BAND_IDX.map((i, k) => (FR_GRID[i] >= BASS_LEVEL_BAND[0] && FR_GRID[i] < BASS_LEVEL_BAND[1] ? k : -1)).filter((k) => k >= 0)
/** Tilt is measured above the bass band, so bass level can't bend it. */
const SLOPE_IDX = BAND_IDX.map((i, k) => (FR_GRID[i] >= BASS_LEVEL_BAND[1] ? k : -1)).filter((k) => k >= 0)

/** Average channels, validate, resample to FR_GRID, normalize at 500 Hz–1 kHz. Null if invalid. */
export function curveToGrid(c: StoredCurve): number[] | null {
  const avg = averageChannels(c)
  return avg ? normalizeMidband(resampleToGrid(avg)) : null
}

export function extractFeatures(grid: number[], reference: number[], offset: number[] | null): FrFeatures {
  const err = BAND_IDX.map((i) => grid[i] - (reference[i] + (offset ? offset[i] : 0)))
  const bassLevel = BASS_IDX.reduce((s, k) => s + err[k], 0) / BASS_IDX.length
  for (const k of BASS_IDX) err[k] -= bassLevel
  const n = err.length
  const mean = err.reduce((s, v) => s + v, 0) / n
  const sd = Math.sqrt(err.reduce((s, v) => s + (v - mean) ** 2, 0) / n)
  const mx = SLOPE_IDX.reduce((s, k) => s + LOG_HZ[k], 0) / SLOPE_IDX.length
  const my = SLOPE_IDX.reduce((s, k) => s + err[k], 0) / SLOPE_IDX.length
  let sxy = 0
  let sxx = 0
  for (const k of SLOPE_IDX) {
    sxy += (LOG_HZ[k] - mx) * (err[k] - my)
    sxx += (LOG_HZ[k] - mx) ** 2
  }
  const mae = err.reduce((s, v) => s + Math.abs(v), 0) / n
  return { sd, slope: sxy / sxx, mae }
}

export function predictTone(f: FrFeatures, coefficients: [number, number, number, number]): number {
  const [b0, b1, b2, b3] = coefficients
  return Math.min(10, Math.max(0, b0 + b1 * f.sd + b2 * f.slope + b3 * f.mae))
}

/** Null if the curve is invalid, or the model has no category or no reference for the source. */
export function scoreCurve(c: StoredCurve, category: FrCategory, source: string, model: FrModel): number | null {
  const cat = model.categories[category]
  const reference = cat?.references[source]
  if (!cat || !reference) return null
  const grid = curveToGrid(c)
  if (!grid) return null
  return predictTone(extractFeatures(grid, reference, cat.offset), cat.coefficients)
}

// ─── Fit + agreement gate (spec §3.4–§4) ────────────────────────────────────

export interface FrSample {
  componentId: string
  category: FrCategory
  source: string
  grid: number[]
  crinTone: string | null
  crinRank: string | null
}

/** Tone grades at or above this (A = 8.0) define the "preferred shape" offset. */
const OFFSET_MIN_TONE = 8.0
const OFFSET_MIN_SAMPLES = 5
/** Fewer graded rows than this per category: no gate (each half must outnumber the 4 parameters). */
const MIN_GATE_ROWS = 12

export const GATE_THRESHOLDS = { full: 0.5, reduced: 0.3, rank: 0.5 } as const

/** Per-source, per-grid-point median curve. */
export function buildReferences(samples: FrSample[]): Record<string, number[]> {
  const bySource = new Map<string, number[][]>()
  for (const s of samples) bySource.set(s.source, [...(bySource.get(s.source) ?? []), s.grid])
  const refs: Record<string, number[]> = {}
  for (const [source, grids] of bySource) refs[source] = FR_GRID.map((_, i) => median(grids.map((g) => g[i])))
  return refs
}

/** Mean deviation from the source reference of tone-A-or-better samples; null if fewer than 5. */
export function buildOffset(samples: FrSample[], refs: Record<string, number[]>): number[] | null {
  const good = samples.filter((s) => s.crinTone && gradeToNumeric(s.crinTone) >= OFFSET_MIN_TONE && refs[s.source])
  if (good.length < OFFSET_MIN_SAMPLES) return null
  return FR_GRID.map((_, i) => good.reduce((sum, s) => sum + (s.grid[i] - refs[s.source][i]), 0) / good.length)
}

interface Fit {
  references: Record<string, number[]>
  offset: number[] | null
  coefficients: [number, number, number, number]
}

/**
 * References come from every curve given (labels are not used, so unlabeled
 * curves can join without leaking); offset and coefficients from labeled ones.
 */
function fit(labeled: FrSample[], unlabeled: FrSample[], useOffset: boolean): Fit {
  const references = buildReferences([...labeled, ...unlabeled])
  const offset = useOffset ? buildOffset(labeled, references) : null
  const X = labeled.map((s) => {
    const f = extractFeatures(s.grid, references[s.source], offset)
    return [f.sd, f.slope, f.mae]
  })
  const [b0, b1, b2, b3] = fitLinear(X, labeled.map((s) => gradeToNumeric(s.crinTone)))
  return { references, offset, coefficients: [b0, b1, b2, b3] }
}

function predict(s: FrSample, m: Fit): number {
  return predictTone(extractFeatures(s.grid, m.references[s.source], m.offset), m.coefficients)
}

/** A NaN ρ (constant predictions) carries no agreement: count it as 0. */
const rhoOrZero = (r: number) => (Number.isNaN(r) ? 0 : r)

function gateVariant(labeled: FrSample[], unlabeled: FrSample[], opts: { splits: number; seed: number }, useOffset: boolean): GateStats {
  const rng = mulberry32(opts.seed)
  const rhos: number[] = []
  const rankRhos: number[] = []
  const maes: number[] = []
  for (let s = 0; s < opts.splits; s++) {
    const shuffled = [...labeled]
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1))
      ;[shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]]
    }
    const half = Math.floor(shuffled.length / 2)
    const train = shuffled.slice(0, half)
    const test = shuffled.slice(half)
    const m = fit(train, unlabeled, useOffset)
    const pred = test.map((x) => predict(x, m))
    const tone = test.map((x) => gradeToNumeric(x.crinTone))
    rhos.push(rhoOrZero(spearman(pred, tone)))
    maes.push(pred.reduce((sum, p, i) => sum + Math.abs(p - tone[i]), 0) / pred.length)
    const ranked = test.map((x, i) => [pred[i], x.crinRank] as const).filter(([, r]) => r)
    rankRhos.push(rhoOrZero(spearman(ranked.map(([p]) => p), ranked.map(([, r]) => gradeToNumeric(r)))))
  }
  return {
    n: labeled.length,
    medianRho: median(rhos),
    p5: percentile(rhos, 5),
    p95: percentile(rhos, 95),
    mae: median(maes),
    medianRhoRank: median(rankRhos),
    offsetUsed: useOffset,
  }
}

/**
 * Repeated fixed-seed half-splits per category (spec §4): fit on half A, Spearman
 * ρ of predictions vs tone (and rank) grades on half B. Runs with and without
 * the offset on the same splits and keeps the variant with the higher median ρ.
 */
export function runGate(samples: FrSample[], opts: { splits: number; seed: number }): Record<FrCategory, GateStats> {
  const out = {} as Record<FrCategory, GateStats>
  for (const category of ['cans', 'iems'] as const) {
    const rows = samples.filter((s) => s.category === category)
    const labeled = rows.filter((s) => s.crinTone)
    const unlabeled = rows.filter((s) => !s.crinTone)
    if (labeled.length < MIN_GATE_ROWS) {
      out[category] = { n: labeled.length, medianRho: NaN, p5: NaN, p95: NaN, mae: NaN, medianRhoRank: NaN, offsetUsed: false }
      continue
    }
    const plain = gateVariant(labeled, unlabeled, opts, false)
    const withOffset = gateVariant(labeled, unlabeled, opts, true)
    out[category] = withOffset.medianRho > plain.medianRho ? withOffset : plain
  }
  return out
}

export function gateDecision(s: GateStats): { blendWeight: 0 | 0.25 | 0.5; substituteRank: boolean } {
  const blendWeight = s.medianRho >= GATE_THRESHOLDS.full ? 0.5 : s.medianRho >= GATE_THRESHOLDS.reduced ? 0.25 : 0
  return { blendWeight, substituteRank: s.medianRhoRank >= GATE_THRESHOLDS.rank }
}

/** Refits each gated category on all its rows, with the gate's offset choice. */
export function buildModel(samples: FrSample[], gate: Record<FrCategory, GateStats>, version: string): FrModel {
  const categories: FrModel['categories'] = {}
  for (const category of ['cans', 'iems'] as const) {
    const g = gate[category]
    if (!g || Number.isNaN(g.medianRho)) continue
    const rows = samples.filter((s) => s.category === category)
    const m = fit(rows.filter((s) => s.crinTone), rows.filter((s) => !s.crinTone), g.offsetUsed)
    categories[category] = { ...m, ...gateDecision(g), gate: g }
  }
  return { version, fittedAt: new Date().toISOString(), categories }
}

// ─── Choosing among several measurements of one product ────────────────────

/** Deterministic pick: trust 'imported' first, then the newest fetched_at (nulls last), then the first row. */
export function pickMeasurement<T extends { trust: string; fetched_at: string | null }>(rows: T[]): T | null {
  if (rows.length === 0) return null
  const time = (r: T) => (r.fetched_at ? Date.parse(r.fetched_at) : -Infinity)
  return rows.reduce((best, r) => {
    const bi = best.trust === 'imported'
    const ri = r.trust === 'imported'
    if (ri !== bi) return ri ? r : best
    return time(r) > time(best) ? r : best
  })
}
