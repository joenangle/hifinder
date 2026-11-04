import { normalizeName } from './normalize'

export type CatalogEntry = {
  id: string
  brand: string
  name: string
  category: string
  manufacturer_url: string | null
}

export type RuleResult = { reasons: string[]; duplicateOf: CatalogEntry | null }

/** Brand names too generic to be evidence of "another brand" inside a model. */
export const GENERIC_BRAND_WORDS = [
  'audio',
  'acoustics',
  'acoustic',
  'sound',
  'labs',
  'lab',
  'digital',
  'electronics',
  'design',
  'hifi',
  'pro',
]

const MIN_BRAND_LENGTH = 3

/** Like normalizeName, but keeps word boundaries (single spaces) for \b matching. */
function spaced(s: string): string {
  return s
    .toLowerCase()
    .replace(/&amp;/g, '&')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

export function findExactDuplicate(
  brand: string,
  model: string,
  catalog: CatalogEntry[],
): CatalogEntry | null {
  const key = normalizeName(brand) + normalizeName(model)
  return catalog.find((c) => normalizeName(c.brand) + normalizeName(c.name) === key) ?? null
}

const HTML_ENTITY = /&[a-z]+;|&#\d+;/i
const MULTI_PRODUCT =
  /,|\s\+\s|\s&(amp;)?\s|\band\b|\bw\/|\bwith\b|[a-z0-9]\/[a-z0-9]|\bstack\b/i
const LISTING_NOISE =
  /\b(price|sold|wts|wtb|shipped|shipping|obo|local|trade)\b|paypal|venmo|zelle|cashapp|repost|bnib|bnis|\b\d+[.,]\d{2}\b|[€£$]\s?\d/i
const NOT_AUDIO =
  /\b\d+\s?(gb|tb)\b|\b(xperia|iphone|galaxy|pixel|macbook|ipad)\b|power supply|\bpsu\b/i

export function checkCandidateRules(
  c: { brand: string; model: string },
  catalog: CatalogEntry[],
): RuleResult {
  const reasons: string[] = []
  const raw = `${c.brand} ${c.model}`

  if (HTML_ENTITY.test(raw)) reasons.push('html-entity')
  if (MULTI_PRODUCT.test(c.model)) reasons.push('multi-product')
  if (LISTING_NOISE.test(c.model)) reasons.push('listing-noise')
  if (NOT_AUDIO.test(raw)) reasons.push('not-audio')

  const ownBrand = normalizeName(c.brand)
  const modelWords = spaced(c.model)
  const seen = new Set<string>()
  for (const entry of catalog) {
    const norm = normalizeName(entry.brand)
    if (seen.has(norm)) continue
    seen.add(norm)
    if (norm.length < MIN_BRAND_LENGTH || GENERIC_BRAND_WORDS.includes(norm)) continue
    if (norm === ownBrand) continue
    const words = spaced(entry.brand).replace(/[^a-z0-9 ]/g, '')
    if (new RegExp(`\\b${words}\\b`).test(modelWords)) {
      reasons.push(`other-brand:${norm}`)
      break
    }
  }

  const duplicateOf = findExactDuplicate(c.brand, c.model, catalog)
  if (duplicateOf) reasons.push('duplicate')
  if (normalizeName(c.model).length < 2) reasons.push('no-model')

  return { reasons, duplicateOf }
}
