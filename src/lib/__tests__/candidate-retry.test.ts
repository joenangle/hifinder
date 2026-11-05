import { describe, it, expect } from 'vitest'
import {
  MAX_RETRIES,
  RETRY_COOLDOWN_DAYS,
  isCoolingDown,
  isTransientFetchFailure,
  planRetry,
} from '../candidate-review/retry'
import type { PageResult } from '../candidate-review/fetch-page'

const page = (p: Partial<PageResult>): PageResult => ({ url: 'https://x.example', ok: false, status: null, text: '', ...p })
const now = new Date('2026-11-05T12:00:00Z')
const DAY = 86_400_000

describe('isTransientFetchFailure', () => {
  it.each([429, 500, 502, 503, 599])('status %s is transient', (status) => {
    expect(isTransientFetchFailure(page({ status }))).toBe(true)
  })
  it('a timeout or network error (ok false, null status) is transient', () => {
    expect(isTransientFetchFailure(page({ ok: false, status: null, error: 'timeout' }))).toBe(true)
  })
  it.each([400, 401, 403, 404, 410])('status %s is not transient', (status) => {
    expect(isTransientFetchFailure(page({ status }))).toBe(false)
  })
  it('null page and ok pages are not transient', () => {
    expect(isTransientFetchFailure(null)).toBe(false)
    expect(isTransientFetchFailure(page({ ok: true, status: 200 }))).toBe(false)
  })
})

describe('planRetry', () => {
  it('first failure retries with count 1', () => {
    const plan = planRetry(null, 'identity_fetch: 429', now)
    expect(plan).toEqual({
      action: 'retry',
      evidence: {
        pipeline_version: 'v1',
        stage: 'retry',
        retry_count: 1,
        last_retry_at: now.toISOString(),
        reason: 'identity_fetch: 429',
      },
    })
  })

  it('counts up from prior retry evidence and parks when the count would reach MAX_RETRIES', () => {
    let evidence: unknown = null
    const actions: string[] = []
    for (let i = 0; i < MAX_RETRIES; i++) {
      const plan = planRetry(evidence, 'r', now)
      actions.push(plan.action)
      if (plan.action === 'retry') evidence = plan.evidence
    }
    expect(MAX_RETRIES).toBe(3)
    expect(actions).toEqual(['retry', 'retry', 'park'])
  })

  it('ignores retry_count in evidence from other stages', () => {
    const plan = planRetry({ stage: 'ai', retry_count: 2 }, 'r', now)
    expect(plan.action === 'retry' && plan.evidence.retry_count).toBe(1)
  })
})

describe('isCoolingDown', () => {
  const ev = (ageDays: number) => ({
    pipeline_version: 'v1',
    stage: 'retry',
    retry_count: 1,
    last_retry_at: new Date(now.getTime() - ageDays * DAY).toISOString(),
    reason: 'r',
  })
  it('is skipped during cooldown and returned after', () => {
    expect(RETRY_COOLDOWN_DAYS).toBe(2)
    expect(isCoolingDown(ev(1), now)).toBe(true)
    expect(isCoolingDown(ev(2), now)).toBe(false)
    expect(isCoolingDown(ev(3), now)).toBe(false)
  })
  it('malformed or non-retry evidence is not cooling down', () => {
    expect(isCoolingDown(null, now)).toBe(false)
    expect(isCoolingDown('x', now)).toBe(false)
    expect(isCoolingDown({ stage: 'retry' }, now)).toBe(false)
    expect(isCoolingDown({ stage: 'retry', last_retry_at: 'garbage' }, now)).toBe(false)
    expect(isCoolingDown({ stage: 'rules', last_retry_at: now.toISOString() }, now)).toBe(false)
  })
})
