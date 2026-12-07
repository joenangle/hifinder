import { describe, it, expect } from 'vitest'
import {
  gradeToNumeric,
  calculateExpertScore,
  calculateExpertConfidence,
  blendTone,
  computeHeadphoneExpertScore,
  FR_OFF,
  type ScoringComponent,
} from '../crinacle-scoring'

// ─── gradeToNumeric ─────────────────────────────────────────────────────────

describe('gradeToNumeric', () => {
  it('maps all standard grades correctly', () => {
    expect(gradeToNumeric('S+')).toBe(10.0)
    expect(gradeToNumeric('S')).toBe(9.5)
    expect(gradeToNumeric('S-')).toBe(9.0)
    expect(gradeToNumeric('A+')).toBe(8.5)
    expect(gradeToNumeric('A')).toBe(8.0)
    expect(gradeToNumeric('A-')).toBe(7.5)
    expect(gradeToNumeric('B+')).toBe(7.0)
    expect(gradeToNumeric('B')).toBe(6.5)
    expect(gradeToNumeric('B-')).toBe(6.0)
    expect(gradeToNumeric('C+')).toBe(5.5)
    expect(gradeToNumeric('C')).toBe(5.0)
    expect(gradeToNumeric('C-')).toBe(4.5)
    expect(gradeToNumeric('D+')).toBe(4.0)
    expect(gradeToNumeric('D')).toBe(3.5)
    expect(gradeToNumeric('D-')).toBe(3.0)
    expect(gradeToNumeric('F')).toBe(0)
  })

  it('defaults to 5.0 (C) for null/undefined', () => {
    expect(gradeToNumeric(null)).toBe(5.0)
    expect(gradeToNumeric(undefined)).toBe(5.0)
  })

  it('defaults to 5.0 for unrecognized grades', () => {
    expect(gradeToNumeric('X')).toBe(5.0)
    expect(gradeToNumeric('E')).toBe(5.0)
    expect(gradeToNumeric('SS')).toBe(5.0)
  })

  it('handles whitespace in grades', () => {
    expect(gradeToNumeric(' A+ ')).toBe(8.5)
    expect(gradeToNumeric('  S  ')).toBe(9.5)
  })

  it('handles lowercase grades', () => {
    expect(gradeToNumeric('a+')).toBe(8.5)
    expect(gradeToNumeric('s-')).toBe(9.0)
    expect(gradeToNumeric('b')).toBe(6.5)
    expect(gradeToNumeric('f')).toBe(0)
  })

  it('defaults to 5.0 for empty string', () => {
    expect(gradeToNumeric('')).toBe(5.0)
  })
})

// ─── calculateExpertScore ───────────────────────────────────────────────────

describe('calculateExpertScore', () => {
  it('calculates Susvara example: S/S/S value 1 → 8.37', () => {
    const susvara: ScoringComponent = {
      crin_rank: 'S',
      crin_tone: 'S',
      crin_tech: 'S',
      crin_value: 1,
    }
    // rank: 9.5*0.3 = 2.85, tone: 9.5*0.3 = 2.85, tech: 9.5*0.2 = 1.9
    // value: (1/3)*10 = 3.33, 3.33*0.2 = 0.667
    // total: 2.85 + 2.85 + 1.9 + 0.667 = 8.267
    const score = calculateExpertScore(susvara)
    // The docstring says 8.37 but let's verify the actual math
    expect(score).toBeCloseTo(8.267, 2)
  })

  it('calculates Timeless example: A/A/A value 3 → ~8.40', () => {
    const timeless: ScoringComponent = {
      crin_rank: 'A',
      crin_tone: 'A',
      crin_tech: 'A',
      crin_value: 3,
    }
    // rank: 8.0*0.3 = 2.4, tone: 8.0*0.3 = 2.4, tech: 8.0*0.2 = 1.6
    // value: (3/3)*10 = 10, 10*0.2 = 2.0
    // total: 2.4 + 2.4 + 1.6 + 2.0 = 8.4
    expect(calculateExpertScore(timeless)).toBeCloseTo(8.4, 2)
  })

  it('calculates HD600 example: A-/S-/B+ value 2', () => {
    const hd600: ScoringComponent = {
      crin_rank: 'A-',
      crin_tone: 'S-',
      crin_tech: 'B+',
      crin_value: 2,
    }
    // rank: 7.5*0.3 = 2.25, tone: 9.0*0.3 = 2.7, tech: 7.0*0.2 = 1.4
    // value: (2/3)*10 = 6.667, 6.667*0.2 = 1.333
    // total: 2.25 + 2.7 + 1.4 + 1.333 = 7.683
    expect(calculateExpertScore(hd600)).toBeCloseTo(7.683, 2)
  })

  it('calculates Moondrop Chu example: B/A+/C+ value 3', () => {
    const chu: ScoringComponent = {
      crin_rank: 'B',
      crin_tone: 'A+',
      crin_tech: 'C+',
      crin_value: 3,
    }
    // rank: 6.5*0.3 = 1.95, tone: 8.5*0.3 = 2.55, tech: 5.5*0.2 = 1.1
    // value: (3/3)*10 = 10, 10*0.2 = 2.0
    // total: 1.95 + 2.55 + 1.1 + 2.0 = 7.6
    expect(calculateExpertScore(chu)).toBeCloseTo(7.6, 2)
  })

  it('uses a neutral C-equivalent default for every missing field', () => {
    const empty: ScoringComponent = {}
    // rank: 5.0*0.3 = 1.5, tone: 5.0*0.3 = 1.5, tech: 5.0*0.2 = 1.0
    // value: missing → 1.5 of 3 → 5.0, *0.2 = 1.0
    // total: 5.0
    expect(calculateExpertScore(empty)).toBe(5.0)
  })

  it('treats a missing crin_value as neutral, not as the worst rating', () => {
    // Absent data must not be scored as "value 0". Uncertainty is discounted
    // once, by calculateExpertConfidence — baking it into the raw score too
    // double-penalised the ~20% of the catalogue with no Crinacle grades.
    const missing: ScoringComponent = { crin_rank: 'A', crin_tone: 'A', crin_tech: 'A' }
    const worst: ScoringComponent = { crin_rank: 'A', crin_tone: 'A', crin_tech: 'A', crin_value: 0 }
    expect(calculateExpertScore(missing)).toBeGreaterThan(calculateExpertScore(worst))
  })

  it('handles partial data gracefully', () => {
    const partial: ScoringComponent = {
      crin_rank: 'A+',
      crin_tone: null,
      crin_tech: undefined,
      crin_value: null,
    }
    // rank: 8.5*0.3 = 2.55, tone: 5.0*0.3 (default) = 1.5, tech: 5.0*0.2 = 1.0
    // value: missing → neutral 5.0, *0.2 = 1.0
    // total: 6.05
    expect(calculateExpertScore(partial)).toBeCloseTo(6.05, 2)
  })

  it('perfect score: S+/S+/S+ value 3 = 10.0', () => {
    const perfect: ScoringComponent = {
      crin_rank: 'S+',
      crin_tone: 'S+',
      crin_tech: 'S+',
      crin_value: 3,
    }
    // rank: 10*0.3 = 3, tone: 10*0.3 = 3, tech: 10*0.2 = 2
    // value: (3/3)*10 = 10, 10*0.2 = 2
    // total: 10.0
    expect(calculateExpertScore(perfect)).toBe(10.0)
  })

  it('lowest score: F/F/F value 0 = 0', () => {
    const worst: ScoringComponent = {
      crin_rank: 'F',
      crin_tone: 'F',
      crin_tech: 'F',
      crin_value: 0,
    }
    expect(calculateExpertScore(worst)).toBe(0)
  })

  it('score is always between 0 and 10', () => {
    const grades = ['S+', 'S', 'A+', 'A', 'B+', 'B', 'C', 'D', 'F']
    const values = [0, 1, 2, 3]

    for (const rank of grades) {
      for (const tone of grades) {
        for (const value of values) {
          const score = calculateExpertScore({
            crin_rank: rank,
            crin_tone: tone,
            crin_tech: 'B',
            crin_value: value,
          })
          expect(score).toBeGreaterThanOrEqual(0)
          expect(score).toBeLessThanOrEqual(10)
        }
      }
    }
  })
})

// ─── calculateExpertConfidence ──────────────────────────────────────────────

describe('calculateExpertConfidence', () => {
  it('returns 0 for no data', () => {
    expect(calculateExpertConfidence({})).toBe(0)
  })

  it('returns 0.5 for 1 field', () => {
    expect(calculateExpertConfidence({ crin_rank: 'A' })).toBe(0.5)
  })

  it('returns 0.75 for 2 fields', () => {
    expect(calculateExpertConfidence({ crin_rank: 'A', crin_tone: 'B' })).toBe(0.75)
  })

  it('returns 0.9 for 3 fields', () => {
    expect(calculateExpertConfidence({ crin_rank: 'A', crin_tone: 'B', crin_tech: 'C' })).toBe(0.9)
  })

  it('returns 1.0 for all 4 fields', () => {
    expect(
      calculateExpertConfidence({
        crin_rank: 'A',
        crin_tone: 'B',
        crin_tech: 'C',
        crin_value: 2,
      })
    ).toBe(1.0)
  })

  it('counts value=0 as present', () => {
    expect(
      calculateExpertConfidence({
        crin_rank: 'A',
        crin_tone: 'B',
        crin_tech: 'C',
        crin_value: 0,
      })
    ).toBe(1.0)
  })

  it('does not count null value as present', () => {
    expect(
      calculateExpertConfidence({
        crin_rank: 'A',
        crin_tone: 'B',
        crin_tech: 'C',
        crin_value: null,
      })
    ).toBe(0.9)
  })
})

// ─── FR tone blend (v3.6) ───────────────────────────────────────────────────

describe('computeHeadphoneExpertScore', () => {
  const m = { noExpertData: 0.85, frOnly: 0.9 }
  /** Today's route math for headphones, before v3.6. */
  const legacy = (c: ScoringComponent) => {
    const conf = calculateExpertConfidence(c)
    return conf > 0 ? calculateExpertScore(c) * conf : calculateExpertScore(c) * 0.85
  }

  describe('legacy parity (FR_OFF ranks exactly as v3.5)', () => {
    const cases: [string, ScoringComponent][] = [
      ['Susvara S/S/S/1', { crin_rank: 'S', crin_tone: 'S', crin_tech: 'S', crin_value: 1 }],
      ['two fields', { crin_rank: 'B', crin_tone: 'A' }],
      ['no data', {}],
      ['no data but an FR score', { fr_tone_score: 8 }],
      ['full grades plus an FR score', { crin_rank: 'A', crin_tone: 'A', crin_tech: 'B', crin_value: 2, fr_tone_score: 3 }],
    ]
    it.each(cases)('%s', (_label, c) => {
      const r = computeHeadphoneExpertScore(c, FR_OFF, m)
      expect(r.expertScore).toBe(legacy(c))
      expect(r.frOnly).toBe(false)
    })
    it('no data scores 5 × 0.85 = 4.25', () => {
      expect(computeHeadphoneExpertScore({}, FR_OFF, m).expertScore).toBeCloseTo(4.25, 10)
    })
    it('ignores fr on electronics: a SINAD-only row matches the legacy expression', () => {
      const c: ScoringComponent = { asr_sinad: 110, fr_tone_score: 9 }
      expect(computeHeadphoneExpertScore(c, FR_OFF, m).expertScore).toBe(legacy(c))
    })
  })

  describe('FR-only products', () => {
    it('substituting rank: FR 8 → 6.8 × 0.9 = 6.12', () => {
      const r = computeHeadphoneExpertScore({ fr_tone_score: 8 }, { blendWeight: 0.5, substituteRank: true }, m)
      expect(r.expertScore).toBeCloseTo(6.12, 10)
      expect(r.frOnly).toBe(true)
      expect(r.hasThinExpertData).toBe(true)
    })
    it('neutral rank: FR 8 → 5.9 × 0.9 = 5.31', () => {
      const r = computeHeadphoneExpertScore({ fr_tone_score: 8 }, { blendWeight: 0.5, substituteRank: false }, m)
      expect(r.expertScore).toBeCloseTo(5.31, 10)
      expect(r.frOnly).toBe(true)
    })
    it('any FR ≥ 5 ranks above no data', () => {
      const r = computeHeadphoneExpertScore({ fr_tone_score: 5 }, { blendWeight: 0.25, substituteRank: false }, m)
      expect(r.expertScore).toBeGreaterThan(4.25)
    })
  })

  it('both present: tone slot takes the blend, confidence unchanged', () => {
    const c: ScoringComponent = { crin_rank: 'A', crin_tone: 'A', crin_tech: 'A', crin_value: 2, fr_tone_score: 6 }
    const r = computeHeadphoneExpertScore(c, { blendWeight: 0.5, substituteRank: true }, m)
    expect(r.expertScore).toBeCloseTo(calculateExpertScore(c, { tone: 7.0 }) * 1.0, 10)
    expect(r.frOnly).toBe(false)
  })
})

describe('calculateExpertScore overrides', () => {
  it('replaces the tone and rank slots', () => {
    const c: ScoringComponent = { crin_rank: 'C', crin_tone: 'C', crin_tech: 'C', crin_value: 1.5 }
    expect(calculateExpertScore(c, { tone: 8, rank: 8 })).toBeCloseTo(8 * 0.3 + 8 * 0.3 + 5 * 0.2 + 5 * 0.2, 10)
  })
})

describe('blendTone', () => {
  it('both present at weight 0.5 → midpoint', () => expect(blendTone('A', 6, 0.5)).toBeCloseTo(7.0, 10))
  it('no FR → Crinacle only', () => expect(blendTone('A', null, 0.5)).toBe(8.0))
  it('no Crinacle → FR only', () => expect(blendTone(null, 6, 0.5)).toBe(6.0))
  it('neither → neutral C (5.0)', () => expect(blendTone(null, null, 0.5)).toBe(5.0))
  it('weight 0 → Crinacle only', () => expect(blendTone('A', 6, 0)).toBe(8.0))
})
