import { describe, it, expect } from 'vitest'
import { normalizeName, isExactNameMatch } from '../fr/names'

describe('normalizeName', () => {
  it('ignores case, punctuation and spacing', () => {
    expect(normalizeName('LCD-2 Closed Back')).toBe(normalizeName('lcd 2 closed-back'))
  })
})

describe('isExactNameMatch', () => {
  const comp = (brand: string, name: string) => ({ brand, name })

  it('matches the file name to the component name', () => {
    expect(isExactNameMatch({ name: 'Blessing 2', file: 'Moondrop_Blessing_2.json' }, comp('Moondrop', 'Blessing 2'))).toBe(true)
  })
  it('matches when the file name includes the brand', () => {
    expect(isExactNameMatch({ name: 'Moondrop Aria', file: 'x.json' }, comp('Moondrop', 'Aria'))).toBe(true)
  })
  it('matches on the file stem when the display name is short', () => {
    expect(isExactNameMatch({ name: 'MK801', file: '1MORE_MK801.json' }, comp('1MORE', 'MK801'))).toBe(true)
  })
  it('rejects a different product with a shared prefix', () => {
    expect(isExactNameMatch({ name: 'Blessing', file: 'Moondrop_Blessing__Original_.json' }, comp('Moondrop', 'Blessing 2'))).toBe(false)
  })
  it('rejects a variant suffix', () => {
    expect(isExactNameMatch({ name: 'SA5000 (AliEx pads)', file: 'Sony_MDR_SA5000__AliExpress_replacement_pads_.json' }, comp('Sony', 'MDR-SA5000'))).toBe(false)
  })
  it('rejects a near-miss plural (left for human review, never guessed)', () => {
    expect(isExactNameMatch({ name: '99 Classic', file: 'Meze_99_Classic.json' }, comp('Meze', '99 Classics'))).toBe(false)
  })
})
