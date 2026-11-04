import { describe, it, expect } from 'vitest'
import { parseAiVerdict, type AiVerdict } from '../candidate-review/verdict'
import {
  decideOutcome,
  isTrustedIdentityHost,
  outcomeForInvalidAi,
  type GateInput,
} from '../candidate-review/gate'
import type { PageResult } from '../candidate-review/fetch-page'
import type { CatalogEntry } from '../candidate-review/rules'
import { CATEGORY } from '../component-categories'

const IDENTITY_URL = 'https://www.sennheiser-hearing.com/en-US/p/hd-490-pro/'
const SPEC_URL = 'https://www.sennheiser-hearing.com/en-US/p/hd-490-pro/specs'

const page = (url: string, text: string, over: Partial<PageResult> = {}): PageResult => ({
  url,
  ok: true,
  status: 200,
  text,
  ...over,
})

const baseAi = (over: Partial<AiVerdict> = {}): AiVerdict => ({
  verdict: 'approve',
  brand: 'Sennheiser',
  model: 'HD 490 Pro',
  category: CATEGORY.CANS,
  category_clear: true,
  merge_component_id: null,
  identity_url: IDENTITY_URL,
  specs: [],
  conflicts: [],
  reason: 'ok',
  ...over,
})

const catalog: CatalogEntry[] = [
  {
    id: 'c-1',
    brand: 'Sennheiser',
    name: 'HD 600',
    category: CATEGORY.CANS,
    manufacturer_url: IDENTITY_URL,
  },
]

const happy = (over: Partial<GateInput> = {}): GateInput => ({
  ai: baseAi(),
  identityPage: page(IDENTITY_URL, 'Sennheiser HD 490 Pro studio headphones'),
  specPages: {},
  sameBrandCatalog: catalog,
  manufacturerHosts: ['sennheiser-hearing.com'],
  ...over,
})

describe('decideOutcome: approve path', () => {
  it('approves the happy path', () => {
    const out = decideOutcome(happy())
    expect(out.status).toBe('approved')
    expect(out.failed).toEqual([])
    expect(out.mergeComponentId).toBeNull()
  })

  it('accepts a www-prefixed manufacturer host entry', () => {
    const out = decideOutcome(happy({ manufacturerHosts: ['www.sennheiser-hearing.com'] }))
    expect(out.status).toBe('approved')
  })

  const flips: Array<[string, Partial<GateInput>, string]> = [
    ['no identity url', { ai: baseAi({ identity_url: null }) }, 'no_identity_url'],
    ['identity page missing', { identityPage: null }, 'identity_fetch_failed'],
    [
      'identity page not ok',
      { identityPage: page(IDENTITY_URL, '', { ok: false, status: 404 }) },
      'identity_fetch_failed',
    ],
    [
      'model not on page',
      { identityPage: page(IDENTITY_URL, 'Sennheiser HD 600 headphones') },
      'identity_not_on_page',
    ],
    [
      'untrusted host',
      {
        ai: baseAi({ identity_url: 'https://www.amazon.com/dp/B0' }),
        identityPage: page('https://www.amazon.com/dp/B0', 'Sennheiser HD 490 Pro on sale'),
      },
      'identity_host_untrusted',
    ],
    [
      'wrong brand on a reference page that has the model',
      {
        ai: baseAi({ identity_url: 'https://crinacle.com/hd490' }),
        identityPage: page('https://crinacle.com/hd490', 'Beyerdynamic HD 490 Pro review'),
      },
      'brand_not_on_page',
    ],
    ['category null', { ai: baseAi({ category: null }) }, 'category_invalid'],
    ['category outside enum', { ai: baseAi({ category: 'speaker' }) }, 'category_invalid'],
    ['category unclear', { ai: baseAi({ category_clear: false }) }, 'category_unclear'],
    ['conflicts', { ai: baseAi({ conflicts: ['sources disagree on impedance'] }) }, 'conflicts'],
    [
      'duplicate',
      {
        sameBrandCatalog: [
          { id: 'c-2', brand: 'sennheiser', name: 'HD490 PRO', category: CATEGORY.CANS, manufacturer_url: null },
        ],
      },
      'duplicate',
    ],
  ]
  it.each(flips)('single flip: %s', (_label, over, code) => {
    const out = decideOutcome(happy(over))
    expect(out.status).toBe('needs_research')
    expect(out.failed).toEqual([code])
  })

  it('collects every failure, not just the first', () => {
    const out = decideOutcome(
      happy({ ai: baseAi({ category: null, conflicts: ['x'] }), identityPage: null }),
    )
    expect(out.failed).toEqual(['identity_fetch_failed', 'category_invalid', 'conflicts'])
  })

  it('bot-wall page with HTTP 200 fails as identity_not_on_page, not a fetch error', () => {
    const out = decideOutcome(
      happy({ identityPage: page(IDENTITY_URL, 'Just a moment... Checking your browser') }),
    )
    expect(out.status).toBe('needs_research')
    // The wall page names neither model nor brand; it is never an identity_fetch_failed.
    expect(out.failed).toEqual(['identity_not_on_page', 'brand_not_on_page'])
  })

  it('trusts a reference host as identity source', () => {
    const url = 'https://crinacle.com/graphs/hd490'
    const out = decideOutcome(
      happy({
        ai: baseAi({ identity_url: url }),
        identityPage: page(url, 'Sennheiser HD 490 Pro measurements'),
        manufacturerHosts: [],
      }),
    )
    expect(out.status).toBe('approved')
  })
})

describe('decideOutcome: other verdicts', () => {
  it('merges into a known same-brand id', () => {
    const out = decideOutcome(happy({ ai: baseAi({ verdict: 'merge', merge_component_id: 'c-1' }) }))
    expect(out.status).toBe('merged')
    expect(out.mergeComponentId).toBe('c-1')
    expect(out.failed).toEqual([])
  })

  it('merge with an unknown id needs research', () => {
    const out = decideOutcome(happy({ ai: baseAi({ verdict: 'merge', merge_component_id: 'nope' }) }))
    expect(out.status).toBe('needs_research')
    expect(out.failed).toEqual(['merge_target_unknown'])
    expect(out.mergeComponentId).toBeNull()
  })

  it('merge with a null id needs research', () => {
    const out = decideOutcome(happy({ ai: baseAi({ verdict: 'merge' }) }))
    expect(out.failed).toEqual(['merge_target_unknown'])
  })

  it('reject is rejected', () => {
    const out = decideOutcome(happy({ ai: baseAi({ verdict: 'reject' }) }))
    expect(out.status).toBe('rejected')
    expect(out.failed).toEqual([])
  })

  it('needs_research from the AI stays needs_research', () => {
    const out = decideOutcome(happy({ ai: baseAi({ verdict: 'needs_research' }) }))
    expect(out.status).toBe('needs_research')
    expect(out.failed).toEqual(['ai_not_approve'])
  })
})

describe('decideOutcome: spec verification', () => {
  const specs = [
    { field: 'impedance', value: 120, unit: 'ohm', url: SPEC_URL },
    { field: 'sensitivity', value: 113, unit: 'dB', url: SPEC_URL },
    { field: 'weight', value: 260, unit: 'g', url: 'https://missing.example/p' },
  ]

  it('marks unverified specs without blocking approval', () => {
    const out = decideOutcome(
      happy({
        ai: baseAi({ specs }),
        specPages: { [SPEC_URL]: page(SPEC_URL, 'Sennheiser HD 490 Pro. Nominal impedance 120 ohm. Weight 260 g') },
      }),
    )
    expect(out.status).toBe('approved')
    expect(out.specs.map((s) => [s.field, s.verified])).toEqual([
      ['impedance', true],
      ['sensitivity', false],
      ['weight', false],
    ])
  })

  it('does not verify against a failed page', () => {
    const out = decideOutcome(
      happy({
        ai: baseAi({ specs: [specs[0]] }),
        specPages: { [SPEC_URL]: page(SPEC_URL, 'HD 490 Pro 120 ohm', { ok: false, status: 500 }) },
      }),
    )
    expect(out.specs[0].verified).toBe(false)
  })

  it('does not verify a value found on an untrusted host', () => {
    const url = 'https://www.randomshop.com/hd490'
    const out = decideOutcome(
      happy({
        ai: baseAi({ specs: [{ field: 'impedance', value: 120, unit: 'ohm', url }] }),
        specPages: { [url]: page(url, 'Sennheiser HD 490 Pro impedance 120 ohm') },
      }),
    )
    expect(out.specs[0].verified).toBe(false)
  })

  it('does not verify a value on a trusted page that lacks the model', () => {
    const out = decideOutcome(
      happy({
        ai: baseAi({ specs: [specs[0]] }),
        specPages: { [SPEC_URL]: page(SPEC_URL, 'Sennheiser HD 600 impedance 120 ohm') },
      }),
    )
    expect(out.specs[0].verified).toBe(false)
  })

  it('verifies specs for non-approve verdicts too', () => {
    const out = decideOutcome(
      happy({
        ai: baseAi({ verdict: 'reject', specs: [specs[0]] }),
        specPages: { [SPEC_URL]: page(SPEC_URL, 'Sennheiser HD 490 Pro impedance 120 ohm') },
      }),
    )
    expect(out.specs[0].verified).toBe(true)
  })
})

describe('outcomeForInvalidAi', () => {
  it('is needs_research with ai_output_invalid', () => {
    expect(outcomeForInvalidAi()).toEqual({
      status: 'needs_research',
      failed: ['ai_output_invalid'],
      mergeComponentId: null,
      specs: [],
    })
  })
})

describe('parseAiVerdict', () => {
  const valid = {
    verdict: 'approve',
    brand: 'Sennheiser',
    model: 'HD 490 Pro',
    category: 'cans',
    category_clear: true,
    merge_component_id: null,
    identity_url: IDENTITY_URL,
    specs: [{ field: 'impedance', value: 120, unit: 'ohm', url: SPEC_URL }],
    conflicts: [],
    reason: 'matches',
  }
  const withOver = (over: Record<string, unknown>) => JSON.stringify({ ...valid, ...over })
  const without = (key: string) => {
    const copy: Record<string, unknown> = { ...valid }
    delete copy[key]
    return JSON.stringify(copy)
  }

  it('parses plain JSON', () => {
    const r = parseAiVerdict(JSON.stringify(valid))
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.verdict.category).toBe('cans')
      expect(r.verdict.specs[0].field).toBe('impedance')
    }
  })

  it('parses fenced JSON; prose with a trailing brace after the JSON fails safe', () => {
    const r = parseAiVerdict(`Here is my verdict:\n${JSON.stringify(valid)}\nHope that helps {really}`)
    // the trailing "{really}" makes first-{ to last-} invalid: ok:false, never throws
    expect(r.ok).toBe(false)
    const r2 = parseAiVerdict(`Here is my verdict:\n\`\`\`json\n${JSON.stringify(valid)}\n\`\`\``)
    expect(r2.ok).toBe(true)
  })

  it('rejects text with no braces', () => {
    const r = parseAiVerdict('I could not decide.')
    expect(r.ok).toBe(false)
  })

  it('rejects broken JSON without throwing', () => {
    expect(parseAiVerdict('{"verdict": "approve",').ok).toBe(false)
    expect(parseAiVerdict('').ok).toBe(false)
  })

  it('rejects a missing identity_url key', () => {
    const r = parseAiVerdict(without('identity_url'))
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('identity_url')
  })

  it.each(['verdict', 'brand', 'model', 'category_clear', 'merge_component_id', 'specs', 'conflicts', 'reason'])(
    'rejects a missing %s key',
    (key) => {
      expect(parseAiVerdict(without(key)).ok).toBe(false)
    },
  )

  it('rejects an unknown verdict', () => {
    expect(parseAiVerdict(withOver({ verdict: 'maybe' })).ok).toBe(false)
  })

  it('rejects wrong types', () => {
    expect(parseAiVerdict(withOver({ category_clear: 'yes' })).ok).toBe(false)
    expect(parseAiVerdict(withOver({ brand: 5 })).ok).toBe(false)
    expect(parseAiVerdict(withOver({ specs: 'none' })).ok).toBe(false)
    expect(parseAiVerdict(withOver({ conflicts: 'none' })).ok).toBe(false)
    expect(parseAiVerdict(withOver({ conflicts: [1] })).ok).toBe(false)
    expect(parseAiVerdict(withOver({ identity_url: 7 })).ok).toBe(false)
  })

  it('rejects an empty or whitespace brand or model', () => {
    expect(parseAiVerdict(withOver({ brand: '' })).ok).toBe(false)
    expect(parseAiVerdict(withOver({ brand: '   ' })).ok).toBe(false)
    expect(parseAiVerdict(withOver({ model: ' ' })).ok).toBe(false)
  })

  it('rejects a non-object payload', () => {
    expect(parseAiVerdict('{"a":1}').ok).toBe(false)
    expect(parseAiVerdict('[{"verdict":"approve"}]').ok).toBe(false)
  })

  it('rejects malformed spec entries', () => {
    expect(parseAiVerdict(withOver({ specs: [{ value: 1, url: SPEC_URL }] })).ok).toBe(false)
    expect(parseAiVerdict(withOver({ specs: [{ field: 'x', value: 1 }] })).ok).toBe(false)
    expect(parseAiVerdict(withOver({ specs: [{ field: 'x', value: null, url: SPEC_URL }] })).ok).toBe(false)
    expect(parseAiVerdict(withOver({ specs: [{ field: 'x', value: { a: 1 }, url: SPEC_URL }] })).ok).toBe(false)
    expect(parseAiVerdict(withOver({ specs: [null] })).ok).toBe(false)
  })

  it('accepts string and boolean spec values and omitted unit', () => {
    const r = parseAiVerdict(
      withOver({
        specs: [
          { field: 'wireless', value: true, url: SPEC_URL },
          { field: 'driver', value: 'dynamic', unit: null, url: SPEC_URL },
        ],
      }),
    )
    expect(r.ok).toBe(true)
  })

  it('normalizes category synonyms', () => {
    const r = parseAiVerdict(withOver({ category: 'headphones' }))
    expect(r.ok && r.verdict.category).toBe('cans')
  })

  it('keeps an unrecognized category as null so the gate fails it', () => {
    const r = parseAiVerdict(withOver({ category: 'speaker' }))
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.verdict.category).toBeNull()
      const out = decideOutcome(happy({ ai: r.verdict }))
      expect(out.status).toBe('needs_research')
      expect(out.failed).toEqual(['category_invalid'])
    }
  })

  it('keeps a null category null', () => {
    const r = parseAiVerdict(withOver({ category: null }))
    expect(r.ok && r.verdict.category).toBeNull()
  })
})

describe('isTrustedIdentityHost', () => {
  it('matches the brand slug in the host', () => {
    expect(isTrustedIdentityHost('https://www.fiio.com/k7', 'Fiio', [])).toBe('manufacturer')
  })
  it('rejects a retailer', () => {
    expect(isTrustedIdentityHost('https://www.amazon.com/dp/1', 'Fiio', [])).toBeNull()
  })
  it('recognizes reference hosts and their subdomains', () => {
    expect(isTrustedIdentityHost('https://crinacle.com/x', 'Moondrop', [])).toBe('reference')
    expect(isTrustedIdentityHost('https://www.rtings.com/headphones/x', 'Moondrop', [])).toBe('reference')
    expect(isTrustedIdentityHost('https://graphtool.squig.link/', 'Moondrop', [])).toBe('reference')
  })
  it('does not treat lookalike hosts as reference', () => {
    expect(isTrustedIdentityHost('https://notcrinacle.com/x', 'Moondrop', [])).toBeNull()
  })
  it('matches brand spelling variants', () => {
    expect(isTrustedIdentityHost('https://www.audio-technica.com/x', 'Audio-technica', [])).toBe('manufacturer')
    expect(isTrustedIdentityHost('https://www.audio-technica.com/x', 'Audio-Technica', [])).toBe('manufacturer')
    expect(isTrustedIdentityHost('https://www.fiio.com/x', 'FIIO', [])).toBe('manufacturer')
  })
  it.each([
    ['https://www.sennheiser-hearing.com/x', 'Sennheiser'],
    ['https://shop.fiio.com/x', 'FIIO'],
    ['https://www.fiio.co.uk/x', 'Fiio'],
  ])('trusts brand site %s', (url, brand) => {
    expect(isTrustedIdentityHost(url, brand, [])).toBe('manufacturer')
  })
  it.each([
    ['https://sonyrumors.com/x', 'Sony'],
    ['https://fiio.aliexpress.com/x', 'Fiio'],
    ['https://fiio-store.myshopify.com/x', 'Fiio'],
    ['https://sennheiser.fakeshop.io/x', 'Sennheiser'],
    ['https://akgfans.com/x', 'AKG'],
  ])('does not trust lookalike %s', (url, brand) => {
    expect(isTrustedIdentityHost(url, brand, [])).toBeNull()
  })
  it('does not slug-match a 2-letter brand', () => {
    expect(isTrustedIdentityHost('https://www.lg.com/x', 'LG', [])).toBeNull()
    expect(isTrustedIdentityHost('https://www.lg.com/x', 'LG', ['lg.com'])).toBe('manufacturer')
  })
  it('matches an explicit manufacturer host, www-insensitive', () => {
    expect(isTrustedIdentityHost('https://WWW.Sennheiser-Hearing.com/x', 'Sennheiser', ['sennheiser-hearing.com'])).toBe(
      'manufacturer',
    )
  })
  it('manufacturer wins over reference', () => {
    expect(isTrustedIdentityHost('https://www.headphones.com/x', 'Headphones', [])).toBe('manufacturer')
  })
  it('returns null for unparseable or non-http urls', () => {
    expect(isTrustedIdentityHost('not a url', 'Fiio', [])).toBeNull()
    expect(isTrustedIdentityHost('ftp://fiio.com/x', 'Fiio', [])).toBeNull()
    expect(isTrustedIdentityHost('javascript:alert(1)', 'Fiio', [])).toBeNull()
  })
})
