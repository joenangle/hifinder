import { normalizeCategory } from '../component-categories'
import type { VerifiedSpec } from './gate'
import {
  SPEC_COLUMN_MAP,
  seedUsedPriceRange,
  type CandidateRow,
  type ComponentInsert,
} from './insert-component'
import type { AiVerdict } from './verdict'

// No Next.js imports here: the candidate-review CLI (tsx) imports this module.

/** Columns that hold numbers. A spec value must parse as a finite number to land here. */
const NUMERIC_COLUMNS: readonly (keyof ComponentInsert)[] = [
  'impedance',
  'price_new',
  'sensitivity_db_mw',
  'sensitivity_db_v',
]

function toFiniteNumber(value: string | number | boolean): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(value)) return Number(value)
  return null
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
): Partial<ComponentInsert> {
  const category = normalizeCategory(ai.category)
  if (!category) throw new Error(`cannot approve ${candidate.id}: category ${ai.category} is invalid`)

  const overrides: Partial<ComponentInsert> = {
    brand: ai.brand,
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

  for (const spec of specs) {
    if (!spec.verified) continue
    const column = Object.hasOwn(SPEC_COLUMN_MAP, spec.field) ? SPEC_COLUMN_MAP[spec.field] : undefined
    // manufacturer_url comes only from the trusted identity page, below.
    // A price only lands in price_new when it is stated in USD.
    const usdOnly = spec.field === 'msrp' && !(typeof spec.unit === 'string' && spec.unit.trim().toUpperCase() === 'USD')
    if (column && column !== 'manufacturer_url' && !usdOnly) {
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
