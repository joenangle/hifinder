import { describe, it, expect } from 'vitest'
import {
  extractFeatures,
  predictTone,
  scoreCurve,
  buildReferences,
  buildOffset,
  runGate,
  gateDecision,
  buildModel,
  pickMeasurement,
  type FrModel,
  type FrSample,
  type GateStats,
} from '../fr-scoring'
import { FR_GRID, type Curve } from '../fr/curve'

const ref = FR_GRID.map((hz) => Math.sin(Math.log(hz)) * 3)

function logCurve(n: number, fn: (hz: number) => number): Curve {
  return Array.from({ length: n }, (_, i) => {
    const hz = 20 * Math.pow(1000, i / (n - 1))
    return [hz, fn(hz)] as [number, number]
  })
}

const model: FrModel = {
  version: 'test',
  fittedAt: '2026-12-07',
  categories: {
    iems: {
      coefficients: [9, -1, 0, 0],
      references: { 'hangout-iem-5128': FR_GRID.map(() => 0) },
      offset: null,
      blendWeight: 0,
      substituteRank: false,
      gate: { n: 0, medianRho: 0, p5: 0, p95: 0, mae: 0, medianRhoRank: 0, offsetUsed: false },
    },
  },
}

describe('extractFeatures', () => {
  it('is all zeros against itself', () => {
    const f = extractFeatures(ref, ref, null)
    expect(Math.abs(f.sd)).toBeLessThan(1e-9)
    expect(Math.abs(f.slope)).toBeLessThan(1e-9)
    expect(Math.abs(f.mae)).toBeLessThan(1e-9)
  })
  it('measures a 1 dB/octave tilt as ≈3.32 dB/decade', () => {
    const tilted = ref.map((v, i) => v + Math.log2(FR_GRID[i] / 1000))
    const f = extractFeatures(tilted, ref, null)
    expect(f.slope).toBeCloseTo(3.32, 1)
    expect(Math.abs(f.slope - 3.32)).toBeLessThan(0.05)
    expect(f.sd).toBeGreaterThan(0)
  })
  it('forgives a bass shelf: a level change below 200 Hz is not tonal error', () => {
    // Crinacle tone grades don't track bass level (cans ρ ≈ −0.04 excess / −0.11 deficit), but a
    // closed-back's +3 dB shelf used to inflate sd/mae and sink its score.
    const shelf = ref.map((v, i) => v + (FR_GRID[i] < 200 ? 6 : 0))
    const f = extractFeatures(shelf, ref, null)
    expect(Math.abs(f.sd)).toBeLessThan(1e-9)
    expect(Math.abs(f.slope)).toBeLessThan(1e-9)
    expect(Math.abs(f.mae)).toBeLessThan(1e-9)
  })
  it('still counts bass shape: a bump inside the bass band is error', () => {
    const bump = ref.map((v, i) => v + (FR_GRID[i] >= 60 && FR_GRID[i] < 120 ? 6 : 0))
    expect(extractFeatures(bump, ref, null).mae).toBeGreaterThan(0.5)
  })
  it('subtracts the offset from the error', () => {
    const offset = FR_GRID.map(() => 2)
    const f = extractFeatures(ref.map((v) => v + 2), ref, offset)
    expect(Math.abs(f.mae)).toBeLessThan(1e-9)
  })
})

describe('predictTone clamps', () => {
  const f = { sd: 0, slope: 0, mae: 0 }
  it('clamps to 10 above', () => expect(predictTone(f, [50, 0, 0, 0])).toBe(10))
  it('clamps to 0 below', () => expect(predictTone(f, [-5, 0, 0, 0])).toBe(0))
  it('is b0 + b1·sd + b2·slope + b3·mae inside the range', () => {
    expect(predictTone({ sd: 1, slope: 2, mae: 3 }, [1, 1, 1, 1])).toBe(7)
  })
})

describe('scoreCurve returns null for malformed input', () => {
  const flat = logCurve(200, () => 80)
  it('scores a valid flat curve', () => {
    expect(scoreCurve({ L: flat, R: flat }, 'iems', 'hangout-iem-5128', model)).toBeCloseTo(9, 9)
  })
  it('is null for an empty curve', () => {
    expect(scoreCurve({}, 'iems', 'hangout-iem-5128', model)).toBeNull()
  })
  it('is null with a NaN point', () => {
    const bad = flat.map((p, i) => (i === 50 ? ([p[0], NaN] as [number, number]) : p))
    expect(scoreCurve({ L: bad }, 'iems', 'hangout-iem-5128', model)).toBeNull()
  })
  it('is null without a model for the category', () => {
    expect(scoreCurve({ L: flat }, 'cans', 'hangout-cans', model)).toBeNull()
  })
  it('is null without a reference for the source', () => {
    expect(scoreCurve({ L: flat }, 'iems', 'some-other-rig', model)).toBeNull()
  })
})

// ─── Task 4: fit + agreement gate ───────────────────────────────────────────

const GRADES = ['S', 'A+', 'A', 'A-', 'B+', 'B', 'B-', 'C+', 'C', 'C-', 'D+', 'D']

/** 40 IEMs: tilt 0–2 dB/octave; the steeper the tilt, the worse the tone grade. */
function syntheticSamples(): FrSample[] {
  return Array.from({ length: 40 }, (_, i) => {
    const tilt = (i / 39) * 2
    const wiggle = 0.3 * ((i * 7) % 5) // breaks exact sd/mae collinearity, unrelated to grade
    const grid = FR_GRID.map((hz) => tilt * Math.log2(hz / 1000) + wiggle * Math.sin(Math.log(hz) * 3))
    return {
      componentId: `c${i}`,
      category: 'iems' as const,
      source: 'hangout-iem-5128',
      grid,
      crinTone: GRADES[Math.min(GRADES.length - 1, Math.floor((tilt / 2) * GRADES.length))],
      crinRank: GRADES[Math.min(GRADES.length - 1, Math.floor((tilt / 2) * GRADES.length))],
    }
  })
}

describe('gateDecision', () => {
  const s = (medianRho: number, medianRhoRank: number): GateStats => ({ n: 50, medianRho, p5: 0, p95: 0, mae: 1, medianRhoRank, offsetUsed: false })
  it('0.62 → weight 0.5', () => expect(gateDecision(s(0.62, 0.1)).blendWeight).toBe(0.5))
  it('0.41 → weight 0.25', () => expect(gateDecision(s(0.41, 0.1)).blendWeight).toBe(0.25))
  it('0.12 → weight 0 (off)', () => expect(gateDecision(s(0.12, 0.1)).blendWeight).toBe(0))
  it('NaN → off', () => expect(gateDecision(s(NaN, NaN)).blendWeight).toBe(0))
  it('substitutes rank only when rank ρ ≥ 0.5', () => {
    expect(gateDecision(s(0.62, 0.5)).substituteRank).toBe(true)
    expect(gateDecision(s(0.62, 0.49)).substituteRank).toBe(false)
  })
})

describe('buildReferences', () => {
  it('keeps sources separate', () => {
    const a = syntheticSamples().slice(0, 3)
    const b = a.map((x) => ({ ...x, source: 'hangout-cans', grid: x.grid.map((v) => v + 1) }))
    const refs = buildReferences([...a, ...b])
    expect(Object.keys(refs).sort()).toEqual(['hangout-cans', 'hangout-iem-5128'])
    expect(refs['hangout-cans'][10] - refs['hangout-iem-5128'][10]).toBeCloseTo(1, 9)
  })
})

describe('buildOffset', () => {
  it('is null with fewer than 5 tone-A-or-better samples', () => {
    const few = syntheticSamples().slice(0, 4).map((x) => ({ ...x, crinTone: 'A' }))
    expect(buildOffset(few, buildReferences(few))).toBeNull()
  })
  it('is the mean deviation of the A-or-better samples', () => {
    const xs = syntheticSamples()
    const off = buildOffset(xs, buildReferences(xs))
    expect(off).toHaveLength(FR_GRID.length)
  })
})

describe('runGate', () => {
  it('finds a strong held-out ρ when tone is a function of the curve', () => {
    const g = runGate(syntheticSamples(), { splits: 50, seed: 7 })
    expect(g.iems.n).toBe(40)
    expect(g.iems.medianRho).toBeGreaterThan(0.8)
    expect(g.iems.p5).toBeLessThanOrEqual(g.iems.medianRho)
    expect(g.iems.p95).toBeGreaterThanOrEqual(g.iems.medianRho)
  })
  it('is deterministic for a seed', () => {
    expect(runGate(syntheticSamples(), { splits: 20, seed: 3 })).toEqual(runGate(syntheticSamples(), { splits: 20, seed: 3 }))
  })
  it('skips a category with too few graded rows', () => {
    const g = runGate(syntheticSamples().slice(0, 5), { splits: 5, seed: 1 })
    expect(g.iems.n).toBe(5)
    expect(g.iems.medianRho).toBeNaN()
  })
})

describe('buildModel', () => {
  it('refits on all rows and scores curves through scoreCurve', () => {
    const xs = syntheticSamples()
    const gate = runGate(xs, { splits: 20, seed: 1 })
    const m = buildModel(xs, gate, 'fr-test')
    expect(m.version).toBe('fr-test')
    const cat = m.categories.iems!
    expect(cat.blendWeight).toBe(0.5)
    const flat = { L: FR_GRID.map((hz) => [hz, 80] as [number, number]) }
    const steep = { L: FR_GRID.map((hz) => [hz, 80 + 2 * Math.log2(hz / 1000)] as [number, number]) }
    expect(scoreCurve(flat, 'iems', 'hangout-iem-5128', m)!).toBeGreaterThan(scoreCurve(steep, 'iems', 'hangout-iem-5128', m)!)
  })
})

describe('pickMeasurement', () => {
  it('prefers imported over a newer agent row', () => {
    const rows = [
      { id: 'agent', trust: 'agent', fetched_at: '2026-11-01T00:00:00Z' },
      { id: 'imp', trust: 'imported', fetched_at: '2025-01-01T00:00:00Z' },
    ]
    expect(pickMeasurement(rows)?.id).toBe('imp')
  })
  it('then prefers the newest fetched_at', () => {
    const rows = [
      { id: 'jan', trust: 'agent', fetched_at: '2026-01-01T00:00:00Z' },
      { id: 'jun', trust: 'agent', fetched_at: '2026-06-01T00:00:00Z' },
    ]
    expect(pickMeasurement(rows)?.id).toBe('jun')
  })
  it('puts a null fetched_at last', () => {
    const rows = [
      { id: 'null', trust: 'agent', fetched_at: null },
      { id: 'jan', trust: 'agent', fetched_at: '2026-01-01T00:00:00Z' },
    ]
    expect(pickMeasurement(rows)?.id).toBe('jan')
  })
  it('is null for no rows', () => {
    expect(pickMeasurement([])).toBeNull()
  })
})
