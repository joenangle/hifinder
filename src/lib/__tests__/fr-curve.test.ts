import { describe, it, expect } from 'vitest'
import {
  parseSampleFile,
  isValidCurve,
  averageChannels,
  FR_GRID,
  resampleToGrid,
  normalizeMidband,
  type Curve,
} from '../fr/curve'

/** n log-spaced points from 20 Hz to 20 kHz, dB from fn(hz). */
function logCurve(n: number, fn: (hz: number) => number): Curve {
  return Array.from({ length: n }, (_, i) => {
    const hz = 20 * Math.pow(1000, i / (n - 1))
    return [hz, fn(hz)] as [number, number]
  })
}

describe('parseSampleFile', () => {
  it('maps a two-channel file to L and R in file order', () => {
    const json = {
      db_id: 'x',
      name: 'N',
      channels: { a: { full: [[20, 70], [1000, 80]] }, b: { full: [[20, 72], [1000, 82]] } },
    }
    expect(parseSampleFile(json)).toEqual({
      dbId: 'x',
      name: 'N',
      curve: { L: [[20, 70], [1000, 80]], R: [[20, 72], [1000, 82]] },
    })
  })

  it('averages a six-channel file as L1-L3 then R1-R3', () => {
    // Crinacle's headphone database stores 3 units per side: L1, L2, L3, R1, R2, R3.
    const ch = (db: number) => ({ full: [[20, db], [1000, db + 10]] })
    const json = { db_id: 'y', name: 'H', channels: { 0: ch(60), 1: ch(62), 2: ch(64), 3: ch(70), 4: ch(72), 5: ch(74) } }
    expect(parseSampleFile(json)?.curve).toEqual({
      L: [[20, 62], [1000, 72]],
      R: [[20, 72], [1000, 82]],
    })
  })

  it('returns a null dbId when the file has none', () => {
    const json = { name: 'N', channels: { a: { full: [[20, 70]] }, b: { full: [[20, 72]] } } }
    expect(parseSampleFile(json)?.dbId).toBeNull()
  })

  it('returns null for {}', () => {
    expect(parseSampleFile({})).toBeNull()
  })
})

describe('isValidCurve', () => {
  it('is false for 10 points', () => {
    expect(isValidCurve(logCurve(10, () => 80))).toBe(false)
  })
  it('is false with a NaN entry', () => {
    const c = logCurve(100, () => 80)
    c[40] = [c[40][0], NaN]
    expect(isValidCurve(c)).toBe(false)
  })
  it('is false for decreasing Hz', () => {
    expect(isValidCurve(logCurve(100, () => 80).reverse())).toBe(false)
  })
  it('is false when 10 kHz is not covered', () => {
    expect(isValidCurve(logCurve(100, () => 80).filter(([hz]) => hz < 9000))).toBe(false)
  })
  it('is true for 100 log-spaced points from 20 Hz to 20 kHz', () => {
    expect(isValidCurve(logCurve(100, () => 80))).toBe(true)
  })
})

describe('averageChannels', () => {
  it('averages L = 70 flat and R = 72 flat to 71 flat', () => {
    const avg = averageChannels({ L: logCurve(100, () => 70), R: logCurve(100, () => 72) })
    expect(avg).not.toBeNull()
    for (const [, db] of avg!) expect(db).toBeCloseTo(71, 9)
  })
  it('uses R when only R is valid', () => {
    const R = logCurve(100, () => 72)
    expect(averageChannels({ L: logCurve(5, () => 70), R })).toEqual(R)
  })
  it('is null when neither channel is valid', () => {
    expect(averageChannels({ L: [], R: undefined })).toBeNull()
  })
})

describe('FR_GRID', () => {
  it('has 100 points from 20 to 20000', () => {
    expect(FR_GRID.length).toBe(100)
    expect(FR_GRID[0]).toBe(20)
    expect(FR_GRID[99]).toBe(20000)
  })
})

describe('resampleToGrid', () => {
  it('reproduces a curve that is linear in log-Hz', () => {
    const tilt = (hz: number) => 80 + 3 * Math.log2(hz / 1000)
    const grid = resampleToGrid(logCurve(480, tilt))
    FR_GRID.forEach((hz, i) => expect(grid[i]).toBeCloseTo(tilt(hz), 6))
  })
})

describe('normalizeMidband', () => {
  it('turns a flat 80 dB curve into all zeros', () => {
    expect(normalizeMidband(FR_GRID.map(() => 80)).every((v) => Math.abs(v) < 1e-12)).toBe(true)
  })
  it('centers a +1 dB/octave tilt on 0 over 500-1000 Hz', () => {
    const out = normalizeMidband(FR_GRID.map((hz) => Math.log2(hz)))
    const band = out.filter((_, i) => FR_GRID[i] >= 500 && FR_GRID[i] <= 1000)
    expect(band.length).toBeGreaterThan(0)
    expect(Math.abs(band.reduce((s, v) => s + v, 0) / band.length)).toBeLessThan(1e-9)
  })
})
