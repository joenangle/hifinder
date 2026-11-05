import { describe, it, expect, vi } from 'vitest'
import { createPageFetcher } from '../candidate-review/fetch-page'

const resp = (status: number, body = '', headers: Record<string, string> = {}) =>
  new Response(body, { status, headers })

describe('createPageFetcher', () => {
  it('retries once on 429 then returns ok', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(resp(429, '', { 'Retry-After': '2' }))
      .mockResolvedValueOnce(resp(200, '<p>Hello</p>'))
    const wait = vi.fn().mockResolvedValue(undefined)
    const fetchPage = createPageFetcher({ fetchImpl: fetchImpl as unknown as typeof fetch, wait })
    const result = await fetchPage('https://a.test/x')
    expect(wait).toHaveBeenCalledWith(2000)
    expect(result).toMatchObject({ ok: true, status: 200, text: 'Hello', url: 'https://a.test/x' })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('records the final url after redirects', async () => {
    const res = resp(200, 'x')
    Object.defineProperty(res, 'url', { value: 'https://b.test/moved' })
    const fetchImpl = vi.fn().mockResolvedValue(res)
    const result = await createPageFetcher({ fetchImpl: fetchImpl as unknown as typeof fetch })('https://a.test/x')
    expect(result).toMatchObject({ url: 'https://a.test/x', finalUrl: 'https://b.test/moved' })
  })

  it('falls back to the requested url when the response has none', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(resp(200, 'x'))
    const result = await createPageFetcher({ fetchImpl: fetchImpl as unknown as typeof fetch })('https://a.test/x')
    expect(result.finalUrl).toBe('https://a.test/x')
  })

  it('sends the bot User-Agent', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(resp(200, 'x'))
    await createPageFetcher({ fetchImpl: fetchImpl as unknown as typeof fetch })('https://a.test/x')
    const init = fetchImpl.mock.calls[0][1] as RequestInit
    expect((init.headers as Record<string, string>)['User-Agent']).toBe(
      'HiFinderCatalogBot/1.0 (+https://hifinder.app)',
    )
  })

  it('caps Retry-After at 30s and defaults to 5s', async () => {
    const wait = vi.fn().mockResolvedValue(undefined)
    const f1 = vi
      .fn()
      .mockResolvedValueOnce(resp(429, '', { 'Retry-After': '120' }))
      .mockResolvedValueOnce(resp(200, 'x'))
    await createPageFetcher({ fetchImpl: f1 as unknown as typeof fetch, wait })('https://a.test/1')
    expect(wait).toHaveBeenLastCalledWith(30000)

    const f2 = vi.fn().mockResolvedValueOnce(resp(429)).mockResolvedValueOnce(resp(200, 'x'))
    await createPageFetcher({ fetchImpl: f2 as unknown as typeof fetch, wait })('https://a.test/2')
    expect(wait).toHaveBeenLastCalledWith(5000)

    const f3 = vi
      .fn()
      .mockResolvedValueOnce(resp(429, '', { 'Retry-After': 'Wed, 21 Oct 2026 07:28:00 GMT' }))
      .mockResolvedValueOnce(resp(200, 'x'))
    await createPageFetcher({ fetchImpl: f3 as unknown as typeof fetch, wait })('https://a.test/3')
    expect(wait).toHaveBeenLastCalledWith(5000)
  })

  it('gives up after second 429', async () => {
    const fetchImpl = vi.fn().mockImplementation(async () => resp(429))
    const wait = vi.fn().mockResolvedValue(undefined)
    const result = await createPageFetcher({ fetchImpl: fetchImpl as unknown as typeof fetch, wait })(
      'https://a.test/x',
    )
    expect(result).toMatchObject({ ok: false, status: 429 })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('does not retry other HTTP errors', async () => {
    const fetchImpl = vi.fn().mockImplementation(async () => resp(404, 'nope'))
    const wait = vi.fn()
    const result = await createPageFetcher({ fetchImpl: fetchImpl as unknown as typeof fetch, wait })(
      'https://a.test/x',
    )
    expect(result).toMatchObject({ ok: false, status: 404 })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(wait).not.toHaveBeenCalled()
  })

  it('a 200 bot-wall page is ok:true', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(resp(200, '<title>Just a moment...</title>'))
    const result = await createPageFetcher({ fetchImpl: fetchImpl as unknown as typeof fetch })('https://a.test/x')
    expect(result.ok).toBe(true)
    expect(result.text).toContain('Just a moment')
  })

  it('network errors give ok:false, status null, error set', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('ECONNRESET'))
    const result = await createPageFetcher({ fetchImpl: fetchImpl as unknown as typeof fetch })('https://a.test/x')
    expect(result).toMatchObject({ ok: false, status: null, text: '' })
    expect(result.error).toContain('ECONNRESET')
  })

  it('caches by URL', async () => {
    const fetchImpl = vi.fn().mockImplementation(async () => resp(200, 'hi'))
    const fetchPage = createPageFetcher({ fetchImpl: fetchImpl as unknown as typeof fetch })
    const a = await fetchPage('https://a.test/x')
    const b = await fetchPage('https://a.test/x')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(b).toEqual(a)
  })

  it('serializes concurrent fetches', async () => {
    const events: string[] = []
    let releaseFirst!: () => void
    const gate = new Promise<void>((r) => (releaseFirst = r))
    const fetchImpl = vi.fn().mockImplementation(async (url: string) => {
      events.push(`start ${url}`)
      if (url.endsWith('/1')) await gate
      events.push(`end ${url}`)
      return resp(200, 'x')
    })
    const fetchPage = createPageFetcher({ fetchImpl: fetchImpl as unknown as typeof fetch })
    const p1 = fetchPage('https://a.test/1')
    const p2 = fetchPage('https://a.test/2')
    await new Promise((r) => setTimeout(r, 10))
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    releaseFirst()
    await Promise.all([p1, p2])
    expect(events).toEqual([
      'start https://a.test/1',
      'end https://a.test/1',
      'start https://a.test/2',
      'end https://a.test/2',
    ])
  })

  it("timeout yields ok:false with error 'timeout'", async () => {
    const fetchImpl = vi.fn().mockImplementation(
      (_url: string, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const e = new Error('aborted')
            e.name = 'AbortError'
            reject(e)
          })
        }),
    )
    const result = await createPageFetcher({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      timeoutMs: 20,
    })('https://a.test/x')
    expect(result).toMatchObject({ ok: false, status: null, error: 'timeout' })
  })
})
