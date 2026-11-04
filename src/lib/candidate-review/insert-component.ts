import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/types/supabase'

// No Next.js imports here: the candidate-review CLI (tsx) imports this module.

export type CandidateRow = Database['public']['Tables']['new_component_candidates']['Row']
export type ComponentRow = Database['public']['Tables']['components']['Row']
export type ComponentInsert = Database['public']['Tables']['components']['Insert']

/**
 * Maps a free-form AI spec `field` key to the `components` column it fills.
 * This is the only place that mapping lives. Fields not listed here go into
 * the `technical_specs` jsonb column.
 */
export const SPEC_COLUMN_MAP: Record<string, keyof ComponentInsert> = {
  impedance: 'impedance',
  driver_type: 'driver_type',
  msrp: 'price_new',
  sensitivity_db_mw: 'sensitivity_db_mw',
  sensitivity_db_v: 'sensitivity_db_v',
  manufacturer_url: 'manufacturer_url',
}

/**
 * Build the `components` row for an approved candidate. `overrides` are
 * applied last, so a reviewer (human or bot) can correct any field.
 */
export function buildComponentInsert(
  candidate: CandidateRow,
  overrides: Partial<ComponentInsert> = {}
): ComponentInsert {
  return {
    brand: candidate.brand,
    name: candidate.model,
    // Callers validate category is present (the column is NOT NULL on components)
    category: candidate.category as string,
    price_new: candidate.price_estimate_new,
    price_used_min: candidate.price_used_min,
    price_used_max: candidate.price_used_max,
    sound_signature: candidate.sound_signature,
    driver_type: candidate.driver_type,
    impedance: candidate.impedance,
    needs_amp: candidate.needs_amp,
    manufacturer_url: candidate.manufacturer_url,
    source: 'candidate_approval',
    // Expert data
    asr_sinad: candidate.asr_sinad,
    asr_review_url: candidate.asr_review_url,
    crin_rank: candidate.crin_rank,
    crin_tone: candidate.crin_tone,
    crin_tech: candidate.crin_tech,
    crin_value: candidate.crin_value,
    crin_signature: candidate.crin_signature,
    ...overrides,
  }
}

/** Insert the candidate as a component and return the new row. Throws the Supabase error. */
export async function insertComponentFromCandidate(
  client: SupabaseClient<Database>,
  candidate: CandidateRow,
  overrides: Partial<ComponentInsert> = {}
): Promise<ComponentRow> {
  const { data, error } = await client
    .from('components')
    .insert(buildComponentInsert(candidate, overrides))
    .select()
    .single()

  if (error) throw error
  return data
}

/**
 * Seed used-price bounds from observed listing prices, but only when the data
 * is trustworthy: both prices positive, at least 2 listings, and the spread at
 * most 2x. Otherwise leave both null.
 */
export function seedUsedPriceRange(
  c: Pick<CandidateRow, 'price_observed_min' | 'price_observed_max' | 'listing_count'>
): { price_used_min: number | null; price_used_max: number | null } {
  const { price_observed_min: min, price_observed_max: max, listing_count: n } = c
  if (
    min != null &&
    max != null &&
    min > 0 &&
    max > 0 &&
    (n ?? 0) >= 2 &&
    max <= 2 * min
  ) {
    return { price_used_min: min, price_used_max: max }
  }
  return { price_used_min: null, price_used_max: null }
}
