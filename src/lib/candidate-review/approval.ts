import { normalizeCategory } from '../component-categories'
import type { VerifiedSpec } from './gate'
import { normalizeName } from './normalize'
import {
  SPEC_COLUMN_MAP,
  seedUsedPriceRange,
  type CandidateRow,
  type ComponentInsert,
} from './insert-component'
import type { AiVerdict } from './verdict'
import { canonicalUnit, NUMERIC_STRING } from './value-check'

// No Next.js imports here: the candidate-review CLI (tsx) imports this module.

/** Columns that hold numbers. A spec value must parse as a finite number to land here. */
const NUMERIC_COLUMNS: readonly (keyof ComponentInsert)[] = [
  'impedance',
  'price_new',
  'sensitivity_db_mw',
  'sensitivity_db_v',
]

/**
 * The canonical unit (`canonicalUnit`) a spec must carry to fill a measurement
 * column. A verified spec's unit followed the number on the page, so this ties
 * the number to what the column means: "113 dB/Vrms" never becomes an impedance,
 * and a bare "dB" never fills either sensitivity column. price_new has its own
 * USD rule below.
 */
const COLUMN_UNITS: Partial<Record<keyof ComponentInsert, string>> = {
  impedance: 'ohm',
  sensitivity_db_mw: 'db/mw',
  sensitivity_db_v: 'db/v',
}

/** URL identity for "same page": hash dropped, trailing slashes ignored. */
function pageKey(url: string): string | null {
  try {
    const u = new URL(url)
    u.hash = ''
    u.pathname = u.pathname.replace(/\/+$/, '') || '/'
    return u.toString()
  } catch {
    return null
  }
}

function toFiniteNumber(value: string | number | boolean): number | null {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null
  if (typeof value === 'string' && NUMERIC_STRING.test(value.trim())) return Number(value.trim())
  return null
}

/** The catalog's commonest spelling of `brand`, or `brand` itself if the catalog has none. */
function catalogSpelling(brand: string, catalogBrands: readonly string[]): string {
  const key = normalizeName(brand)
  const counts = new Map<string, number>()
  for (const b of catalogBrands) {
    if (normalizeName(b) === key) counts.set(b, (counts.get(b) ?? 0) + 1)
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? brand
}

/**
 * Overrides for `insertComponentFromCandidate` when the bot approves a candidate.
 *
 * `buildComponentInsert` copies several candidate fields that nothing has
 * verified (scraped guesses, hand-entered expert data). Those are nulled here
 * and refilled only from specs the gate verified against a trusted page.
 */
export function buildApprovalOverrides(
  candidate: CandidateRow,
  ai: AiVerdict,
  specs: VerifiedSpec[],
  identityHostKind: 'manufacturer' | 'reference' | null,
  catalogBrands: readonly string[] = [],
): Partial<ComponentInsert> {
  const category = normalizeCategory(ai.category)
  if (!category) throw new Error(`cannot approve ${candidate.id}: category ${ai.category} is invalid`)

  const overrides: Partial<ComponentInsert> = {
    brand: catalogSpelling(ai.brand, catalogBrands),
    name: ai.model,
    category,
    source: 'candidate_review_bot',
    ...seedUsedPriceRange(candidate),
    // Candidate-copied fields: unverified unless a spec below says otherwise.
    impedance: null,
    driver_type: null,
    needs_amp: null,
    sound_signature: null,
    price_new: null,
    asr_sinad: null,
    asr_review_url: null,
    crin_rank: null,
    crin_tone: null,
    crin_tech: null,
    crin_value: null,
    crin_signature: null,
    manufacturer_url: null,
  }

  const assigned = new Set<string>()
  const technical: Record<string, { value: string | number | boolean; unit: string | null; url: string }> = {}
  const target = overrides as Record<string, unknown>
  const identityKey = ai.identity_url ? pageKey(ai.identity_url) : null

  for (const spec of specs) {
    if (!spec.verified) continue
    const column = Object.hasOwn(SPEC_COLUMN_MAP, spec.field) ? SPEC_COLUMN_MAP[spec.field] : undefined
    // Columns come only from the identity page itself: manufacturer site menus name
    // sibling models on every page, so another page "naming the model" is weak.
    const fromIdentityPage = identityKey !== null && pageKey(spec.url) === identityKey
    // manufacturer_url comes only from the trusted identity page, below.
    // A price only lands in price_new when it is stated in USD.
    const usdOnly = spec.field === 'msrp' && !(typeof spec.unit === 'string' && spec.unit.trim().toUpperCase() === 'USD')
    const requiredUnit = column ? COLUMN_UNITS[column] : undefined
    const unitFits = requiredUnit === undefined || canonicalUnit(spec.unit) === requiredUnit
    if (column && column !== 'manufacturer_url' && fromIdentityPage && !usdOnly && unitFits) {
      if (assigned.has(column)) continue
      if (NUMERIC_COLUMNS.includes(column)) {
        const n = toFiniteNumber(spec.value)
        if (n !== null) {
          target[column] = n
          assigned.add(column)
          continue
        }
        // Not a usable number: keep the claim rather than lose it.
      } else {
        target[column] = String(spec.value)
        assigned.add(column)
        continue
      }
    }
    if (!Object.hasOwn(technical, spec.field)) {
      technical[spec.field] = { value: spec.value, unit: spec.unit ?? null, url: spec.url }
    }
  }

  if (Object.keys(technical).length > 0) overrides.technical_specs = technical
  if (identityHostKind === 'manufacturer' && ai.identity_url) {
    overrides.manufacturer_url = ai.identity_url
  }

  return overrides
}
