import { normalizeName } from './normalize'

export type SpecClaim = {
  field: string
  value: string | number | boolean
  unit?: string | null
  url: string
}

// ---------------------------------------------------------------------------
// HTML -> text
// ---------------------------------------------------------------------------

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  euro: '€',
  pound: '£',
  yen: '¥',
}

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, body: string) => {
    if (body[0] === '#') {
      const code = body[1].toLowerCase() === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match
  })
}

/** Visible text of an HTML page: no scripts/styles/tags, entities decoded, whitespace collapsed. */
export function htmlToText(html: string): string {
  const stripped = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
  return decodeEntities(stripped).replace(/\s+/g, ' ').trim()
}

// ---------------------------------------------------------------------------
// Model name
// ---------------------------------------------------------------------------

/**
 * True when the normalized model appears in the normalized page text and is not
 * immediately followed by a digit ("hd66" must not match "hd660s2").
 */
export function modelAppearsOnPage(model: string, text: string): boolean {
  const needle = normalizeName(model)
  if (!needle) return false
  const haystack = normalizeName(text)
  let from = 0
  for (;;) {
    const at = haystack.indexOf(needle, from)
    if (at === -1) return false
    const next = haystack[at + needle.length]
    if (next === undefined || !/\d/.test(next)) return true
    from = at + 1
  }
}

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

const CURRENCY_ALIASES: Record<string, string[]> = {
  USD: ['us$', 'usd', '$'],
  EUR: ['€', 'eur'],
  GBP: ['£', 'gbp'],
  JPY: ['¥', 'jpy'],
  CAD: ['c$', 'cad'],
  AUD: ['a$', 'aud'],
}

const UNIT_ALIASES: Record<string, string[]> = {
  ohm: ['ω', 'ohm', 'ohms'],
  db: ['db'],
  mw: ['mw'],
  hz: ['hz'],
  khz: ['khz'],
  v: ['v', 'volt', 'volts'],
}

const UNIT_SYNONYMS: Record<string, string> = { ω: 'ohm', ohms: 'ohm', volt: 'v', volts: 'v' }

const MAX_GAP = 3

type NumberToken = { start: number; end: number; value: number }

/**
 * Parses a maximal digit run with separators. Because the run is maximal, a token
 * that equals the claimed number is automatically not adjacent to another digit or
 * to a separator-digit. Prices may use thousands separators ("1,299.00", "1.299,00");
 * other values may only use a single decimal separator.
 */
function parseToken(raw: string, allowThousands: boolean): number | null {
  if (/^\d+$/.test(raw)) return Number(raw)
  const seps = raw.match(/[.,]/g) ?? []
  const lastIdx = Math.max(raw.lastIndexOf('.'), raw.lastIndexOf(','))
  const tail = raw.slice(lastIdx + 1)
  const looksThousands = tail.length === 3
  if (allowThousands) {
    if (looksThousands) return Number(raw.replace(/[.,]/g, ''))
    return Number(raw.slice(0, lastIdx).replace(/[.,]/g, '') + '.' + tail)
  }
  if (seps.length !== 1 || looksThousands) return null
  return Number(raw.replace(',', '.'))
}

function numberTokens(text: string, allowThousands: boolean): NumberToken[] {
  const tokens: NumberToken[] = []
  for (const m of text.matchAll(/\d+(?:[.,]\d+)*/g)) {
    const value = parseToken(m[0], allowThousands)
    if (value !== null) tokens.push({ start: m.index, end: m.index + m[0].length, value })
  }
  return tokens
}

const isLetter = (ch: string | undefined) => ch !== undefined && /\p{L}/u.test(ch)

/**
 * Is `alias` within MAX_GAP characters of the token, on either side? The gap may not
 * contain letters or digits (so "40 kHz" is not read as "40 Hz"). Alphabetic aliases
 * and "$" must not touch a letter on their outer edge ("C$399" is not a bare "$").
 */
function aliasNear(text: string, lower: string, token: NumberToken, alias: string): boolean {
  const alphaAlias = /\p{L}$/u.test(alias)
  for (let gap = 0; gap <= MAX_GAP; gap++) {
    // alias after the number
    const afterStart = token.end + gap
    if (
      lower.startsWith(alias, afterStart) &&
      !/[\p{L}\p{N}]/u.test(text.slice(token.end, afterStart)) &&
      !(alphaAlias && isLetter(lower[afterStart + alias.length]))
    ) {
      return true
    }
    // alias before the number
    const beforeEnd = token.start - gap
    const beforeStart = beforeEnd - alias.length
    if (
      beforeStart >= 0 &&
      lower.startsWith(alias, beforeStart) &&
      !/[\p{L}\p{N}]/u.test(text.slice(beforeEnd, token.start)) &&
      !((alphaAlias || alias.endsWith('$')) && isLetter(lower[beforeStart - 1]))
    ) {
      return true
    }
  }
  return false
}

const isPriceField = (field: string) => field === 'msrp' || field === 'price' || field.endsWith('_price')

function unitAliases(unit: string): string[] {
  const key = unit.trim().toLowerCase()
  const canonical = UNIT_SYNONYMS[key] ?? key
  return UNIT_ALIASES[canonical] ?? [key]
}

/** Mechanically checks that a cited spec value really appears on the page text. */
export function valueAppearsOnPage(claim: SpecClaim, text: string): boolean {
  const { value } = claim
  if (typeof value === 'boolean') return false

  if (typeof value === 'string') {
    const needle = normalizeName(value)
    return needle !== '' && normalizeName(text).includes(needle)
  }
  if (!Number.isFinite(value)) return false

  const lower = text.toLowerCase()
  const price = isPriceField(claim.field)
  const matches = numberTokens(text, price).filter((t) => Math.abs(t.value - value) < 1e-9)
  if (matches.length === 0) return false

  if (price) {
    const code = claim.unit?.trim().toUpperCase()
    if (!code) return false
    const aliases = CURRENCY_ALIASES[code] ?? [code.toLowerCase()]
    return matches.some((t) => aliases.some((a) => aliasNear(text, lower, t, a)))
  }

  const unit = claim.unit?.trim()
  if (!unit) return true
  const aliases = unitAliases(unit)
  return matches.some((t) => aliases.some((a) => aliasNear(text, lower, t, a)))
}
