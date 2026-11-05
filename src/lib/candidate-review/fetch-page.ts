import { htmlToText } from './value-check'

export type PageResult = {
  url: string
  /** Where redirects ended up. Absent when no response arrived. */
  finalUrl?: string
  ok: boolean
  status: number | null
  text: string
  error?: string
}

export type PageFetcherOptions = {
  fetchImpl?: typeof fetch
  timeoutMs?: number
  /** Sleeps for `ms` milliseconds. Injectable so tests never actually wait. */
  wait?: (ms: number) => Promise<void>
}

const USER_AGENT = 'HiFinderCatalogBot/1.0 (+https://hifinder.app)'
const DEFAULT_TIMEOUT_MS = 15_000
const DEFAULT_RETRY_AFTER_S = 5
const MAX_RETRY_AFTER_S = 30

const defaultWait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Retry-After in integer seconds, capped; anything unparseable falls back to the default. */
function retryAfterMs(header: string | null): number {
  const trimmed = header?.trim() ?? ''
  const seconds = /^\d+$/.test(trimmed) ? parseInt(trimmed, 10) : DEFAULT_RETRY_AFTER_S
  return Math.min(seconds, MAX_RETRY_AFTER_S) * 1000
}

/**
 * Plain-fetch page downloader, independent of the AI. One fetcher per CLI run:
 * requests run strictly one at a time, results are cached per URL, and a 429 is
 * retried once after Retry-After. A 200 with any body is ok:true (a bot-wall page
 * is caught later because the model name is missing from it).
 */
export function createPageFetcher(
  opts: PageFetcherOptions = {},
): (url: string) => Promise<PageResult> {
  const fetchImpl = opts.fetchImpl ?? fetch
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const wait = opts.wait ?? defaultWait

  const cache = new Map<string, Promise<PageResult>>()
  let queue: Promise<unknown> = Promise.resolve()

  async function attempt(url: string): Promise<{ result: PageResult; retryAfter: string | null }> {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    try {
      const res = await fetchImpl(url, {
        headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
        redirect: 'follow',
        signal: controller.signal,
      })
      const retryAfter = res.headers.get('retry-after')
      const finalUrl = res.url || url
      if (!res.ok) {
        return { result: { url, finalUrl, ok: false, status: res.status, text: '' }, retryAfter }
      }
      const body = await res.text()
      return {
        result: { url, finalUrl, ok: true, status: res.status, text: htmlToText(body) },
        retryAfter,
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return {
        result: { url, ok: false, status: null, text: '', error: timedOut ? 'timeout' : message },
        retryAfter: null,
      }
    } finally {
      clearTimeout(timer)
    }
  }

  async function fetchOnce(url: string): Promise<PageResult> {
    const first = await attempt(url)
    if (first.result.status !== 429) return first.result
    await wait(retryAfterMs(first.retryAfter))
    return (await attempt(url)).result
  }

  return (url: string) => {
    const cached = cache.get(url)
    if (cached) return cached
    const pending = queue.then(() => fetchOnce(url))
    queue = pending.catch(() => undefined)
    cache.set(url, pending)
    return pending
  }
}
