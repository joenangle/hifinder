import { describe, it, expect } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { normalizeName } from '../candidate-review/normalize'
import {
  checkCandidateRules,
  findExactDuplicate,
  type CatalogEntry,
} from '../candidate-review/rules'

const entry = (id: string, brand: string, name: string): CatalogEntry => ({
  id,
  brand,
  name,
  category: 'cans',
  manufacturer_url: null,
})

const catalog: CatalogEntry[] = [
  entry('s1', 'Sennheiser', 'HD 660S2'),
  entry('f1', 'FiiO', 'K7'),
  entry('m1', 'Moondrop', 'Chu 2'),
]

const run = (brand: string, model: string) =>
  checkCandidateRules({ brand, model }, catalog)

describe('normalizeName', () => {
  it('collapses spaces and punctuation, case, entities, and diacritics', () => {
    expect(normalizeName('HD 660 S2')).toBe('hd660s2')
    expect(normalizeName('HD 660S2')).toBe('hd660s2')
    expect(normalizeName('Blessing 3 &amp; Chu 2')).toBe('blessing3chu2')
    expect(normalizeName('Éclat')).toBe('eclat')
    expect(normalizeName('Sørensen')).toBe('sorensen')
    expect(normalizeName('Straße Æon Łódź Đ Œuvre')).toBe('strasseaeonlodzdoeuvre')
    expect(normalizeName(null)).toBe('')
    expect(normalizeName(undefined)).toBe('')
  })
})

describe('checkCandidateRules', () => {
  it('flags listing noise', () => {
    expect(run('Etymotic', 'EJ09PayPal 475.00 Repost').reasons).toContain('listing-noise')
  })

  it('flags stacks as multi-product', () => {
    expect(run('Schiit', 'Magnius/Modius Stack').reasons).toContain('multi-product')
  })

  it('flags power supplies as not audio', () => {
    expect(run('Luxman', 'PL-50 power supply').reasons).toContain('not-audio')
  })

  it('does not treat the generic word "audio" as another brand', () => {
    expect(run('Fiio', 'M11 Digital Audio Player').reasons).toEqual([])
  })

  it('flags another catalog brand inside the model', () => {
    expect(run('Drop', 'HD6XX Sennheiser').reasons).toContain('other-brand:sennheiser')
  })

  it('detects a duplicate across spacing variants', () => {
    const r = run('Sennheiser', 'HD 660 S2')
    expect(r.reasons).toContain('duplicate')
    expect(r.duplicateOf?.id).toBe('s1')
  })

  it('detects a duplicate across case variants', () => {
    expect(run('FIIO', 'k7').reasons).toContain('duplicate')
  })

  it('flags html entities and the ampersand as multi-product', () => {
    const r = run('Moondrop', 'Blessing 3 &amp; Chu 2').reasons
    expect(r).toContain('html-entity')
    expect(r).toContain('multi-product')
  })

  it('passes a clean, new model', () => {
    expect(run('Sennheiser', 'HD 6XX').reasons).toEqual([])
  })

  it('flags a model too short to identify', () => {
    expect(run('Hifiman', 'x').reasons).toContain('no-model')
  })
})

describe('precision (no permanent rejects on real names)', () => {
  const sets = (brand: string, model: string) => run(brand, model).reasons
  const catWith = (...brands: string[]) => [
    ...catalog,
    ...brands.map((b, i) => entry(`x${i}`, b, 'Something')),
  ]

  it('keeps phone-named audio products (Galaxy Buds2 Pro)', () => {
    expect(sets('Samsung', 'Galaxy Buds2 Pro')).toEqual([])
  })
  it('keeps Pixel Buds Pro', () => {
    expect(sets('Google', 'Pixel Buds Pro')).toEqual([])
  })
  it('keeps a DAP whose name carries storage size', () => {
    expect(sets('FiiO', 'M11 Plus 64GB')).toEqual([])
  })
  it('still flags a bare phone', () => {
    expect(sets('Sony', 'Xperia 5 III')).toContain('not-audio')
  })
  it('flags a power supply even when an audio word is present', () => {
    expect(sets('Schiit', 'Magni power supply')).toContain('not-audio')
  })
  it('flags PSU', () => {
    expect(sets('Schiit', 'PSU')).toContain('not-audio')
  })

  it('keeps a numeric slash (Bifrost 2/64)', () => {
    expect(sets('Schiit', 'Bifrost 2/64')).toEqual([])
  })
  it('keeps a pair of category words', () => {
    expect(sets('FiiO', 'K13 R2R DAC/AMP')).toEqual([])
    expect(sets('Fiio', 'K17 DAC/Headphone Amp')).toEqual([])
    expect(sets('Topping', 'Headphones/Preamp')).toEqual([])
  })
  it('keeps a product with an included accessory after w/', () => {
    expect(sets('Smsl', 'C200 DAC/AMP w/Remote')).toEqual([])
    expect(sets('Hifiman', 'Sundara w/ stock pads')).toEqual([])
  })
  it('still flags a pair with a non-category word', () => {
    expect(sets('Schiit', 'Magnius/Modius')).toContain('multi-product')
    expect(sets('Schiit', 'Magnius/Amp')).toContain('multi-product')
  })
  it('keeps a comma in a model name', () => {
    expect(sets('Audeze', 'LCD-2 Classic, Closed')).toEqual([])
  })
  it('flags a two-item comma list where both items have model tokens', () => {
    expect(sets('Akg', 'K712 Pro, LCD-2 Classic')).toContain('multi-product')
  })
  it('flags a comma list of 3+ items', () => {
    expect(
      sets('Unique Melody', 'Couple of IEMs, Aful DawnX, Apevoix Nebula, UXUE'),
    ).toContain('multi-product')
  })
  it('still flags "with"', () => {
    expect(sets('FiiO', 'JM21 with warranty')).toContain('multi-product')
  })
  it('flags a spaced ampersand as multi-product', () => {
    expect(sets('Moondrop', 'Blessing 3 & Chu 2')).toContain('multi-product')
  })

  it('keeps a brand word in the middle of a model', () => {
    const r = checkCandidateRules(
      { brand: 'Campfire Audio', model: 'Andromeda Final Edition' },
      catWith('Final'),
    )
    expect(r.reasons).toEqual([])
  })
  it('flags a leading other brand', () => {
    const r = checkCandidateRules({ brand: 'Drop', model: 'Sennheiser HD6XX' }, catalog.concat(entry('s2', 'Sennheiser', 'HD 800')))
    expect(r.reasons).toContain('other-brand:sennheiser')
  })

  it('flags a dollar price', () => {
    expect(sets('Etymotic', 'ER4SR $475')).toContain('listing-noise')
  })
  it('flags a numeric html entity', () => {
    expect(sets('Moondrop', 'Chu &#123; 2')).toContain('html-entity')
  })
  it('lets a non-Latin model through instead of no-model', () => {
    expect(sets('Sennheiser', 'ゼンハイザー')).toEqual([])
  })
})

describe('findExactDuplicate', () => {
  it('returns null when nothing matches', () => {
    expect(findExactDuplicate('Sennheiser', 'HD 800', catalog)).toBeNull()
  })
})

const SPIKE =
  '/private/tmp/claude-501/-Users-joe-hifinder/17ec144d-8892-4b4a-b1be-59e1535ad254/scratchpad'
const SAMPLE = `${SPIKE}/sample60.json`
const COMPONENTS = `${SPIKE}/components.json`

describe('spike regression (60 real candidates)', () => {
  it.skipIf(!existsSync(SAMPLE) || !existsSync(COMPONENTS))(
    'flags at least 19 of 60',
    () => {
      const sample = JSON.parse(readFileSync(SAMPLE, 'utf8')) as { brand: string; model: string }[]
      const comps = JSON.parse(readFileSync(COMPONENTS, 'utf8')) as {
        brand: string
        name: string
        category: string
      }[]
      const cat: CatalogEntry[] = comps.map((c, i) => ({
        id: `c${i}`,
        brand: c.brand,
        name: c.name,
        category: c.category,
        manufacturer_url: null,
      }))
      const flagged = sample.filter((c) => checkCandidateRules(c, cat).reasons.length > 0)
      expect(sample.length).toBe(60)
      expect(flagged.length).toBeGreaterThanOrEqual(19)
    },
  )
})
