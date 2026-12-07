/** Small, dependency-free statistics helpers for the FR tone model and its gate. */

/** Ranks with ties given their average rank (1-based). */
function ranks(xs: number[]): number[] {
  const order = xs.map((v, i) => [v, i] as const).sort((a, b) => a[0] - b[0])
  const out = new Array<number>(xs.length)
  for (let i = 0; i < order.length; ) {
    let j = i
    while (j + 1 < order.length && order[j + 1][0] === order[i][0]) j++
    const avg = (i + j) / 2 + 1
    for (let k = i; k <= j; k++) out[order[k][1]] = avg
    i = j + 1
  }
  return out
}

function pearson(a: number[], b: number[]): number {
  const n = a.length
  const ma = a.reduce((s, v) => s + v, 0) / n
  const mb = b.reduce((s, v) => s + v, 0) / n
  let cov = 0
  let va = 0
  let vb = 0
  for (let i = 0; i < n; i++) {
    cov += (a[i] - ma) * (b[i] - mb)
    va += (a[i] - ma) ** 2
    vb += (b[i] - mb) ** 2
  }
  return va === 0 || vb === 0 ? NaN : cov / Math.sqrt(va * vb)
}

/** Spearman rank correlation; NaN when n < 3 or either side is constant. */
export function spearman(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length < 3) return NaN
  return pearson(ranks(a), ranks(b))
}

/**
 * Ordinary least squares with an intercept, via the normal equations.
 * Returns [b0, b1..bk]. Throws when XᵀX is singular (e.g. a constant feature).
 */
export function fitLinear(X: number[][], y: number[]): number[] {
  const rows = X.map((r) => [1, ...r])
  const k = rows[0].length
  // Augmented matrix [XᵀX | Xᵀy]
  const A = Array.from({ length: k }, (_, i) => {
    const row = Array.from({ length: k }, (_, j) => rows.reduce((s, r) => s + r[i] * r[j], 0))
    row.push(rows.reduce((s, r, n) => s + r[i] * y[n], 0))
    return row
  })
  for (let col = 0; col < k; col++) {
    let pivot = col
    for (let r = col + 1; r < k; r++) if (Math.abs(A[r][col]) > Math.abs(A[pivot][col])) pivot = r
    if (Math.abs(A[pivot][col]) < 1e-12) throw new Error('fitLinear: singular system')
    ;[A[col], A[pivot]] = [A[pivot], A[col]]
    for (let r = 0; r < k; r++) {
      if (r === col) continue
      const f = A[r][col] / A[col][col]
      for (let c = col; c <= k; c++) A[r][c] -= f * A[col][c]
    }
  }
  return A.map((row, i) => row[k] / row[i])
}

/** Seeded PRNG in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

/** Nearest-rank percentile, p in [0, 100]. */
export function percentile(xs: number[], p: number): number {
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))]
}
