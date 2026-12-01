/** Shared helpers for protocol tests: seeded randomness and combinatorics. */

/** mulberry32: small deterministic PRNG so tests are reproducible. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000
  }
}

export function randomBytes(rand: () => number, length: number): Uint8Array {
  const out = new Uint8Array(length)
  for (let i = 0; i < length; i++) {
    out[i] = Math.floor(rand() * 256)
  }
  return out
}

/** All `choose`-subsets of {0, …, n−1}, in lexicographic order. */
export function combinations(n: number, choose: number): number[][] {
  const result: number[][] = []
  const current: number[] = []
  const visit = (start: number) => {
    if (current.length === choose) {
      result.push(current.slice())
      return
    }
    for (let i = start; i <= n - (choose - current.length); i++) {
      current.push(i)
      visit(i + 1)
      current.pop()
    }
  }
  visit(0)
  return result
}
