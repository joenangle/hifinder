import { describe, it, expect } from 'vitest'
import {
  buildComponentInsert,
  seedUsedPriceRange,
  SPEC_COLUMN_MAP,
  type CandidateRow,
} from '../candidate-review/insert-component'

const candidate: CandidateRow = {
  id: 'cand-1',
  brand: 'Fiio',
  model: 'K11',
  category: 'dac_amp',
  status: 'pending',
  price_estimate_new: 120,
  price_used_min: 80,
  price_used_max: 100,
  price_observed_min: 85,
  price_observed_max: 95,
  sound_signature: 'neutral',
  driver_type: 'dynamic',
  impedance: 32,
  needs_amp: false,
  manufacturer_url: 'https://fiio.example/k11',
  asr_sinad: 105,
  asr_review_url: 'https://asr.example/k11',
  crin_rank: 'A',
  crin_tone: 'B',
  crin_tech: 'C',
  crin_value: 2,
  crin_signature: 'Neutral',
  created_at: null,
  first_seen_at: null,
  last_seen_at: null,
  image_url: null,
  listing_count: 3,
  merged_with_component_id: null,
  quality_score: null,
  review_evidence: null,
  review_notes: null,
  reviewed_at: null,
  reviewed_by: null,
  trigger_listing_ids: null,
  updated_at: null,
}

describe('buildComponentInsert', () => {
  it('maps candidate fields exactly as the approve route did', () => {
    expect(buildComponentInsert(candidate)).toEqual({
      brand: 'Fiio',
      name: 'K11',
      category: 'dac_amp',
      price_new: 120,
      price_used_min: 80,
      price_used_max: 100,
      sound_signature: 'neutral',
      driver_type: 'dynamic',
      impedance: 32,
      needs_amp: false,
      manufacturer_url: 'https://fiio.example/k11',
      source: 'candidate_approval',
      asr_sinad: 105,
      asr_review_url: 'https://asr.example/k11',
      crin_rank: 'A',
      crin_tone: 'B',
      crin_tech: 'C',
      crin_value: 2,
      crin_signature: 'Neutral',
    })
  })

  it('lets overrides win over candidate fields', () => {
    const out = buildComponentInsert(candidate, { brand: 'FiiO' })
    expect(out.brand).toBe('FiiO')
    expect(out.name).toBe('K11')
  })
})

describe('seedUsedPriceRange', () => {
  const nulls = { price_used_min: null, price_used_max: null }
  const r = (min: number | null, max: number | null, n: number | null) =>
    seedUsedPriceRange({ price_observed_min: min, price_observed_max: max, listing_count: n })

  it('seeds from a tight range with 2+ listings', () => {
    expect(r(100, 140, 2)).toEqual({ price_used_min: 100, price_used_max: 140 })
  })
  it('accepts exactly 2x spread', () => {
    expect(r(100, 200, 3)).toEqual({ price_used_min: 100, price_used_max: 200 })
  })
  it('rejects a single listing', () => {
    expect(r(100, 140, 1)).toEqual(nulls)
  })
  it('rejects a spread wider than 2x', () => {
    expect(r(100, 201, 5)).toEqual(nulls)
  })
  it('rejects a zero minimum', () => {
    expect(r(0, 140, 3)).toEqual(nulls)
  })
  it('rejects a null minimum', () => {
    expect(r(null, 140, 3)).toEqual(nulls)
  })
})

describe('SPEC_COLUMN_MAP', () => {
  it('maps AI spec fields to components columns', () => {
    expect(SPEC_COLUMN_MAP).toEqual({
      impedance: 'impedance',
      driver_type: 'driver_type',
      msrp: 'price_new',
      sensitivity_db_mw: 'sensitivity_db_mw',
      sensitivity_db_v: 'sensitivity_db_v',
      manufacturer_url: 'manufacturer_url',
    })
  })
})
