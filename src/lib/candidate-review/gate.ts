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

function hostOf(url: string): string | null {
  try {
    const u = new URL(url)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    return u.hostname.toLowerCase().replace(/^www\./, '')
  } catch {
    return null
  }
}

/**
 * Who published the identity page. 'manufacturer' wins over 'reference'.
 * `manufacturerHosts` are hosts of existing manufacturer_url values for the brand.
 */
export function isTrustedIdentityHost(
  url: string,
  brand: string,
  manufacturerHosts: string[],
): 'manufacturer' | 'reference' | null {
  const host = hostOf(url)
  if (!host) return null

  if (manufacturerHosts.some((h) => h.toLowerCase().replace(/^www\./, '') === host)) {
    return 'manufacturer'
  }
  const slug = normalizeName(brand)
  if (slug.length >= MIN_BRAND_SLUG && host.replace(/[^a-z0-9]/g, '').includes(slug)) {
    return 'manufacturer'
  }
  if (REFERENCE_HOSTS.some((r) => host === r || host.endsWith(`.${r}`))) return 'reference'
  return null
}

export type GateInput = {
  ai: AiVerdict
  identityPage: PageResult | null
  specPages: Record<string, PageResult>
  sameBrandCatalog: CatalogEntry[]
  manufacturerHosts: string[]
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
  const { ai, identityPage, specPages, sameBrandCatalog, manufacturerHosts } = input

  const specs: VerifiedSpec[] = ai.specs.map((spec) => {
    const page = specPages[spec.url]
    return { ...spec, verified: !!page?.ok && valueAppearsOnPage(spec, page.text) }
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
    else if (!modelAppearsOnPage(ai.model, identityPage.text)) failed.push('identity_not_on_page')
    if (isTrustedIdentityHost(ai.identity_url, ai.brand, manufacturerHosts) === null) {
      failed.push('identity_host_untrusted')
    }
  }

  if (ai.category === null || !KNOWN_CATEGORIES.includes(ai.category)) failed.push('category_invalid')
  else if (!ai.category_clear) failed.push('category_unclear')

  if (ai.conflicts.length > 0) failed.push('conflicts')
  if (findExactDuplicate(ai.brand, ai.model, sameBrandCatalog)) failed.push('duplicate')

  return failed.length === 0 ? outcome('approved') : outcome('needs_research', failed)
}
