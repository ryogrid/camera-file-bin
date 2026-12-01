import { describe, expect, it } from 'vitest'
import { rsEncodeBlock, rsReconstruct } from './rs'
import { PROFILES } from './format'
import { combinations, mulberry32, randomBytes } from './testUtils'

/** Build the full shard array (data ++ parity) for a block. */
function encodeAll(
  data: Uint8Array[],
  k: number,
  m: number,
  codingLength?: number,
): (Uint8Array | null)[] {
  const parity = rsEncodeBlock(data, k, m, codingLength)
  const p = codingLength ?? Math.max(0, ...data.map((c) => c.length))
  const padded = data.map((chunk) => {
    const out = new Uint8Array(p)
    out.set(chunk)
    return out
  })
  while (padded.length < k) padded.push(new Uint8Array(p))
  return [...padded, ...parity]
}

function expectChunksEqual(actual: Uint8Array[] | null, expected: Uint8Array[]) {
  expect(actual).not.toBeNull()
  expect(actual!.length).toBe(expected.length)
  for (let i = 0; i < expected.length; i++) {
    expect(actual![i]).toEqual(expected[i])
  }
}

describe('rsEncodeBlock / rsReconstruct', () => {
  it('encoding is deterministic', () => {
    const rand = mulberry32(7)
    const data = Array.from({ length: 8 }, () => randomBytes(rand, 100))
    const a = rsEncodeBlock(data, 8, 4)
    const b = rsEncodeBlock(data, 8, 4)
    expect(a.length).toBe(4)
    for (let j = 0; j < 4; j++) expect(a[j]).toEqual(b[j])
  })

  it('reconstructs from EVERY combination of exactly K of K+M (K=4, M=3)', () => {
    const rand = mulberry32(0xc0ffee)
    const k = 4
    const m = 3
    const data = Array.from({ length: k }, () => randomBytes(rand, 37))
    const all = encodeAll(data, k, m)
    const combos = combinations(k + m, k)
    expect(combos.length).toBe(35)
    for (const combo of combos) {
      const shards: (Uint8Array | null)[] = all.map((shard, i) =>
        combo.includes(i) ? shard : null,
      )
      expectChunksEqual(rsReconstruct(shards, k, m), data)
    }
  })

  it('reconstructs from EVERY combination of exactly K of K+M (K=5, M=4)', () => {
    const rand = mulberry32(0xbadc0de)
    const k = 5
    const m = 4
    const data = Array.from({ length: k }, () => randomBytes(rand, 53))
    const all = encodeAll(data, k, m)
    for (const combo of combinations(k + m, k)) {
      const shards: (Uint8Array | null)[] = all.map((shard, i) =>
        combo.includes(i) ? shard : null,
      )
      expectChunksEqual(rsReconstruct(shards, k, m), data)
    }
  })

  it('returns null with K−1 shards, without throwing', () => {
    const rand = mulberry32(99)
    const k = 4
    const m = 3
    const data = Array.from({ length: k }, () => randomBytes(rand, 20))
    const all = encodeAll(data, k, m)
    const shards = all.map((shard, i) => (i < k - 1 ? shard : null))
    expect(rsReconstruct(shards, k, m)).toBeNull()
    expect(rsReconstruct(all.map(() => null), k, m)).toBeNull()
  })

  it('works with M = 0 (no parity)', () => {
    const rand = mulberry32(3)
    const data = Array.from({ length: 3 }, () => randomBytes(rand, 11))
    expect(rsEncodeBlock(data, 3, 0)).toEqual([])
    expectChunksEqual(rsReconstruct([...data], 3, 0), data)
    expect(
      rsReconstruct([data[0], null, data[2]], 3, 0),
    ).toBeNull()
  })

  it('survives randomized erasures at the real profile parameters', () => {
    const profiles = [PROFILES.reliable, PROFILES.balanced, PROFILES.fast]
    for (const profile of profiles) {
      const { k, m } = profile
      const p = 64 // small coding length; the algebra is length-independent
      const rand = mulberry32(0x1000 + k * 64 + m)
      for (let trial = 0; trial < 25; trial++) {
        const data = Array.from({ length: k }, () => randomBytes(rand, p))
        const all = encodeAll(data, k, m)
        // Erase a random subset of up to m frames.
        const order = all.map((_, i) => i)
        for (let i = order.length - 1; i > 0; i--) {
          const j = Math.floor(rand() * (i + 1))
          ;[order[i], order[j]] = [order[j], order[i]]
        }
        const eraseCount = Math.floor(rand() * (m + 1))
        const erased = new Set(order.slice(0, eraseCount))
        const shards = all.map((shard, i) => (erased.has(i) ? null : shard))
        expectChunksEqual(rsReconstruct(shards, k, m), data)
      }
    }
  })

  it('reconstructs a full-size Balanced block (P = 800) from K of K+M', () => {
    const rand = mulberry32(2024)
    const { k, m, payloadSize } = PROFILES.balanced
    const data = Array.from({ length: k }, () => randomBytes(rand, payloadSize))
    const all = encodeAll(data, k, m)
    // Keep 24 data + all 8 parity = exactly K frames.
    const enough = all.map((shard, i) => (i >= 24 && i < k ? null : shard))
    expectChunksEqual(rsReconstruct(enough, k, m), data)
    // Keep only 3 data + 8 parity = 11 < K frames: not enough.
    const tooFew = all.map((shard, i) => (i >= 3 && i < k ? null : shard))
    expect(rsReconstruct(tooFew, k, m)).toBeNull()
  })

  it('last block: K′ real frames plus virtual zero chunks reconstruct', () => {
    // Balanced parameters; last block has K′ = 13 real chunks, the last
    // of them short, and K − K′ = 19 virtual zero chunks (01 §5.3, §10).
    const rand = mulberry32(0x1a57)
    const { k, m, payloadSize: p } = PROFILES.balanced
    const kp = 13
    const real: Uint8Array[] = []
    for (let i = 0; i < kp - 1; i++) real.push(randomBytes(rand, p))
    real.push(randomBytes(rand, 400)) // the file's last chunk, short
    const parity = rsEncodeBlock(real, k, m, p)
    const paddedReal = real.map((chunk) => {
      const out = new Uint8Array(p)
      out.set(chunk)
      return out
    })
    const expected = [...paddedReal]
    while (expected.length < k) expected.push(new Uint8Array(p))

    const virtuals = Array.from({ length: k - kp }, () => new Uint8Array(p))
    // Case 1: exactly K′ real frames — 10 DATA + 3 PARITY — plus virtuals.
    const shards: (Uint8Array | null)[] = new Array(k + m).fill(null)
    for (let i = 0; i < 10; i++) shards[i] = real[i]
    for (let j = 0; j < 3; j++) shards[k + j] = parity[j]
    for (let i = kp; i < k; i++) shards[i] = virtuals[i - kp]
    expectChunksEqual(rsReconstruct(shards, k, m), expected)

    // Case 2: all K′ DATA frames, no parity.
    const shards2: (Uint8Array | null)[] = new Array(k + m).fill(null)
    for (let i = 0; i < kp; i++) shards2[i] = real[i]
    for (let i = kp; i < k; i++) shards2[i] = virtuals[i - kp]
    expectChunksEqual(rsReconstruct(shards2, k, m), expected)

    // Case 3: only K′−1 real frames (plus virtuals) is not enough.
    const shards3: (Uint8Array | null)[] = new Array(k + m).fill(null)
    for (let i = 0; i < kp - 1; i++) shards3[i] = real[i]
    for (let i = kp; i < k; i++) shards3[i] = virtuals[i - kp]
    expect(rsReconstruct(shards3, k, m)).toBeNull()
  })

  it('rejects length-inconsistent parity payloads with null', () => {
    const rand = mulberry32(5)
    const data = Array.from({ length: 4 }, () => randomBytes(rand, 16))
    const all = encodeAll(data, 4, 2)
    const broken = all.slice()
    broken[5] = new Uint8Array(9) // parity with the wrong length
    expect(rsReconstruct(broken, 4, 2)).toBeNull()
  })

  it('a corrupted shard excluded by position does not affect reconstruction', () => {
    const rand = mulberry32(11)
    const k = 6
    const m = 3
    const data = Array.from({ length: k }, () => randomBytes(rand, 40))
    const all = encodeAll(data, k, m)
    // Shard 0 arrives corrupted; the receiver drops it at the frame CRC
    // (an erasure by position) and reconstructs from the rest.
    const shards = all.map((shard, i) => (i === 0 ? null : shard))
    expectChunksEqual(rsReconstruct(shards, k, m), data)
  })
})
