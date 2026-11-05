import { normalizeName, spacedName } from './normalize'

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

export function findExactDuplicate(
  brand: string,
  model: string,
  catalog: CatalogEntry[],
): CatalogEntry | null {
  const modelKey = normalizeName(model)
  if (!modelKey) return null // non-Latin or empty: nothing to compare on
  const key = normalizeName(brand) + modelKey
  return catalog.find((c) => normalizeName(c.brand) + normalizeName(c.name) === key) ?? null
}

const HTML_ENTITY = /&[a-z]+;|&#\d+;/i
// "w/" is left out: it usually adds an accessory ("C200 DAC/AMP w/Remote"), not a product.
const MULTI_PRODUCT = /\s\+\s|\s&(amp;)?\s|\band\b|\bwith\b|\bstack\b/i
// A/B where both sides are plain words of 3+ letters ("Magnius/Modius").
// Digits ("Bifrost 2/64") and pairs of category words ("DAC/Headphone Amp") are not two products.
const SLASH_PAIR = /(?<![a-z0-9])([a-z]{3,})\/([a-z]{3,})(?![a-z0-9])/gi
const CATEGORY_WORDS = ['dac', 'amp', 'headphone', 'headphones', 'preamp']
const LISTING_NOISE =
  /\b(price|sold|wts|wtb|shipped|shipping|obo|local|trade)\b|paypal|venmo|zelle|cashapp|repost|bnib|bnis|\b\d+[.,]\d{2}\b|[€£$]\s?\d/i
const DEVICE_NAME = /\b(xperia|iphone|galaxy|pixel|macbook|ipad)\b/i
const POWER_SUPPLY = /power supply|\bpsu\b/i
// A phone-like name is fine when the product is clearly audio gear.
const AUDIO_WORD = /\b(buds?\d*|earbuds?\d*|earphones?|headphones?|iems?|dap|player|dac|amp)\b/i

// A token mixing letters and digits ("K712", "LCD-2", "DS2"). Plain words don't count.
const MODEL_TOKEN = /(?<![a-z0-9-])(?=[a-z0-9-]*\d)(?=[a-z0-9-]*[a-z])[a-z0-9-]+(?![a-z0-9-])/i

// A comma list is several products when it has 3+ items, or 2+ items that
// each carry a model token. "LCD-2 Classic, Closed" is one product.
function isCommaList(model: string): boolean {
  const parts = model.split(',').map((s) => s.trim()).filter(Boolean)
  if (parts.length >= 3) return true
  return parts.length >= 2 && parts.filter((p) => MODEL_TOKEN.test(p)).length >= 2
}

function hasMultiProduct(model: string): boolean {
  if (MULTI_PRODUCT.test(model) || isCommaList(model)) return true
  const isCategoryWord = (w: string) => CATEGORY_WORDS.includes(w.toLowerCase())
  return [...model.matchAll(SLASH_PAIR)].some((m) => !isCategoryWord(m[1]) || !isCategoryWord(m[2]))
}

export function checkCandidateRules(
  c: { brand: string; model: string },
  catalog: CatalogEntry[],
): RuleResult {
  const reasons: string[] = []
  const raw = `${c.brand} ${c.model}`

  if (HTML_ENTITY.test(raw)) reasons.push('html-entity')
  if (hasMultiProduct(c.model)) reasons.push('multi-product')
  if (LISTING_NOISE.test(c.model)) reasons.push('listing-noise')
  if (POWER_SUPPLY.test(raw) || (DEVICE_NAME.test(raw) && !AUDIO_WORD.test(raw))) {
    reasons.push('not-audio')
  }

  const ownBrand = normalizeName(c.brand)
  const modelWords = spacedName(c.model)
  const seen = new Set<string>()
  for (const entry of catalog) {
    const norm = normalizeName(entry.brand)
    if (seen.has(norm)) continue
    seen.add(norm)
    if (norm.length < MIN_BRAND_LENGTH || GENERIC_BRAND_WORDS.includes(norm)) continue
    if (norm === ownBrand) continue
    const words = spacedName(entry.brand)
    // Only a leading or trailing brand ("HD6XX Sennheiser") counts; a brand
    // word mid-model ("Andromeda Final Edition") is usually part of the name.
    if (
      modelWords === words ||
      modelWords.startsWith(`${words} `) ||
      modelWords.endsWith(` ${words}`)
    ) {
      reasons.push(`other-brand:${norm}`)
      break
    }
  }

  const duplicateOf = findExactDuplicate(c.brand, c.model, catalog)
  if (duplicateOf) reasons.push('duplicate')
  // A model in a non-Latin script normalizes to "" but is not missing.
  const modelKey = normalizeName(c.model)
  const nonLatin = modelKey === '' && /[\p{L}\p{N}]/u.test(c.model)
  if (modelKey.length < 2 && !nonLatin) reasons.push('no-model')

  return { reasons, duplicateOf }
}
