// Letters NFD cannot decompose into base + combining mark.
const TRANSLITERATIONS: Record<string, string> = {
  '\u00f8': 'o', // o-stroke
  '\u00e6': 'ae', // ae ligature
  '\u0153': 'oe', // oe ligature
  '\u00df': 'ss', // sharp s
  '\u0142': 'l', // l-stroke
  '\u0111': 'd', // d-stroke
}

/**
 * Shared folding step: lowercase, `&amp;` -> `&`, transliterate the letters above,
 * strip diacritics. Everything else is left as-is for the caller.
 */
export function foldName(s: string | null | undefined): string {
  return (s ?? '')
    .toLowerCase()
    .replace(/&amp;/g, '&')
    .replace(/[\u00f8\u00e6\u0153\u00df\u0142\u0111]/g, (ch) => TRANSLITERATIONS[ch])
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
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
