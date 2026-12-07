/**
 * Measured tuning score: an FR curve → a 0-10 tone score on Crinacle's scale.
 * Spec: docs/superpowers/specs/2026-12-04-fr-tone-blend-design.md §3-4.
 *
 * Error is measured against a per-source median reference (rig-independent, no
 * published target), plus an optional learned "preferred shape" offset. Features
 * follow the structure of Harman's in-ear model (spread, tilt and size of the
 * error); the coefficients are fitted on Crinacle tone grades, never copied.
 */
import { averageChannels, FR_GRID, normalizeMidband, resampleToGrid, type StoredCurve } from './fr/curve'

export type FrCategory = 'cans' | 'iems'

export interface FrFeatures {
  /** Standard deviation of the error, dB. */
  sd: number
  /** Least-squares slope of the error vs log10(Hz), dB per decade. */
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

/** Average channels, validate, resample to FR_GRID, normalize at 500 Hz–1 kHz. Null if invalid. */
export function curveToGrid(c: StoredCurve): number[] | null {
  const avg = averageChannels(c)
  return avg ? normalizeMidband(resampleToGrid(avg)) : null
}

export function extractFeatures(grid: number[], reference: number[], offset: number[] | null): FrFeatures {
  const err = BAND_IDX.map((i) => grid[i] - (reference[i] + (offset ? offset[i] : 0)))
  const n = err.length
  const mean = err.reduce((s, v) => s + v, 0) / n
  const sd = Math.sqrt(err.reduce((s, v) => s + (v - mean) ** 2, 0) / n)
  const mx = LOG_HZ.reduce((s, v) => s + v, 0) / n
  let sxy = 0
  let sxx = 0
  for (let k = 0; k < n; k++) {
    sxy += (LOG_HZ[k] - mx) * (err[k] - mean)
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
