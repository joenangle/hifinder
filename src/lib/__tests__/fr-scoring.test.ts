import { describe, it, expect } from 'vitest'
import { extractFeatures, predictTone, scoreCurve, type FrModel } from '../fr-scoring'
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
