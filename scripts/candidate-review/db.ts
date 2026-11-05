import type { Json } from '@/types/supabase'
import '../eval/load-env' // MUST be first: loads .env.local before the client reads env
import { createClient } from '@supabase/supabase-js'
import type { Database } from '@/types/supabase'
import type { CatalogEntry } from '@/lib/candidate-review/rules'
import type { CandidateRow } from '@/lib/candidate-review/insert-component'

export type CandidatePatch = Database['public']['Tables']['new_component_candidates']['Update']

const PAGE = 1000

let cached: ReturnType<typeof createClient<Database>> | null = null

/** Service-role client built from env, same variables as src/lib/supabase-server.ts. */
export function getClient() {
  if (cached) return cached
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) throw new Error('NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set')
  cached = createClient<Database>(url, key, { auth: { persistSession: false } })
  return cached
}

/** Every component as a CatalogEntry (paged past the 1000-row API default). */
export async function loadCatalog(): Promise<CatalogEntry[]> {
  const db = getClient()
  const rows: CatalogEntry[] = []
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await db
      .from('components')
      .select('id, brand, name, category, manufacturer_url')
      .order('id')
      .range(from, from + PAGE - 1)
    if (error) throw error
    rows.push(...data)
    if (data.length < PAGE) return rows
  }
}

/** Pending candidates, oldest first. No limit returns all of them. */
export async function listPending(limit?: number): Promise<CandidateRow[]> {
  const db = getClient()
  const rows: CandidateRow[] = []
  for (let from = 0; ; from += PAGE) {
    const size = limit === undefined ? PAGE : Math.min(PAGE, limit - rows.length)
    if (size <= 0) return rows
    const { data, error } = await db
      .from('new_component_candidates')
      .select('*')
      .eq('status', 'pending')
      .order('created_at', { ascending: true, nullsFirst: true })
      .order('id')
      .range(from, from + size - 1)
    if (error) throw error
    rows.push(...data)
    if (data.length < size) return rows
  }
}

export async function getCandidate(id: string): Promise<CandidateRow | null> {
  const { data, error } = await getClient()
    .from('new_component_candidates')
    .select('*')
    .eq('id', id)
    .maybeSingle()
  if (error) throw error
  return data
}

/**
 * Conditional verdict write: only a row still `pending` is updated.
 * Returns false when no row matched (someone else decided it first).
 */
export async function writeVerdict(id: string, patch: CandidatePatch): Promise<boolean> {
  const { data, error } = await getClient()
    .from('new_component_candidates')
    .update(patch)
    .eq('id', id)
    .eq('status', 'pending')
    .select('id')
  if (error) throw error
  return data.length > 0
}

/**
 * Transient-failure retry: updates ONLY review_evidence, and only on a row still
 * `pending`. Status, reviewed_at and reviewed_by stay untouched. False when no row matched.
 */
export async function writeRetry(id: string, evidence: Json): Promise<boolean> {
  const { data, error } = await getClient()
    .from('new_component_candidates')
    .update({ review_evidence: evidence })
    .eq('id', id)
    .eq('status', 'pending')
    .select('id')
  if (error) throw error
  return data.length > 0
}
