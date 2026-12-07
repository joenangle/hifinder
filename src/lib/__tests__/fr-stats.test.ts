import { describe, it, expect } from 'vitest'
import { spearman, fitLinear, mulberry32, median, percentile } from '../fr/stats'

describe('spearman', () => {
  it('is 1 for a monotone increasing pair', () => {
    expect(spearman([1, 2, 3, 4], [10, 20, 30, 40])).toBe(1)
  })
  it('is -1 for a reversed pair', () => {
    expect(spearman([1, 2, 3, 4], [40, 30, 20, 10])).toBe(-1)
  })
  it('handles ties with average ranks', () => {
    expect(Number.isFinite(spearman([1, 1, 2], [1, 2, 3]))).toBe(true)
  })
  it('is NaN below 3 points', () => {
    expect(spearman([1, 2], [1, 2])).toBeNaN()
  })
})

describe('fitLinear', () => {
  it('recovers y = 2 + 3·x1 − x2 exactly', () => {
    const X = Array.from({ length: 10 }, (_, i) => [i, (i * i) % 7])
    const y = X.map(([a, b]) => 2 + 3 * a - b)
    const beta = fitLinear(X, y)
    expect(beta).toHaveLength(3)
    ;[2, 3, -1].forEach((v, i) => expect(beta[i]).toBeCloseTo(v, 6))
  })
})

describe('mulberry32', () => {
  it('is deterministic for a seed', () => {
    const a = mulberry32(42)
    const b = mulberry32(42)
    const first = [a(), a(), a()]
    expect([b(), b(), b()]).toEqual(first)
    first.forEach((v) => expect(v >= 0 && v < 1).toBe(true))
  })
})

describe('median and percentile', () => {
  it('median of [3,1,2] is 2', () => {
    expect(median([3, 1, 2])).toBe(2)
  })
  it('5th percentile of 1..100 is about 5', () => {
    expect(percentile(Array.from({ length: 100 }, (_, i) => i + 1), 5)).toBeCloseTo(5, 0)
  })
})
