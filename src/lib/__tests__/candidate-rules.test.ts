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
      console.log(`spike regression: flagged ${flagged.length}/${sample.length}`)
      expect(sample.length).toBe(60)
      expect(flagged.length).toBeGreaterThanOrEqual(19)
    },
  )
})
