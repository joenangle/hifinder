import { describe, it, expect } from 'vitest'
import { parseToolEntry, shortlist, type ToolEntry } from '../fr/catalog'

const BRANDS = ['Moondrop', 'Kiwi', 'Kiwi Ears', 'Truthear', 'Hifiman', 'AKG']
const e = (full: string): ToolEntry => parseToolEntry(full, BRANDS, 'hangout-iem-5128')

describe('parseToolEntry', () => {
  it('takes the longest known brand prefix', () => {
    expect(e('Kiwi Ears Orchestra Lite')).toMatchObject({ brand: 'Kiwi Ears', model: 'Orchestra Lite', full: 'Kiwi Ears Orchestra Lite' })
  })
  it('falls back to the first word when no brand is known', () => {
    expect(e('Unknownco Thing 2')).toMatchObject({ brand: 'Unknownco', model: 'Thing 2' })
  })
})

describe('shortlist', () => {
  const entries = [
    e('Moondrop Blessing'),
    e('Moondrop Blessing 2 Dusk'),
    e('Moondrop Blessing 3'),
    e('Moondrop Blessing 2'),
    e('Moondrop Aria'),
    e('Truthear Aria'),
    e('Kiwi Ears Orchestra'),
  ]

  it('ranks an exact name first', () => {
    expect(shortlist({ brand: 'Moondrop', name: 'Blessing 2' }, entries)[0].full).toBe('Moondrop Blessing 2')
  })
  it('finds "Blessing 3" for "Blessing3"', () => {
    expect(shortlist({ brand: 'Moondrop', name: 'Blessing3' }, entries)[0].full).toBe('Moondrop Blessing 3')
  })
  it('never returns another brand', () => {
    const fulls = shortlist({ brand: 'Moondrop', name: 'Aria' }, entries).map((x) => x.full)
    expect(fulls).toContain('Moondrop Aria')
    expect(fulls).not.toContain('Truthear Aria')
  })
  it('matches brand spelling loosely (case, punctuation, collab prefixes)', () => {
    const hifi = [parseToolEntry('Hifiman Arya', BRANDS, 'hangout-cans'), parseToolEntry('AKG K7XX', BRANDS, 'hangout-cans')]
    expect(shortlist({ brand: 'HiFiMAN', name: 'Arya' }, hifi)[0].full).toBe('Hifiman Arya')
    expect(shortlist({ brand: 'Massdrop x AKG', name: 'K7XX' }, hifi)[0].full).toBe('AKG K7XX')
  })
  it('returns at most k entries, and nothing with no shared model token', () => {
    expect(shortlist({ brand: 'Moondrop', name: 'Blessing 2' }, entries, 2)).toHaveLength(2)
    expect(shortlist({ brand: 'Moondrop', name: 'Variations' }, entries)).toEqual([])
  })
})
