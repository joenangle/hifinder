import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LOCK_STALE_MS, withRunLock } from '../candidate-review/run-lock'

let dir: string
let path: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'run-lock-'))
  path = join(dir, 'runs', '.lock')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const age = (ms: number) => {
  const when = new Date(Date.now() - ms)
  utimesSync(path, when, when)
}

describe('withRunLock', () => {
  it('creates the lock (and its directory) for the run and removes it after', async () => {
    let held = false
    const out = await withRunLock(path, async () => {
      held = existsSync(path)
      return 'done'
    })
    expect(out).toBe('done')
    expect(held).toBe(true)
    expect(existsSync(path)).toBe(false)
  })

  it('removes the lock when the run throws', async () => {
    await expect(withRunLock(path, async () => { throw new Error('boom') })).rejects.toThrow('boom')
    expect(existsSync(path)).toBe(false)
  })

  it('refuses a held lock with "locked", without running, and leaves it in place', async () => {
    const fn = vi.fn()
    await withRunLock(path, async () => {
      await expect(withRunLock(path, fn)).rejects.toThrow(/^locked$/)
      expect(existsSync(path)).toBe(true)
    })
    expect(fn).not.toHaveBeenCalled()
  })

  it('takes over a stale lock with a warning', async () => {
    await withRunLock(path, async () => {
      age(LOCK_STALE_MS + 1000)
      const warn = vi.fn()
      await expect(withRunLock(path, async () => 'took over', warn)).resolves.toBe('took over')
      expect(warn).toHaveBeenCalledOnce()
      writeFileSync(path, '') // the outer run still releases cleanly
    })
    expect(existsSync(path)).toBe(false)
  })

  it('does not take over a lock younger than the limit', async () => {
    await withRunLock(path, async () => {
      age(LOCK_STALE_MS - 60_000)
      await expect(withRunLock(path, async () => 'x')).rejects.toThrow('locked')
    })
  })
})
