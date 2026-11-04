import { describe, it, expect } from 'vitest'
import { buildDigest } from '../candidate-review/digest'
import type { CandidateRow } from '../candidate-review/insert-component'

function row(id: string, over: Partial<CandidateRow> = {}, evidence: unknown = null): CandidateRow {
  return {
    id,
    brand: 'Sennheiser',
    model: `HD ${id}`,
    category: 'cans',
    status: 'approved',
    review_notes: `candidate-review-bot v1: approved → component c-${id}`,
    review_evidence: evidence,
    ...over,
  } as unknown as CandidateRow
}

const evidence = (url: string, specs: unknown[] = []) => ({
  pipeline_version: 'v1',
  stage: 'ai',
  ai: { verdict: 'approve' },
  identity: { url, ok: true, status: 200, model_found: true },
  specs,
  gate: { status: 'approved', failed: [] },
})

const counts = { approved: 3, rejected: 2 }

describe('buildDigest', () => {
  it('subject includes counts', () => {
    const d = buildDigest({
      approved: [row('1'), row('2'), row('3')],
      overridden: [row('4', { status: 'needs_research' })],
      counts,
      days: 7,
    })
    expect(d.subject).toBe('Catalog review: 3 approved, 1 overridden (7 days)')
  })

  it('empty week still produces a digest saying 0 approvals', () => {
    const d = buildDigest({ approved: [], overridden: [], counts: {}, days: 7 })
    expect(d.subject).toBe('Catalog review: 0 approved, 0 overridden (7 days)')
    expect(d.text).toContain('0 approvals')
    expect(d.html).toContain('0 approvals')
  })

  it('samples at most 5 approvals', () => {
    const approved = Array.from({ length: 12 }, (_, i) => row(String(i), { model: `M${i}` }))
    const d = buildDigest({ approved, overridden: [], counts: { approved: 12 }, days: 7, sample: (rows, n) => rows.slice(0, n) })
    expect(d.text).toContain('M0')
    expect(d.text).toContain('M4')
    expect(d.text).not.toContain('M5')
  })

  it('default sampler caps at 5', () => {
    const approved = Array.from({ length: 12 }, (_, i) => row(String(i), { model: `Mod${i}x` }))
    const d = buildDigest({ approved, overridden: [], counts: { approved: 12 }, days: 7 })
    expect((d.text.match(/Mod\d+x/g) ?? []).length).toBe(5)
  })

  it('each approval line shows brand, model, category and identity URL from review_evidence', () => {
    const r = row('1', { brand: 'Fiio', model: 'FT3', category: 'cans' }, evidence('https://www.fiio.com/ft3', [
      { field: 'impedance', value: 32, unit: 'ohm', url: 'https://www.fiio.com/ft3', verified: true },
      { field: 'msrp', value: 99, unit: 'USD', url: 'https://www.fiio.com/ft3', verified: false },
    ]))
    const d = buildDigest({ approved: [r], overridden: [], counts, days: 7, sample: (rows) => rows })
    expect(d.text).toContain('Fiio FT3')
    expect(d.text).toContain('cans')
    expect(d.text).toContain('https://www.fiio.com/ft3')
    expect(d.text).toContain('impedance=32 ohm')
    expect(d.text).not.toContain('msrp')
    expect(d.html).toContain('href="https://www.fiio.com/ft3"')
  })

  it('prefers the AI brand and model from evidence', () => {
    const ev = { ...evidence('https://x.example/a'), ai: { verdict: 'approve', brand: 'FiiO', model: 'FT3 Pro' } }
    const d = buildDigest({ approved: [row('1', { brand: 'fiio', model: 'ft3' }, ev)], overridden: [], counts, days: 7, sample: (r) => r })
    expect(d.text).toContain('FiiO FT3 Pro')
  })

  it('lists overridden rows with status and notes', () => {
    const r = row('9', { status: 'needs_research', review_notes: 'bot: needs_research (identity_not_on_page)' })
    const d = buildDigest({ approved: [], overridden: [r], counts: { needs_research: 1 }, days: 7 })
    expect(d.text).toContain('needs_research')
    expect(d.text).toContain('identity_not_on_page')
  })

  it('html escapes model names', () => {
    const r = row('1', { model: '<script>alert(1)</script>' }, evidence('https://x.example/?a=1&b="2"'))
    const d = buildDigest({ approved: [r], overridden: [r], counts, days: 7, sample: (rows) => rows })
    expect(d.html).not.toContain('<script>')
    expect(d.html).toContain('&lt;script&gt;')
    expect(d.html).toContain('&amp;b=&quot;2&quot;')
  })

  it('does not link non-http URLs', () => {
    const r = row('1', {}, evidence('javascript:alert(1)'))
    const d = buildDigest({ approved: [r], overridden: [], counts, days: 7, sample: (rows) => rows })
    expect(d.html).not.toContain('href=')
  })
})
