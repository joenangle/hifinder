import type { CandidateRow } from './insert-component'

// No Next.js imports here: the candidate-review CLI (tsx) imports this module.

export const SAMPLE_SIZE = 5

export type DigestInput = {
  approved: CandidateRow[]
  overridden: CandidateRow[]
  counts: Record<string, number>
  days: number
  /** Injectable for tests; defaults to a random sample. */
  sample?: (rows: CandidateRow[], n: number) => CandidateRow[]
}

type Spec = { field: string; value: string; unit: string | null }
type Line = {
  title: string
  category: string
  url: string | null
  specs: Spec[]
  status: string
  notes: string
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null)

function randomSample(rows: CandidateRow[], n: number): CandidateRow[] {
  const copy = [...rows]
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[copy[i], copy[j]] = [copy[j], copy[i]]
  }
  return copy.slice(0, n)
}

function toLine(row: CandidateRow): Line {
  const ev = isObj(row.review_evidence) ? row.review_evidence : {}
  const ai = isObj(ev.ai) ? ev.ai : {}
  const identity = isObj(ev.identity) ? ev.identity : {}
  const brand = str(ai.brand) ?? row.brand
  const model = str(ai.model) ?? row.model
  const specs: Spec[] = []
  for (const s of Array.isArray(ev.specs) ? (ev.specs as unknown[]) : []) {
    if (!isObj(s) || s.verified !== true || typeof s.field !== 'string') continue
    specs.push({ field: s.field, value: String(s.value ?? ''), unit: str(s.unit) })
  }
  return {
    title: `${brand} ${model}`,
    category: row.category ?? '',
    url: str(identity.url),
    specs,
    status: row.status ?? '',
    notes: row.review_notes ?? '',
  }
}

const specText = (s: Spec) => `${s.field}=${s.value}${s.unit ? ` ${s.unit}` : ''}`

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')

const isHttp = (url: string) => /^https?:\/\//i.test(url)

export function buildDigest(input: DigestInput): { subject: string; text: string; html: string } {
  const { approved, overridden, counts, days } = input
  const sampled = (input.sample ?? randomSample)(approved, SAMPLE_SIZE).slice(0, SAMPLE_SIZE).map(toLine)
  const over = overridden.map(toLine)

  const subject = `Catalog review: ${approved.length} approved, ${overridden.length} overridden (${days} days)`
  const countsText = Object.keys(counts).length
    ? Object.entries(counts).sort().map(([k, v]) => `${k} ${v}`).join(', ')
    : 'nothing reviewed'
  const intro = `Last ${days} days: ${countsText}.`
  const approvalHead = approved.length === 0
    ? 'Spot-check: 0 approvals this period.'
    : `Spot-check: ${sampled.length} of ${approved.length} approvals.`
  const overHead = over.length === 0
    ? 'Overridden: none (the gate agreed with every AI approve).'
    : `Overridden (the AI said approve, the gate did not): ${over.length}`

  const text = [
    intro,
    '',
    approvalHead,
    ...sampled.flatMap((l) => [
      `- ${l.title} [${l.category}]`,
      `  ${l.url ?? '(no identity URL)'}`,
      `  verified: ${l.specs.length ? l.specs.map(specText).join('; ') : 'none'}`,
    ]),
    '',
    overHead,
    ...over.map((l) => `- ${l.title} [${l.category}] ${l.status}: ${l.notes}`),
    '',
  ].join('\n')

  const link = (url: string | null) =>
    !url ? '(no identity URL)' : isHttp(url) ? `<a href="${esc(url)}">${esc(url)}</a>` : esc(url)

  const html = [
    `<p>${esc(intro)}</p>`,
    `<h3>${esc(approvalHead)}</h3>`,
    '<ul>',
    ...sampled.map(
      (l) =>
        `<li><strong>${esc(l.title)}</strong> [${esc(l.category)}]<br>${link(l.url)}<br>verified: ${
          l.specs.length ? l.specs.map((s) => esc(specText(s))).join('; ') : 'none'
        }</li>`,
    ),
    '</ul>',
    `<h3>${esc(overHead)}</h3>`,
    '<ul>',
    ...over.map((l) => `<li><strong>${esc(l.title)}</strong> [${esc(l.category)}] ${esc(l.status)}: ${esc(l.notes)}</li>`),
    '</ul>',
  ].join('\n')

  return { subject, text, html }
}
