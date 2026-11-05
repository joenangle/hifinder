import { describe, it, expect } from 'vitest'
import {
  canonicalUnit,
  htmlToText,
  modelAppearsOnPage,
  valueAppearsOnPage,
  type SpecClaim,
} from '../candidate-review/value-check'

const claim = (c: Partial<SpecClaim> & Pick<SpecClaim, 'field' | 'value'>): SpecClaim => ({
  url: 'https://example.com/p',
  ...c,
})

describe('valueAppearsOnPage: prices', () => {
  it('rejects $399 against a page showing EUR 355', () => {
    expect(
      valueAppearsOnPage(
        claim({ field: 'msrp', value: 399, unit: 'USD' }),
        'Price: €355,00 incl. VAT',
      ),
    ).toBe(false)
  })

  it('accepts $399.00 for 399 USD', () => {
    expect(
      valueAppearsOnPage(claim({ field: 'msrp', value: 399, unit: 'USD' }), 'Now only $399.00 shipped'),
    ).toBe(true)
  })

  it('accepts 399,00 with a currency code', () => {
    expect(
      valueAppearsOnPage(claim({ field: 'price', value: 399, unit: 'EUR' }), 'Preis 399,00 EUR'),
    ).toBe(true)
  })

  it('accepts a thousands-separated price', () => {
    expect(
      valueAppearsOnPage(claim({ field: 'msrp', value: 1299, unit: 'EUR' }), 'Price €1,299.00'),
    ).toBe(true)
  })

  it('accepts the symbol on either side, within 3 characters', () => {
    const c = claim({ field: 'launch_price', value: 399, unit: 'USD' })
    expect(valueAppearsOnPage(c, '399 USD')).toBe(true)
    expect(valueAppearsOnPage(c, 'US$ 399')).toBe(true)
    expect(valueAppearsOnPage(c, '$    399')).toBe(false)
  })

  it('a bare $ counts only for USD', () => {
    expect(valueAppearsOnPage(claim({ field: 'msrp', value: 399, unit: 'CAD' }), 'Only $399')).toBe(false)
    expect(valueAppearsOnPage(claim({ field: 'msrp', value: 399, unit: 'CAD' }), 'Only C$399')).toBe(true)
    expect(valueAppearsOnPage(claim({ field: 'msrp', value: 399, unit: 'AUD' }), 'Only A$399')).toBe(true)
  })

  it('maps GBP and JPY symbols', () => {
    expect(valueAppearsOnPage(claim({ field: 'msrp', value: 250, unit: 'GBP' }), '£250')).toBe(true)
    expect(valueAppearsOnPage(claim({ field: 'msrp', value: 40000, unit: 'JPY' }), '¥40,000')).toBe(true)
    expect(valueAppearsOnPage(claim({ field: 'msrp', value: 250, unit: 'GBP' }), '$250')).toBe(false)
  })

  it('does not match a price inside a longer number', () => {
    expect(valueAppearsOnPage(claim({ field: 'msrp', value: 399, unit: 'USD' }), '$3990')).toBe(false)
    expect(valueAppearsOnPage(claim({ field: 'msrp', value: 399, unit: 'USD' }), '$1399')).toBe(false)
  })
})

describe('valueAppearsOnPage: unit values', () => {
  it('accepts 300 Ω and 300 ohms for impedance 300 ohm', () => {
    const c = claim({ field: 'impedance', value: 300, unit: 'ohm' })
    expect(valueAppearsOnPage(c, 'Impedance: 300 Ω')).toBe(true)
    expect(valueAppearsOnPage(c, 'Impedance: 300 ohms')).toBe(true)
  })

  it('does not match 300 inside 1300 Ω', () => {
    expect(
      valueAppearsOnPage(claim({ field: 'impedance', value: 300, unit: 'ohm' }), 'Impedance: 1300 Ω'),
    ).toBe(false)
  })

  it('does not match 300 inside SKU 30012 ohm-free text', () => {
    expect(
      valueAppearsOnPage(
        claim({ field: 'impedance', value: 300, unit: 'ohm' }),
        'SKU 30012 ohm-free cable',
      ),
    ).toBe(false)
  })

  it('does not match across a decimal point or a thousands comma', () => {
    const c = claim({ field: 'impedance', value: 300, unit: 'ohm' })
    expect(valueAppearsOnPage(c, '0.300 ohm')).toBe(false)
    expect(valueAppearsOnPage(c, '300.5 ohm')).toBe(false)
    expect(valueAppearsOnPage(c, '1,300 ohm')).toBe(false)
  })

  it('allows a trailing sentence period', () => {
    expect(valueAppearsOnPage(claim({ field: 'impedance', value: 300, unit: 'ohm' }), 'It is 300 ohm.')).toBe(true)
  })

  it('requires the unit nearby', () => {
    expect(valueAppearsOnPage(claim({ field: 'impedance', value: 300, unit: 'ohm' }), 'Model 300 is great')).toBe(false)
  })

  it('handles dB, mW, Hz and V', () => {
    expect(valueAppearsOnPage(claim({ field: 'sensitivity', value: 103, unit: 'dB' }), '103 dB/mW')).toBe(true)
    expect(valueAppearsOnPage(claim({ field: 'power_8ohm', value: 500, unit: 'mW' }), '500mW @ 32 ohm')).toBe(true)
    expect(valueAppearsOnPage(claim({ field: 'f_low', value: 20, unit: 'Hz' }), '20 Hz - 40 kHz')).toBe(true)
    expect(valueAppearsOnPage(claim({ field: 'f_high', value: 40, unit: 'kHz' }), '20 Hz - 40 kHz')).toBe(true)
    expect(valueAppearsOnPage(claim({ field: 'output', value: 4, unit: 'V' }), '4 V RMS')).toBe(true)
  })

  it('accepts decimals', () => {
    expect(valueAppearsOnPage(claim({ field: 'output', value: 2.5, unit: 'V' }), 'Output 2.5 V')).toBe(true)
  })
})

describe('valueAppearsOnPage: compound sensitivity units', () => {
  const ft1 = 'Impedance: 32Ω Sensitivity: 98dB/mW@1kHz 113dB/Vrms@1kHz'
  const s = (value: number, unit: string) => valueAppearsOnPage(claim({ field: 'sensitivity', value, unit }), ft1)

  it('verifies dB/mW and its dB SPL/mW synonym only on the dB/mW figure', () => {
    expect(s(98, 'dB/mW')).toBe(true)
    expect(s(98, 'dB SPL/mW')).toBe(true)
    expect(s(113, 'dB/mW')).toBe(false)
    expect(valueAppearsOnPage(claim({ field: 'sensitivity', value: 105, unit: 'dB/mW' }), '105 dB SPL/mW')).toBe(true)
  })

  it('verifies dB/V and dB/Vrms only on the dB/V figure', () => {
    expect(s(113, 'dB/V')).toBe(true)
    expect(s(113, 'dB/Vrms')).toBe(true)
    expect(s(98, 'dB/V')).toBe(false)
    expect(valueAppearsOnPage(claim({ field: 'sensitivity', value: 102, unit: 'dB/V' }), '102 dB/V at 1 kHz')).toBe(true)
  })
})

describe('canonicalUnit', () => {
  it.each([
    ['Ω', 'ohm'],
    ['\u2126', 'ohm'],
    ['Ohms', 'ohm'],
    [' dB SPL/mW ', 'db/mw'],
    ['dB  SPL/mW', 'db/mw'],
    ['dB/mW', 'db/mw'],
    ['dB/Vrms', 'db/v'],
    ['dB/V', 'db/v'],
    ['dB', 'db'],
  ])('%s -> %s', (unit, expected) => {
    expect(canonicalUnit(unit)).toBe(expected)
  })

  it('is null for a missing or blank unit', () => {
    expect(canonicalUnit(null)).toBeNull()
    expect(canonicalUnit(undefined)).toBeNull()
    expect(canonicalUnit('  ')).toBeNull()
  })
})

describe('valueAppearsOnPage: other types', () => {
  it('numbers without a unit match anywhere with digit boundaries', () => {
    const c = claim({ field: 'weight_g', value: 300 })
    expect(valueAppearsOnPage(c, 'Weighs 300 grams')).toBe(true)
    expect(valueAppearsOnPage(c, 'SKU 30012')).toBe(false)
    expect(valueAppearsOnPage(c, 'about 1300')).toBe(false)
  })

  it('strings match case-insensitively on normalized text', () => {
    const c = claim({ field: 'driver_type', value: 'Planar Magnetic' })
    expect(valueAppearsOnPage(c, 'Driver: planar-magnetic, 100mm')).toBe(true)
    expect(valueAppearsOnPage(c, 'Driver: dynamic')).toBe(false)
  })

  it('booleans are never verifiable', () => {
    expect(valueAppearsOnPage(claim({ field: 'wireless', value: true }), 'wireless bluetooth')).toBe(false)
    expect(valueAppearsOnPage(claim({ field: 'wireless', value: false }), 'wired only')).toBe(false)
  })
})

describe('modelAppearsOnPage', () => {
  it('matches across spacing differences', () => {
    expect(modelAppearsOnPage('HD 660 S2', 'Sennheiser HD 660S2 open-back')).toBe(true)
  })

  it('does not match a model that is a prefix of a longer number', () => {
    expect(modelAppearsOnPage('HD 66', 'Sennheiser HD 660S2')).toBe(false)
  })

  it('handles regex-special characters', () => {
    expect(modelAppearsOnPage('HE-1000se (V2)', 'HIFIMAN HE1000se V2')).toBe(true)
  })

  it('finds a later occurrence when the first is followed by a digit', () => {
    expect(modelAppearsOnPage('HD 66', 'HD 660S2 ... also the HD 66 classic')).toBe(true)
  })

  it('bot wall: a challenge page does not contain the model', () => {
    expect(modelAppearsOnPage('Bathys', 'Just a moment... Checking your browser')).toBe(false)
  })

  it('an empty model never matches', () => {
    expect(modelAppearsOnPage('', 'anything')).toBe(false)
  })
})

describe('htmlToText', () => {
  it('decodes &euro; and strips <script>', () => {
    const text = htmlToText('<p>Price &euro;355</p><script>var secret = 1;</script>')
    expect(text).toContain('€')
    expect(text).not.toContain('secret')
  })

  it('drops <style> and strips tags', () => {
    const text = htmlToText('<style>.a{color:red}</style><div>Hello <b>world</b></div>')
    expect(text).toBe('Hello world')
  })

  it('decodes named, decimal and hex entities', () => {
    expect(htmlToText('a&nbsp;b &amp; c &#8364; &#x20AC; &pound; &#36;')).toBe('a b & c € € £ $')
  })

  it('collapses whitespace', () => {
    expect(htmlToText('<p>a\n\n   b\t c</p>')).toBe('a b c')
  })

  it('does not choke on invalid numeric entities', () => {
    expect(() => htmlToText('&#99999999999; ok')).not.toThrow()
  })
})

describe('regression: neighboring units and currencies', () => {
  const ohm300 = claim({ field: 'impedance', value: 300, unit: 'ohm' })
  const usd = (v: number) => claim({ field: 'msrp', value: v, unit: 'USD' })
  const eur = (v: number) => claim({ field: 'msrp', value: v, unit: 'EUR' })

  it('units must follow the number', () => {
    expect(valueAppearsOnPage(ohm300, 'Spec: 32 ohm, 300 mW')).toBe(false)
    expect(valueAppearsOnPage(claim({ field: 'f_high', value: 40, unit: 'Hz' }), '20 Hz - 40 kHz')).toBe(false)
    expect(valueAppearsOnPage(ohm300, '300 Ω')).toBe(true)
    expect(valueAppearsOnPage(ohm300, '300 ohms')).toBe(true)
  })

  it('a currency symbol belonging to a neighboring number does not vouch', () => {
    expect(valueAppearsOnPage(usd(399), '€399 / $449')).toBe(false)
    expect(valueAppearsOnPage(usd(399), 'Price €399/$449')).toBe(false)
    expect(valueAppearsOnPage(eur(399), '$399 – €499')).toBe(false)
    expect(valueAppearsOnPage(usd(449), '€399 / $449')).toBe(true)
    expect(valueAppearsOnPage(eur(399), '399 EUR')).toBe(true)
    expect(valueAppearsOnPage(usd(399), '$399.00')).toBe(true)
  })

  it('thousands grouping is strict', () => {
    expect(valueAppearsOnPage(usd(399), '$0.399')).toBe(false)
    expect(valueAppearsOnPage(eur(1299), '€1,299.00')).toBe(true)
    expect(valueAppearsOnPage(eur(1299), '1.299,00 €')).toBe(true)
  })

  it('string claims match on word boundaries', () => {
    const s = (value: string) => claim({ field: 'driver_type', value })
    expect(valueAppearsOnPage(s('32'), 'model 1325')).toBe(false)
    expect(valueAppearsOnPage(s('open'), 'bottle opener')).toBe(false)
    expect(valueAppearsOnPage(s('dynamic'), 'Dynamic driver')).toBe(true)
    expect(valueAppearsOnPage(s('planar magnetic'), 'Planar-Magnetic')).toBe(true)
  })

  it('htmlToText decodes Omega, dashes and thin space', () => {
    expect(valueAppearsOnPage(ohm300, htmlToText('<td>300&nbsp;&Omega;</td>'))).toBe(true)
    expect(htmlToText('&ohm;&ndash;&mdash;a&thinsp;b')).toBe('Ω–—a b')
  })
})

describe('modelAppearsOnPage: left boundary', () => {
  it('does not match inside a longer token', () => {
    expect(modelAppearsOnPage('K7', 'Fiio AK7 player')).toBe(false)
  })
  it('matches a standalone model', () => {
    expect(modelAppearsOnPage('K7', 'FiiO K7 DAC')).toBe(true)
    expect(modelAppearsOnPage('K7', 'fiio-k7 dac')).toBe(true)
  })
})

describe('valueAppearsOnPage: numeric strings follow the number path', () => {
  const page = 'Impedance: 32Ω Sensitivity: 113dB/Vrms@1kHz Weight: 340g'
  it.each([
    ['impedance', '113', 'Ω'],
    ['sensitivity_db_mw', '113', 'dB/mW'],
    ['impedance', ' 113 ', 'Ω'],
    ['msrp', '340', 'USD'],
  ])('%s "%s" %s does not verify', (field, value, unit) => {
    expect(valueAppearsOnPage(claim({ field, value, unit }), page)).toBe(false)
  })
  it('a supported numeric string verifies like the number', () => {
    expect(valueAppearsOnPage(claim({ field: 'impedance', value: '32', unit: 'Ω' }), page)).toBe(true)
  })
  it('non-numeric strings keep the word path', () => {
    expect(valueAppearsOnPage(claim({ field: 'weight', value: 'Imped' }), page)).toBe(false)
    expect(valueAppearsOnPage(claim({ field: 'impedance', value: 'Impedance' }), page)).toBe(true)
  })
})
