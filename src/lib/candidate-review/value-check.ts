import { foldName, normalizeName, spacedName } from './normalize'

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
  Omega: 'Ω',
  omega: 'ω',
  ohm: 'Ω',
  ndash: '–',
  mdash: '—',
  thinsp: ' ',
}

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, body: string) => {
    if (body[0] === '#') {
      const code = body[1].toLowerCase() === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match
    }
    return NAMED_ENTITIES[body] ?? NAMED_ENTITIES[body.toLowerCase()] ?? match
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
 * True when the model appears in the folded page text as a standalone token run:
 * not preceded by an alphanumeric ("K7" must not match "AK7") and not followed by a
 * digit ("hd66" must not match "hd660s2"). Spaces, hyphens, and other punctuation
 * between the model's characters are optional ("HD 660 S2" matches "HD660S2").
 */
export function modelAppearsOnPage(model: string, text: string): boolean {
  const needle = normalizeName(model)
  if (!needle) return false
  const pattern = needle.split('').join('[^a-z0-9]*')
  return new RegExp(`(?<![a-z0-9])${pattern}(?![0-9])`).test(foldName(text))
}

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

const CURRENCY_ALIASES: Record<string, string[]> = {
  USD: ['us$', 'usd', '$'],
  EUR: ['€', 'eur'],
  GBP: ['£', 'gbp'],
  JPY: ['¥', 'jpy'], // ¥ maps to JPY only (CNY also uses it; ambiguous, so stay strict)
  CAD: ['c$', 'cad'],
  AUD: ['a$', 'aud'],
}

// Keyed by canonical unit. Compound sensitivity units are their own units: a bare
// "db" claim never stands in for either of them (see approval.ts COLUMN_UNITS).
const UNIT_ALIASES: Record<string, string[]> = {
  ohm: ['ω', 'ohm', 'ohms'],
  db: ['db'],
  'db/mw': ['db/mw', 'db spl/mw'],
  'db/v': ['db/v', 'db/vrms'],
  mw: ['mw'],
  hz: ['hz'],
  khz: ['khz'],
  v: ['v', 'volt', 'volts'],
}

const UNIT_SYNONYMS: Record<string, string> = {
  ω: 'ohm',
  ohms: 'ohm',
  volt: 'v',
  volts: 'v',
  'db spl/mw': 'db/mw',
  'db/vrms': 'db/v',
}

/**
 * Canonical key for a claimed unit: trimmed, lowercased ("Ω" and the ohm sign
 * both lowercase to "ω"), inner whitespace collapsed, synonyms folded
 * ("dB SPL/mW" -> "db/mw", "dB/Vrms" -> "db/v"). Null for a missing or blank unit.
 */
export function canonicalUnit(unit: string | null | undefined): string | null {
  const key = (unit ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
  if (!key) return null
  return UNIT_SYNONYMS[key] ?? key
}

const MAX_GAP = 3

type NumberToken = { start: number; end: number; value: number }

const THOUSANDS = /^[1-9]\d{0,2}(?:[.,]\d{3})+$/

/**
 * Parses a maximal digit run with separators. Because the run is maximal, a token
 * that equals the claimed number is automatically not adjacent to another digit or
 * to a separator-digit. Prices may use thousands separators ("1,299.00", "1.299,00")
 * only in the strict form: a 1-3 digit leading group not starting with 0, then
 * groups of exactly 3. Other values may only use a single decimal separator.
 */
function parseToken(raw: string, allowThousands: boolean): number | null {
  if (/^\d+$/.test(raw)) return Number(raw)
  const lastIdx = Math.max(raw.lastIndexOf('.'), raw.lastIndexOf(','))
  const tail = raw.slice(lastIdx + 1)
  const seps = raw.match(/[.,]/g) ?? []
  if (!allowThousands) {
    if (seps.length !== 1 || tail.length === 3) return null
    return Number(raw.replace(',', '.'))
  }
  if (THOUSANDS.test(raw)) return Number(raw.replace(/[.,]/g, ''))
  const intPart = raw.slice(0, lastIdx)
  if (/^\d+$/.test(intPart) || THOUSANDS.test(intPart)) {
    return Number(intPart.replace(/[.,]/g, '') + '.' + tail)
  }
  return null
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
 * Is `alias` after the number, with at most MAX_GAP characters between and none of
 * them a letter or digit (so "40 kHz" is not read as "40 Hz")? Units never count
 * before the number. Alphabetic aliases must not run into a following letter.
 */
function unitAfter(lower: string, token: NumberToken, alias: string): boolean {
  const alphaAlias = /\p{L}$/u.test(alias)
  for (let gap = 0; gap <= MAX_GAP; gap++) {
    const at = token.end + gap
    if (
      lower.startsWith(alias, at) &&
      !/[\p{L}\p{N}]/u.test(lower.slice(token.end, at)) &&
      !(alphaAlias && isLetter(lower[at + alias.length]))
    ) {
      return true
    }
  }
  return false
}

/**
 * Is a currency alias within MAX_GAP non-alphanumeric characters of the number, on
 * either side? A symbol that belongs to a neighboring number does not count: one
 * before the number must not itself follow a digit, one after must not precede one
 * (spaces ignored). "$" and alphabetic aliases must not touch a letter on the outer
 * edge ("C$399" is not a bare "$").
 */
function currencyNear(lower: string, token: NumberToken, alias: string): boolean {
  const alphaAlias = /\p{L}$/u.test(alias)
  for (let gap = 0; gap <= MAX_GAP; gap++) {
    const afterAt = token.end + gap
    if (
      lower.startsWith(alias, afterAt) &&
      !/[\p{L}\p{N}]/u.test(lower.slice(token.end, afterAt)) &&
      !(alphaAlias && isLetter(lower[afterAt + alias.length])) &&
      !/^\s*\d/.test(lower.slice(afterAt + alias.length))
    ) {
      return true
    }
    const beforeEnd = token.start - gap
    const beforeAt = beforeEnd - alias.length
    if (
      beforeAt >= 0 &&
      lower.startsWith(alias, beforeAt) &&
      !/[\p{L}\p{N}]/u.test(lower.slice(beforeEnd, token.start)) &&
      !((alphaAlias || alias.endsWith('$')) && isLetter(lower[beforeAt - 1])) &&
      !/\d\s*$/.test(lower.slice(0, beforeAt))
    ) {
      return true
    }
  }
  return false
}

const isPriceField = (field: string) => field === 'msrp' || field === 'price' || field.endsWith('_price')

function unitAliases(unit: string): string[] {
  const canonical = canonicalUnit(unit)
  if (!canonical) return []
  return UNIT_ALIASES[canonical] ?? [canonical]
}

/** Word-boundary match on spaced text; purely numeric strings get digit boundaries. */
function stringAppears(value: string, text: string): boolean {
  const trimmed = value.trim()
  if (/^\d+(?:[.,]\d+)*$/.test(trimmed)) {
    const esc = trimmed.replace(/[.,]/g, '[.,]')
    return new RegExp(`(?<!\\d)(?<!\\d[.,])${esc}(?!\\d)(?![.,]\\d)`).test(text)
  }
  const needle = spacedName(trimmed)
  return needle !== '' && ` ${spacedName(text)} `.includes(` ${needle} `)
}

/** The one rule for "this string is a plain number" (trimmed, no sign), shared with approval.ts. */
export const NUMERIC_STRING = /^\d+(\.\d+)?$/

/** Mechanically checks that a cited spec value really appears on the page text. */
export function valueAppearsOnPage(claim: SpecClaim, text: string): boolean {
  if (typeof claim.value === 'boolean') return false

  // A purely numeric string is a number: it gets the same unit and price proof
  // (approval.ts converts such strings to numbers when filling columns).
  let value: string | number = claim.value
  if (typeof value === 'string' && NUMERIC_STRING.test(value.trim())) value = Number(value.trim())

  if (typeof value === 'string') return stringAppears(value, text)
  if (!Number.isFinite(value)) return false

  const lower = text.toLowerCase()
  const price = isPriceField(claim.field)
  const matches = numberTokens(lower, price).filter((t) => Math.abs(t.value - value) < 1e-9)
  if (matches.length === 0) return false

  if (price) {
    const code = claim.unit?.trim().toUpperCase()
    if (!code) return false
    const aliases = CURRENCY_ALIASES[code] ?? [code.toLowerCase()]
    return matches.some((t) => aliases.some((a) => currencyNear(lower, t, a)))
  }

  const unit = claim.unit?.trim()
  if (!unit) return true
  const aliases = unitAliases(unit)
  return matches.some((t) => aliases.some((a) => unitAfter(lower, t, a)))
}
