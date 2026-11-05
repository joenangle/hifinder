import { normalizeCategory } from '../component-categories'
import type { SpecClaim } from './value-check'

export const VERDICTS = ['approve', 'merge', 'reject', 'needs_research'] as const
export type Verdict = (typeof VERDICTS)[number]

export type AiVerdict = {
  verdict: Verdict
  brand: string
  model: string
  category: string | null
  category_clear: boolean
  merge_component_id: string | null
  identity_url: string | null
  specs: SpecClaim[]
  conflicts: string[]
  reason: string
}

export type ParseResult = { ok: true; verdict: AiVerdict } | { ok: false; error: string }

const fail = (error: string): ParseResult => ({ ok: false, error })

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function parseSpec(raw: unknown, i: number): SpecClaim | string {
  if (!isRecord(raw)) return `specs[${i}] is not an object`
  const { field, value, unit, url } = raw
  if (typeof field !== 'string' || !field) return `specs[${i}].field must be a non-empty string`
  if (typeof url !== 'string' || !url) return `specs[${i}].url must be a non-empty string`
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
    return `specs[${i}].value must be a string, number, or boolean`
  }
  if (unit !== undefined && unit !== null && typeof unit !== 'string') {
    return `specs[${i}].unit must be a string or null`
  }
  return { field, value, unit: unit ?? null, url }
}

/** The `apply` stdout line for unparseable AI output: `invalid <id> <error>`, always one line. */
export function invalidVerdictLine(candidateId: string, error: string): string {
  return `invalid ${candidateId} ${error.replace(/\s+/g, ' ').trim()}`
}

/**
 * Parse the verifier's JSON verdict. Takes the first `{` to the last `}` of the
 * raw text, validates every field by hand, and never throws.
 */
export function parseAiVerdict(raw: string): ParseResult {
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start === -1 || end <= start) return fail('no JSON object found in AI output')

  let data: unknown
  try {
    data = JSON.parse(raw.slice(start, end + 1))
  } catch (e) {
    return fail(`AI output is not valid JSON: ${e instanceof Error ? e.message : String(e)}`)
  }
  if (!isRecord(data)) return fail('AI output is not a JSON object')

  const verdict = data.verdict
  if (typeof verdict !== 'string' || !(VERDICTS as readonly string[]).includes(verdict)) {
    return fail(`unknown verdict: ${JSON.stringify(verdict)}`)
  }

  for (const key of ['brand', 'model'] as const) {
    if (typeof data[key] !== 'string' || !data[key].trim()) return fail(`${key} must be a non-empty string`)
  }
  if (typeof data.reason !== 'string') return fail('reason must be a string')
  if (typeof data.category_clear !== 'boolean') return fail('category_clear must be a boolean')

  for (const key of ['category', 'merge_component_id', 'identity_url'] as const) {
    if (!(key in data)) return fail(`missing required key: ${key}`)
    const v = data[key]
    if (v !== null && typeof v !== 'string') return fail(`${key} must be a string or null`)
  }

  if (!Array.isArray(data.specs)) return fail('specs must be an array')
  const specs: SpecClaim[] = []
  for (let i = 0; i < data.specs.length; i++) {
    const spec = parseSpec(data.specs[i], i)
    if (typeof spec === 'string') return fail(spec)
    specs.push(spec)
  }

  if (!Array.isArray(data.conflicts) || !data.conflicts.every((c) => typeof c === 'string')) {
    return fail('conflicts must be an array of strings')
  }

  return {
    ok: true,
    verdict: {
      verdict: verdict as Verdict,
      brand: data.brand as string,
      model: data.model as string,
      // Unrecognized strings become null; the gate fails those as category_invalid.
      category: normalizeCategory(data.category as string | null),
      category_clear: data.category_clear,
      merge_component_id: data.merge_component_id as string | null,
      identity_url: data.identity_url as string | null,
      specs,
      conflicts: data.conflicts as string[],
      reason: data.reason as string,
    },
  }
}
