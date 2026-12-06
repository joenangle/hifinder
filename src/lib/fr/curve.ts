/**
 * Frequency-response curve parsing and resampling (FR tone blend, spec
 * docs/superpowers/specs/2026-12-04-fr-tone-blend-design.md §2-3).
 * Pure functions; no I/O.
 */

export type Point = [hz: number, db: number]
export type Curve = Point[]

/** What `fr_measurements.curve` stores. Either channel may be absent. */
export interface StoredCurve {
  L?: Curve
  R?: Curve
}

/** One measurement database on one rig. The URL is the import's `source_url`. */
export const FR_SOURCES = {
  'hangout-iem-5128': 'https://graph.hangout.audio/iem/5128/',
  'hangout-cans': 'https://graph.hangout.audio/headphones/',
} as const
export type FrSource = keyof typeof FR_SOURCES

/** 100 log-spaced frequencies from 20 Hz to 20 kHz inclusive. */
export const FR_GRID: number[] = Array.from({ length: 100 }, (_, i) => 20 * Math.pow(1000, i / 99))

const MIN_POINTS = 50
const MIDBAND: [number, number] = [500, 1000]

function isPoint(p: unknown): p is Point {
  return Array.isArray(p) && p.length >= 2 && typeof p[0] === 'number' && typeof p[1] === 'number'
}

/** Per-point mean of curves that share one Hz grid; undefined if they don't. */
function meanOfChannels(curves: Curve[]): Curve | undefined {
  if (curves.length === 0) return undefined
  const [first] = curves
  const sameGrid = curves.every((c) => c.length === first.length && c.every((p, i) => p[0] === first[i][0]))
  if (!sameGrid) return undefined
  return first.map(([hz], i) => [hz, curves.reduce((s, c) => s + c[i][1], 0) / curves.length])
}

/**
 * Reads one `data/crinacle-fr-samples/*.json` file. Channels are in file order:
 * 2 channels are L, R (IEM database); 2N channels are L1..LN, R1..RN (the
 * headphone database has N = 3 units), and each side is averaged.
 */
export function parseSampleFile(json: unknown): { dbId: string | null; name: string; curve: StoredCurve } | null {
  if (!json || typeof json !== 'object') return null
  const j = json as Record<string, unknown>
  if (typeof j.name !== 'string' || !j.channels || typeof j.channels !== 'object') return null

  const channels = Object.values(j.channels as Record<string, unknown>).map((ch) => {
    const full = (ch as { full?: unknown } | null)?.full
    return Array.isArray(full) && full.every(isPoint) ? (full.map((p) => [p[0], p[1]]) as Curve) : null
  })
  if (channels.length === 0 || channels.length % 2 !== 0 || channels.some((c) => c === null)) return null

  const half = channels.length / 2
  const L = meanOfChannels(channels.slice(0, half) as Curve[])
  const R = meanOfChannels(channels.slice(half) as Curve[])
  const curve: StoredCurve = {}
  if (L) curve.L = L
  if (R) curve.R = R

  return { dbId: typeof j.db_id === 'string' ? j.db_id : null, name: j.name, curve }
}

/** ≥ 50 finite points, Hz strictly increasing, spanning at least 20 Hz to 10 kHz. */
export function isValidCurve(c: Curve | undefined | null): c is Curve {
  if (!Array.isArray(c) || c.length < MIN_POINTS) return false
  for (let i = 0; i < c.length; i++) {
    const [hz, db] = c[i]
    if (!Number.isFinite(hz) || !Number.isFinite(db)) return false
    if (i > 0 && hz <= c[i - 1][0]) return false
  }
  return c[0][0] <= 20 && c[c.length - 1][0] >= 10000
}

/** Linear interpolation in log-Hz; holds the end values outside the curve's range. */
function interpLogHz(c: Curve, hz: number): number {
  if (hz <= c[0][0]) return c[0][1]
  if (hz >= c[c.length - 1][0]) return c[c.length - 1][1]
  let lo = 0
  let hi = c.length - 1
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1
    if (c[mid][0] <= hz) lo = mid
    else hi = mid
  }
  const [x0, y0] = c[lo]
  const [x1, y1] = c[hi]
  const t = (Math.log(hz) - Math.log(x0)) / (Math.log(x1) - Math.log(x0))
  return y0 + t * (y1 - y0)
}

/** L/R average (R interpolated onto L's frequencies); the valid one alone; or null. */
export function averageChannels(c: StoredCurve): Curve | null {
  const L = isValidCurve(c.L) ? c.L : null
  const R = isValidCurve(c.R) ? c.R : null
  if (L && R) return L.map(([hz, db]) => [hz, (db + interpLogHz(R, hz)) / 2])
  return L ?? R ?? null
}

export function resampleToGrid(c: Curve): number[] {
  return FR_GRID.map((hz) => interpLogHz(c, hz))
}

/** Subtracts the mean level over the 500 Hz–1 kHz grid points. */
export function normalizeMidband(dbOnGrid: number[]): number[] {
  const band = dbOnGrid.filter((_, i) => FR_GRID[i] >= MIDBAND[0] && FR_GRID[i] <= MIDBAND[1])
  const mean = band.reduce((s, v) => s + v, 0) / band.length
  return dbOnGrid.map((v) => v - mean)
}
