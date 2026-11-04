// Letters NFD cannot decompose into base + combining mark.
const TRANSLITERATIONS: Record<string, string> = {
  'ø': 'o', // ø
  'æ': 'ae', // æ
  'œ': 'oe', // œ
  'ß': 'ss', // ß
  'ł': 'l', // ł
  'đ': 'd', // đ
}

/**
 * Shared folding step: lowercase, `&amp;` -> `&`, transliterate ø/æ/œ/ß/ł/đ,
 * strip diacritics. Everything else is left as-is for the caller.
 */
export function foldName(s: string | null | undefined): string {
  return (s ?? '')
    .toLowerCase()
    .replace(/&amp;/g, '&')
    .replace(/[øæœßłđ]/g, (ch) => TRANSLITERATIONS[ch])
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
}

/**
 * Canonical form for brand/model comparison: folded, then every
 * non-alphanumeric run (spaces included) removed. "HD 660 S2" and
 * "HD 660S2" both become "hd660s2". Non-Latin scripts normalize to "".
 */
export function normalizeName(s: string | null | undefined): string {
  return foldName(s).replace(/[^a-z0-9]+/g, '')
}

/** Like normalizeName, but keeps word boundaries (single spaces). */
export function spacedName(s: string | null | undefined): string {
  return foldName(s).replace(/[^a-z0-9]+/g, ' ').trim()
}
