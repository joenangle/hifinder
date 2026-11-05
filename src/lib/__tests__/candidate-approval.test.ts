import { describe, it, expect } from 'vitest'
import { buildApprovalOverrides } from '../candidate-review/approval'
import { buildComponentInsert, type CandidateRow } from '../candidate-review/insert-component'
import type { AiVerdict } from '../candidate-review/verdict'
import { decideOutcome, type VerifiedSpec } from '../candidate-review/gate'
import type { SpecClaim } from '../candidate-review/value-check'
import { FT1_PRO_TEXT, FT1_PRO_URL, FT1_TEXT, FT1_URL } from './fixtures/fiio-ft1'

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

const spec = (
  field: string,
  value: string | number | boolean,
  verified: boolean,
  unit: string | null = null,
  url: string = ai.identity_url!,
): VerifiedSpec => ({ field, value, unit, url, verified })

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

  it('converts a verified numeric string for a numeric column (verification itself is value-check\'s job)', () => {
    const o = buildApprovalOverrides(candidate, ai, [spec('impedance', '300', true, 'Ω')], null)
    expect(o.impedance).toBe(300)
  })

  it('sends a non-numeric value for a numeric column to technical_specs', () => {
    const o = buildApprovalOverrides(candidate, ai, [spec('impedance', 'high', true)], null)
    expect(o.impedance).toBeNull()
    expect(o.technical_specs).toEqual({
      impedance: { value: 'high', unit: null, url: ai.identity_url },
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
      weight_g: { value: 260, unit: 'g', url: ai.identity_url },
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

  describe('numeric columns need a unit that fits the column', () => {
    const tech = (o: ReturnType<typeof buildApprovalOverrides>) => o.technical_specs as Record<string, unknown> | undefined

    it.each(['ohm', 'ohms', 'OHM', 'Ω', '\u2126', 'ω'])('impedance with unit %s fills the column', (unit) => {
      expect(buildApprovalOverrides(candidate, ai, [spec('impedance', 32, true, unit)], null).impedance).toBe(32)
    })

    it.each([null, 'dB', 'kΩ', 'mW'])('impedance with unit %s goes to technical_specs', (unit) => {
      const o = buildApprovalOverrides(candidate, ai, [spec('impedance', 113, true, unit)], null)
      expect(o.impedance).toBeNull()
      expect(tech(o)).toHaveProperty('impedance')
    })

    it.each(['dB/mW', 'db/mw', 'dB SPL/mW', 'dB  spl/mW'])('sensitivity_db_mw with unit %s fills the column', (unit) => {
      expect(buildApprovalOverrides(candidate, ai, [spec('sensitivity_db_mw', 98, true, unit)], null).sensitivity_db_mw).toBe(98)
    })

    it.each(['dB/V', 'dB/Vrms', 'DB/VRMS'])('sensitivity_db_v with unit %s fills the column', (unit) => {
      expect(buildApprovalOverrides(candidate, ai, [spec('sensitivity_db_v', 113, true, unit)], null).sensitivity_db_v).toBe(113)
    })

    it.each([
      ['sensitivity_db_mw', 'dB'],
      ['sensitivity_db_mw', null],
      ['sensitivity_db_mw', 'dB/V'],
      ['sensitivity_db_v', 'dB'],
      ['sensitivity_db_v', null],
      ['sensitivity_db_v', 'dB/mW'],
    ] as const)('%s with unit %s never fills the column', (field, unit) => {
      const o = buildApprovalOverrides(candidate, ai, [spec(field, 113, true, unit)], null)
      expect(o[field] ?? null).toBeNull()
      expect(tech(o)).toHaveProperty(field)
    })
  })

  describe('columns come only from the identity page', () => {
    it('sends a verified spec from another page to technical_specs', () => {
      const other = 'https://www.sennheiser.com/hd-660-s2-pro'
      const o = buildApprovalOverrides(
        candidate,
        ai,
        [spec('impedance', 300, true, 'ohm', other), spec('driver_type', 'dynamic', true, null, other)],
        null,
      )
      expect(o.impedance).toBeNull()
      expect(o.driver_type).toBeNull()
      expect(o.technical_specs).toEqual({
        impedance: { value: 300, unit: 'ohm', url: other },
        driver_type: { value: 'dynamic', unit: null, url: other },
      })
    })

    it('ignores a trailing slash or hash when comparing with the identity url', () => {
      const specs = [
        spec('impedance', 300, true, 'ohm', `${ai.identity_url}/`),
        spec('driver_type', 'dynamic', true, null, `${ai.identity_url}#specs`),
      ]
      const o = buildApprovalOverrides(candidate, ai, specs, null)
      expect(o.impedance).toBe(300)
      expect(o.driver_type).toBe('dynamic')
    })

    it('fills no column when there is no identity url', () => {
      const o = buildApprovalOverrides(candidate, { ...ai, identity_url: null }, [spec('impedance', 300, true, 'ohm')], null)
      expect(o.impedance).toBeNull()
      expect(o.technical_specs).toHaveProperty('impedance')
    })
  })

  describe('brand spelling', () => {
    it('uses the catalog spelling when a catalog brand normalizes the same', () => {
      const o = buildApprovalOverrides(candidate, { ...ai, brand: 'FIIO' }, [], null, ['Fiio', 'FiiO', 'Sennheiser', 'FiiO'])
      expect(o.brand).toBe('FiiO') // the commonest spelling when the catalog itself varies
    })

    it('keeps the AI spelling for a brand the catalog does not have', () => {
      const o = buildApprovalOverrides(candidate, { ...ai, brand: 'Newco Audio' }, [], null, ['FiiO'])
      expect(o.brand).toBe('Newco Audio')
    })
  })
})

describe('FiiO FT1 end to end (live page text)', () => {
  const ft1Ai = (specs: SpecClaim[]): AiVerdict => ({
    ...ai,
    brand: 'FiiO',
    model: 'FT1',
    identity_url: FT1_URL,
    specs,
  })
  const run = (specs: SpecClaim[]) => {
    const verdict = ft1Ai(specs)
    const out = decideOutcome({
      ai: verdict,
      identityPage: { url: FT1_URL, ok: true, status: 200, text: FT1_TEXT },
      specPages: {
        [FT1_URL]: { url: FT1_URL, ok: true, status: 200, text: FT1_TEXT },
        [FT1_PRO_URL]: { url: FT1_PRO_URL, ok: true, status: 200, text: FT1_PRO_TEXT },
      },
      sameBrandCatalog: [],
      manufacturerHosts: ['fiio.com'],
      trustedBrandSlugs: ['fiio'],
    })
    return { out, o: buildApprovalOverrides(candidate, verdict, out.specs, 'manufacturer') }
  }

  it('a correct verdict is approved and fills every column', () => {
    const { out, o } = run([
      { field: 'impedance', value: 32, unit: 'Ω', url: FT1_URL },
      { field: 'sensitivity_db_mw', value: 98, unit: 'dB/mW', url: FT1_URL },
      { field: 'sensitivity_db_v', value: 113, unit: 'dB/Vrms', url: FT1_URL },
      { field: 'driver_type', value: 'dynamic', unit: null, url: FT1_URL },
    ])
    expect(out.status).toBe('approved')
    expect(out.specs.every((s) => s.verified)).toBe(true)
    expect(o).toMatchObject({ impedance: 32, sensitivity_db_mw: 98, sensitivity_db_v: 113, driver_type: 'dynamic' })
    expect(o.technical_specs).toBeUndefined()
  })

  it.each([
    ['impedance', 113, null],
    ['sensitivity_db_mw', 113, 'dB'],
    ['sensitivity_db_v', 32, null],
  ] as const)('live probe %s=%s unit %s fills no column', (field, value, unit) => {
    const { out, o } = run([{ field, value, unit, url: FT1_URL }])
    expect(out.status).toBe('approved')
    expect(o[field] ?? null).toBeNull()
  })

  it('a dB/V figure claimed as dB/mW does not verify', () => {
    const { out, o } = run([{ field: 'sensitivity_db_mw', value: 113, unit: 'dB/mW', url: FT1_URL }])
    expect(out.specs[0].verified).toBe(false)
    expect(o.sensitivity_db_mw ?? null).toBeNull()
    expect(o.technical_specs).toBeUndefined()
  })

  it('a spec verified on the FT1 PRO sibling page fills no column', () => {
    const { out, o } = run([{ field: 'impedance', value: 64, unit: 'Ω', url: FT1_PRO_URL }])
    expect(out.specs[0].verified).toBe(true) // the menu names "FT1" on the sibling page
    expect(o.impedance).toBeNull()
    expect(o.technical_specs).toEqual({ impedance: { value: 64, unit: 'Ω', url: FT1_PRO_URL } })
  })
})

describe('FiiO FT1: numeric strings need the same unit proof as numbers', () => {
  const verdict: AiVerdict = { ...ai, brand: 'FiiO', model: 'FT1', identity_url: FT1_URL }
  const run = (field: string, value: string, unit: string | null) => {
    const v = { ...verdict, specs: [{ field, value, unit, url: FT1_URL }] }
    const out = decideOutcome({
      ai: v,
      identityPage: { url: FT1_URL, ok: true, status: 200, text: FT1_TEXT },
      specPages: { [FT1_URL]: { url: FT1_URL, ok: true, status: 200, text: FT1_TEXT } },
      sameBrandCatalog: [],
      manufacturerHosts: ['fiio.com'],
      trustedBrandSlugs: ['fiio'],
    })
    return { out, o: buildApprovalOverrides(candidate, v, out.specs, 'manufacturer') }
  }

  it.each([
    ['impedance', '113', 'Ω', 'impedance'],
    ['sensitivity_db_mw', '113', 'dB/mW', 'sensitivity_db_mw'],
    ['sensitivity_db_v', '32', 'dB/V', 'sensitivity_db_v'],
    ['sensitivity_db_v', '98', 'dB/Vrms', 'sensitivity_db_v'],
    ['msrp', '340', 'USD', 'price_new'],
  ] as const)('%s "%s" %s is not verified and fills no column', (field, value, unit, column) => {
    const { out, o } = run(field, value, unit)
    expect(out.specs[0].verified).toBe(false)
    expect((o as Record<string, unknown>)[column] ?? null).toBeNull()
  })

  it.each([
    ['impedance', '-113', 'Ω'],
    ['impedance', '-32', 'Ω'],
    ['sensitivity_db_mw', '-113', 'dB/mW'],
  ] as const)('negative %s "%s" fills no column (it may stay a technical spec)', (field, value, unit) => {
    const { o } = run(field, value, unit)
    expect((o as Record<string, unknown>)[field] ?? null).toBeNull()
  })

  it('a correct numeric string still verifies and fills the column', () => {
    const { out, o } = run('impedance', '32', 'Ω')
    expect(out.specs[0].verified).toBe(true)
    expect(o.impedance).toBe(32)
  })

  it('a negative number value fills no column', () => {
    const v = { ...verdict, specs: [] }
    const o = buildApprovalOverrides(candidate, v, [spec('impedance', -113, true, 'Ω', FT1_URL)], 'manufacturer')
    expect(o.impedance ?? null).toBeNull()
  })
})
