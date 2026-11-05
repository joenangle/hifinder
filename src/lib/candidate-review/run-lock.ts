import { closeSync, mkdirSync, openSync, rmSync, statSync } from 'fs'
import { dirname } from 'path'

export const LOCK_STALE_MS = 2 * 60 * 60 * 1000

/** Creates the lock file; false if it already exists. */
function tryCreate(path: string): boolean {
  try {
    closeSync(openSync(path, 'wx'))
    return true
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw e
  }
}

function isStale(path: string): boolean {
  try {
    return Date.now() - statSync(path).mtimeMs > LOCK_STALE_MS
  } catch {
    return false // released since we looked: not ours to touch
  }
}

/**
 * Runs `fn` while holding an exclusive lock file. If the lock is held, rejects with
 * "locked" without calling `fn`. A lock older than LOCK_STALE_MS was left by a crash
 * (real runs take seconds per candidate) and is taken over with a warning.
 */
export async function withRunLock<T>(
  path: string,
  fn: () => Promise<T>,
  warn: (message: string) => void = console.warn,
): Promise<T> {
  mkdirSync(dirname(path), { recursive: true })
  if (!tryCreate(path)) {
    if (!isStale(path)) throw new Error('locked')
    warn(`warning: removing stale lock ${path}`)
    rmSync(path, { force: true })
    if (!tryCreate(path)) throw new Error('locked')
  }
  try {
    return await fn()
  } finally {
    rmSync(path, { force: true })
  }
}
