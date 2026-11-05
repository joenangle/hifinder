import { CATEGORY } from '../component-categories'
import type { PageResult } from './fetch-page'
import { normalizeName } from './normalize'
import { findExactDuplicate, type CatalogEntry } from './rules'
import type { AiVerdict } from './verdict'
import { modelAppearsOnPage, valueAppearsOnPage, type SpecClaim } from './value-check'

export const REFERENCE_HOSTS = [
  'crinacle.com',
  'audiosciencereview.com',
  'rtings.com',
  'squig.link',
  'headphones.com',
  'soundstagenetwork.com',
]

const MIN_BRAND_SLUG = 3

// Two-part public suffixes where the brand label sits one position further left.
const TWO_PART_SUFFIXES = [
  'co.uk',
  'com.au',
  'co.jp',
  'com.cn',
  'co.kr',
  'com.tw',
  'com.hk',
  'co.nz',
]
const BRAND_SITE_SUFFIXES = [
  'audio',
  'hearing',
  'acoustics',
  'electronics',
  'official',
  'global',
  'usa',
  'uk',
  'europe',
  'hifi',
]

/** Second-to-last host label, or third-to-last under a known two-part suffix. */
function registrableLabel(host: string): string {
  const labels = host.split('.')
  const lastTwo = labels.slice(-2).join('.')
  const idx = TWO_PART_SUFFIXES.includes(lastTwo) ? -3 : -2
  return labels.at(idx) ?? ''
}

const PRIVATE_HOST_SUFFIXES = ['.local', '.internal', '.lan', '.localhost']

function hostOf(url: string): string | null {
  try {
    const u = new URL(url)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    return u.hostname.toLowerCase().replace(/\.+$/, '').replace(/^www\./, '')
  } catch {
    return null
  }
}

/**
 * IP literals (the URL parser has already folded decimal and hex forms to dotted
 * quads), single-label names and private suffixes are never public sites.
 */
function isPublicHost(host: string): boolean {
  if (host.startsWith('[') || /^\d+(\.\d+){3}$/.test(host)) return false
  if (!host.includes('.')) return false
  return !PRIVATE_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
}

/**
 * Who published the identity page. 'manufacturer' wins over 'reference'.
 * `manufacturerHosts` are hosts of existing manufacturer_url values for the brand.
 * `trustedBrandSlugs` (see `buildTrustedBrandSlugs`) limits which brands may be
 * trusted from the host name alone: the AI picks `brand`, so without this list
 * brand "Amazon" would make amazon.com a manufacturer.
 */
export function isTrustedIdentityHost(
  url: string,
  brand: string,
  manufacturerHosts: string[],
  trustedBrandSlugs: readonly string[],
): 'manufacturer' | 'reference' | null {
  const host = hostOf(url)
  if (!host || !isPublicHost(host)) return null

  if (manufacturerHosts.some((h) => h.toLowerCase().replace(/^www\./, '') === host)) {
    return 'manufacturer'
  }
  const slug = normalizeName(brand)
  if (slug.length >= MIN_BRAND_SLUG && trustedBrandSlugs.includes(slug)) {
    const label = normalizeName(registrableLabel(host))
    if (label === slug || BRAND_SITE_SUFFIXES.some((x) => label === slug + x)) return 'manufacturer'
  }
  if (REFERENCE_HOSTS.some((r) => host === r || host.endsWith(`.${r}`))) return 'reference'
  return null
}

/** Brands that may earn host-name trust: the candidate's own, and every catalog brand. */
export function buildTrustedBrandSlugs(candidateBrand: string, catalog: { brand: string }[]): string[] {
  const slugs = [candidateBrand, ...catalog.map((c) => c.brand)].map(normalizeName).filter(Boolean)
  return [...new Set(slugs)]
}

/** A page that landed on an untrusted host after redirects counts as a failed fetch. */
export function guardRedirect(page: PageResult, isTrusted: (url: string) => boolean): PageResult {
  if (!page.ok || !page.finalUrl || isTrusted(page.finalUrl)) return page
  return { ...page, ok: false, text: '', error: `redirect_untrusted: ${page.finalUrl}` }
}

export type GateInput = {
  ai: AiVerdict
  identityPage: PageResult | null
  specPages: Record<string, PageResult>
  /** The caller must pass only the candidate's own brand's components. */
  sameBrandCatalog: CatalogEntry[]
  manufacturerHosts: string[]
  trustedBrandSlugs: readonly string[]
}

export type VerifiedSpec = SpecClaim & { verified: boolean }

export type GateOutcome = {
  status: 'approved' | 'merged' | 'rejected' | 'needs_research'
  failed: string[]
  mergeComponentId: string | null
  specs: VerifiedSpec[]
}

/** Outcome when the AI output could not be parsed. */
export function outcomeForInvalidAi(): GateOutcome {
  return { status: 'needs_research', failed: ['ai_output_invalid'], mergeComponentId: null, specs: [] }
}

const KNOWN_CATEGORIES: readonly string[] = Object.values(CATEGORY)

/**
 * The AI proposes; this decides. Approval requires every condition to hold,
 * and every failing condition is reported.
 */
export function decideOutcome(input: GateInput): GateOutcome {
  const { ai, specPages, sameBrandCatalog, manufacturerHosts, trustedBrandSlugs } = input
  const isTrusted = (url: string) =>
    isTrustedIdentityHost(url, ai.brand, manufacturerHosts, trustedBrandSlugs) !== null
  const identityPage = input.identityPage && guardRedirect(input.identityPage, isTrusted)

  const specs: VerifiedSpec[] = ai.specs.map((spec) => {
    const raw = specPages[spec.url]
    const page = raw && guardRedirect(raw, isTrusted)
    // Evidence counts only from a trusted host whose page names the model.
    const verified =
      !!page?.ok &&
      isTrusted(spec.url) &&
      modelAppearsOnPage(ai.model, page.text) &&
      valueAppearsOnPage(spec, page.text)
    return { ...spec, verified }
  })
  const outcome = (
    status: GateOutcome['status'],
    failed: string[] = [],
    mergeComponentId: string | null = null,
  ): GateOutcome => ({ status, failed, mergeComponentId, specs })

  if (ai.verdict === 'reject') return outcome('rejected')
  if (ai.verdict === 'needs_research') return outcome('needs_research', ['ai_not_approve'])

  if (ai.verdict === 'merge') {
    const target = ai.merge_component_id
    if (target && sameBrandCatalog.some((c) => c.id === target)) {
      return outcome('merged', [], target)
    }
    return outcome('needs_research', ['merge_target_unknown'])
  }

  const failed: string[] = []

  if (ai.identity_url === null) {
    failed.push('no_identity_url')
  } else {
    if (!identityPage || !identityPage.ok) failed.push('identity_fetch_failed')
    else {
      if (!modelAppearsOnPage(ai.model, identityPage.text)) failed.push('identity_not_on_page')
      if (!normalizeName(identityPage.text).includes(normalizeName(ai.brand))) {
        failed.push('brand_not_on_page')
      }
    }
    if (!isTrusted(ai.identity_url)) failed.push('identity_host_untrusted')
  }

  if (ai.category === null || !KNOWN_CATEGORIES.includes(ai.category)) failed.push('category_invalid')
  else if (!ai.category_clear) failed.push('category_unclear')

  if (ai.conflicts.length > 0) failed.push('conflicts')
  const duplicate = findExactDuplicate(ai.brand, ai.model, sameBrandCatalog)
  if (duplicate) failed.push('duplicate')

  // Identity fully verified and already cataloged: the same product, so merge.
  if (duplicate && failed.length === 1) return outcome('merged', failed, duplicate.id)
  return failed.length === 0 ? outcome('approved') : outcome('needs_research', failed)
}
