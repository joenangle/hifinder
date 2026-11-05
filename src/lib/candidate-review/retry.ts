import type { PageResult } from './fetch-page'

/** A candidate parks (needs_research) once this many transient failures have happened. */
export const MAX_RETRIES = 3
/** A retried candidate is left out of `next` for this long. */
export const RETRY_COOLDOWN_DAYS = 2

const DAY_MS = 24 * 60 * 60 * 1000

/** Rate limit, server error, or no response at all (timeout / network): worth trying again later. */
export function isTransientFetchFailure(page: PageResult | null): boolean {
  if (!page || page.ok) return false
  if (page.status === null) return true
  return page.status === 429 || page.status >= 500
}

export type RetryEvidence = {
  pipeline_version: 'v1'
  stage: 'retry'
  retry_count: number
  last_retry_at: string
  reason: string
}

export type RetryPlan = { action: 'retry'; evidence: RetryEvidence } | { action: 'park' }

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null

/** Retry again, or park once this failure would be the MAX_RETRIES-th. */
export function planRetry(evidence: unknown, reason: string, now: Date): RetryPlan {
  const e = asRecord(evidence)
  const prior = e?.stage === 'retry' && typeof e.retry_count === 'number' && Number.isFinite(e.retry_count) ? e.retry_count : 0
  const n = prior + 1
  if (n >= MAX_RETRIES) return { action: 'park' }
  return {
    action: 'retry',
    evidence: { pipeline_version: 'v1', stage: 'retry', retry_count: n, last_retry_at: now.toISOString(), reason },
  }
}

/** True while a retried candidate is inside its cooldown window. */
export function isCoolingDown(evidence: unknown, now: Date): boolean {
  const e = asRecord(evidence)
  if (e?.stage !== 'retry' || typeof e.last_retry_at !== 'string') return false
  const at = Date.parse(e.last_retry_at)
  if (Number.isNaN(at)) return false
  return now.getTime() - at < RETRY_COOLDOWN_DAYS * DAY_MS
}
