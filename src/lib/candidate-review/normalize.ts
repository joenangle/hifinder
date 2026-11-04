/**
 * Canonical form for brand/model comparison: lowercase, `&amp;` -> `&`,
 * diacritics stripped, then every non-alphanumeric run (spaces included)
 * removed. "HD 660 S2" and "HD 660S2" both become "hd660s2".
 */
export function normalizeName(s: string | null | undefined): string {
  return (s ?? '')
    .toLowerCase()
    .replace(/&amp;/g, '&')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '')
}
