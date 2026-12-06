/**
 * Strict product-name matching for FR imports. Anything that is not an exact
 * match after normalization is left for review (Plan B's fr-matcher and Joe's
 * "same product" rules), never guessed: a wrong curve is worse than none.
 */

/** Lowercase, accents folded, everything but a-z and 0-9 removed. */
export function normalizeName(s: string): string {
  return s
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
}

/**
 * True when the measurement's display name equals the component's name (with or
 * without its brand), or the file stem (brand + model) equals brand + name.
 */
export function isExactNameMatch(
  measurement: { name: string; file: string },
  component: { brand: string; name: string },
): boolean {
  const name = normalizeName(measurement.name)
  const stem = normalizeName(measurement.file.replace(/\.json$/i, ''))
  const compName = normalizeName(component.name)
  const compFull = normalizeName(`${component.brand} ${component.name}`)
  return name === compName || name === compFull || stem === compFull
}
