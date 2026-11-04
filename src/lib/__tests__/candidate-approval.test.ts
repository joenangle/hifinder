import { describe, it, expect } from 'vitest'
import { buildApprovalOverrides } from '../candidate-review/approval'
import { buildComponentInsert, type CandidateRow } from '../candidate-review/insert-component'
import type { AiVerdict } from '../candidate-review/verdict'
import type { VerifiedSpec } from '../candidate-review/gate'

const candidate: CandidateRow = {
  id: 'cand-1',
  brand: 'Sennheiser',
  model: 'HD660S2',
  category: 'cans',
  status: 'pending',
  price_estimate_new: 120,
  price_used_min: 1,
  price_used_max: 2,
  price_observed_min: 300,
  price_observed_max: 400,
  sound_signature: 'warm',
  driver_type: 'planar',
  impedance: 32,
  needs_amp: true,
  manufacturer_url: 'https://stale.example/x',
  asr_sinad: 105,
  asr_review_url: 'https://asr.example/x',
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

const ai: AiVerdict = {
  verdict: 'approve',
  brand: 'Sennheiser',
  model: 'HD 660 S2',
  category: 'cans',
  category_clear: true,
  merge_component_id: null,
  identity_url: 'https://www.sennheiser.com/hd-660-s2',
  specs: [],
  conflicts: [],
  reason: 'ok',
}

const spec = (field: string, value: string | number | boolean, verified: boolean, unit: string | null = null): VerifiedSpec => ({
  field,
  value,
  unit,
  url: `https://www.sennheiser.com/${field}`,
  verified,
})

describe('buildApprovalOverrides', () => {
  it('sets identity, source and the used-price seed', () => {
    const o = buildApprovalOverrides(candidate, ai, [], 'manufacturer')
    expect(o).toMatchObject({
      brand: 'Sennheiser',
      name: 'HD 660 S2',
      category: 'cans',
      source: 'candidate_review_bot',
      price_used_min: 300,
      price_used_max: 400,
    })
  })

  it('nulls every candidate-copied field the AI did not verify', () => {
    const merged = buildComponentInsert(candidate, buildApprovalOverrides(candidate, ai, [], null))
    for (const k of [
      'impedance', 'driver_type', 'needs_amp', 'sound_signature', 'price_new',
      'asr_sinad', 'asr_review_url', 'crin_rank', 'crin_tone', 'crin_tech',
      'crin_value', 'crin_signature', 'manufacturer_url',
    ] as const) {
      expect(merged[k], k).toBeNull()
    }
  })

  it('writes a verified impedance to its column', () => {
    const o = buildApprovalOverrides(candidate, ai, [spec('impedance', 300, true, 'ohm')], null)
    expect(o.impedance).toBe(300)
  })

  it('accepts numeric strings for numeric columns', () => {
    const o = buildApprovalOverrides(candidate, ai, [spec('impedance', '300', true)], null)
    expect(o.impedance).toBe(300)
  })

  it('sends a non-numeric value for a numeric column to technical_specs', () => {
    const o = buildApprovalOverrides(candidate, ai, [spec('impedance', 'high', true)], null)
    expect(o.impedance).toBeNull()
    expect(o.technical_specs).toEqual({
      impedance: { value: 'high', unit: null, url: 'https://www.sennheiser.com/impedance' },
    })
  })

  it('drops unverified specs', () => {
    const o = buildApprovalOverrides(candidate, ai, [spec('impedance', 300, false), spec('weight_g', 260, false)], null)
    expect(o.impedance).toBeNull()
    expect(o.technical_specs).toBeUndefined()
  })

  it('puts verified unknown fields into technical_specs', () => {
    const o = buildApprovalOverrides(candidate, ai, [spec('weight_g', 260, true, 'g')], null)
    expect(o.technical_specs).toEqual({
      weight_g: { value: 260, unit: 'g', url: 'https://www.sennheiser.com/weight_g' },
    })
  })

  it('maps a verified msrp to price_new', () => {
    const o = buildApprovalOverrides(candidate, ai, [spec('msrp', 499, true, 'USD')], null)
    expect(o.price_new).toBe(499)
  })

  it('writes msrp to price_new only in USD', () => {
    const jpy = buildApprovalOverrides(candidate, ai, [spec('msrp', 198000, true, 'JPY')], null)
    expect(jpy.price_new).toBeNull()
    expect(jpy.technical_specs).toHaveProperty('msrp')
    expect(buildApprovalOverrides(candidate, ai, [spec('msrp', 399, true, 'usd')], null).price_new).toBe(399)
    const none = buildApprovalOverrides(candidate, ai, [spec('msrp', 399, true)], null)
    expect(none.price_new).toBeNull()
    expect(none.technical_specs).toHaveProperty('msrp')
  })

  it('never takes manufacturer_url from a spec', () => {
    const o = buildApprovalOverrides(candidate, ai, [spec('manufacturer_url', 'https://not-final.example/x', true)], 'reference')
    expect(o.manufacturer_url).toBeNull()
    expect(o.technical_specs).toHaveProperty('manufacturer_url')
  })

  it('treats inherited property names as unknown fields', () => {
    const o = buildApprovalOverrides(candidate, ai, [spec('constructor', 'x', true)], null)
    expect(Object.keys(o.technical_specs as object)).toEqual(['constructor'])
    expect(Object.hasOwn(o, 'constructor')).toBe(false)
  })

  it('maps a verified driver_type string', () => {
    const o = buildApprovalOverrides(candidate, ai, [spec('driver_type', 'dynamic', true)], null)
    expect(o.driver_type).toBe('dynamic')
  })

  it('sets manufacturer_url only for a manufacturer identity host', () => {
    expect(buildApprovalOverrides(candidate, ai, [], 'manufacturer').manufacturer_url).toBe(ai.identity_url)
    expect(buildApprovalOverrides(candidate, ai, [], 'reference').manufacturer_url).toBeNull()
    expect(buildApprovalOverrides(candidate, ai, [], null).manufacturer_url).toBeNull()
  })

  it('normalizes the AI category and leaves the price seed null when untrusted', () => {
    const o = buildApprovalOverrides(
      { ...candidate, listing_count: 1 },
      { ...ai, category: 'iems' },
      [],
      null,
    )
    expect(o.category).toBe('iems')
    expect(o.price_used_min).toBeNull()
    expect(o.price_used_max).toBeNull()
  })
})
