/**
 * Crinacle graph-tool catalog entries and the candidate shortlist handed to the
 * fr-matcher agent (docs/superpowers/plans/2026-12-04-fr-finder-agent-ladder.md B1).
 *
 * The shortlist only generates candidates. It never decides a match: the old
 * scraper's substring "fuzzy match" is what linked "Blessing" to "Blessing 2".
 */
import type { FrSource } from './curve'

export interface ToolEntry {
  source: FrSource
  full: string
  brand: string
  model: string
}

/** Longest known brand that prefixes the name; otherwise the first word. */
export function parseToolEntry(full: string, knownBrands: string[], source: FrSource): ToolEntry {
  const name = full.trim()
  const brand = [...knownBrands].sort((a, b) => b.length - a.length).find((b) => name.startsWith(b + ' '))
  if (brand) return { source, full: name, brand, model: name.slice(brand.length + 1).trim() }
  const [first, ...rest] = name.split(/\s+/)
  return { source, full: name, brand: first, model: rest.join(' ') }
}

/** Lowercase alphanumeric tokens, split at letter/digit boundaries ("Blessing3" → blessing, 3). */
function tokens(s: string): string[] {
  return s
    .normalize('NFKD')
    .toLowerCase()
    .replace(/([a-z])(\d)/g, '$1 $2')
    .replace(/(\d)([a-z])/g, '$1 $2')
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
}

const startsWithTokens = (a: string[], b: string[]) => b.length > 0 && b.every((t, i) => a[i] === t)

/**
 * Same brand if one side's words start with the other's, per collab part
 * ("Massdrop x AKG" ~ "AKG", "Tin HiFi" ~ "Tin"). Whole-word prefixes only, so
 * "64 Audio" and "Audio-Technica" (sharing just "audio") never match.
 */
function sameBrand(productBrand: string, entryBrand: string): boolean {
  const e = tokens(entryBrand)
  return productBrand
    .split(/\s+x\s+/i)
    .map(tokens)
    .some((p) => startsWithTokens(p, e) || startsWithTokens(e, p))
}

/** Dice overlap of model tokens; an exact compact match scores 2 so it always ranks first. */
function modelScore(productModel: string[], entryModel: string[]): number {
  if (productModel.join('') === entryModel.join('')) return 2
  const pool = [...entryModel]
  let shared = 0
  for (const t of productModel) {
    const i = pool.indexOf(t)
    if (i >= 0) {
      shared++
      pool.splice(i, 1)
    }
  }
  return (2 * shared) / (productModel.length + entryModel.length)
}

/** Up to k same-brand entries sharing at least one model token, best first. */
export function shortlist(product: { brand: string; name: string }, entries: ToolEntry[], k = 5): ToolEntry[] {
  const brandTokens = new Set(tokens(product.brand))
  // Catalog names sometimes repeat the brand ("ThieAudio Legacy 5"); drop it.
  const model = tokens(product.name).filter((t) => !brandTokens.has(t))
  return entries
    .filter((e) => sameBrand(product.brand, e.brand))
    .map((e) => ({ e, score: modelScore(model, tokens(e.model)) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.e.full.localeCompare(b.e.full))
    .slice(0, k)
    .map((x) => x.e)
}
