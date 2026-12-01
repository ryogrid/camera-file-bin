import { describe, expect, it } from 'vitest'
import { rsEncodeBlock, rsParityForIndex, rsReconstruct } from './rs'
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

describe('extended parity (01 §§6.2, 7)', () => {
  it('rsParityForIndex agrees with rsEncodeBlock for j < M', () => {
    for (const profile of [PROFILES.reliable, PROFILES.balanced, PROFILES.fast]) {
      const { k, m } = profile
      const p = 64 // small coding length; the algebra is length-independent
      const rand = mulberry32(0x9000 + k * 64 + m)
      const data = Array.from({ length: k }, () => randomBytes(rand, p))
      const blockParity = rsEncodeBlock(data, k, m, p)
      for (let j = 0; j < m; j++) {
        expect(rsParityForIndex(data, k, j, p)).toEqual(blockParity[j])
      }
    }
  })

  it('rsParityForIndex is deterministic — a repeated (block, j) is byte-identical', () => {
    const rand = mulberry32(0x9010)
    const data = Array.from({ length: 8 }, () => randomBytes(rand, 50))
    const a = rsParityForIndex(data, 8, 100, 50)
    const b = rsParityForIndex(data, 8, 100, 50)
    expect(a).toEqual(b)
    // Distinct indices give distinct rows (and, for random data,
    // distinct payloads).
    expect(rsParityForIndex(data, 8, 101, 50)).not.toEqual(a)
  })

  it('reconstructs from mixes of DATA and extended parity (j ≥ M, incl. j = 255 − K)', () => {
    for (const profile of [PROFILES.reliable, PROFILES.balanced, PROFILES.fast]) {
      const { k, m } = profile
      const p = 64
      const rand = mulberry32(0x9100 + k * 64 + m)
      const data = Array.from({ length: k }, () => randomBytes(rand, p))
      const maxJ = 255 - k
      // Keep every third DATA frame; fill the rest with extended
      // parity at consecutive indices from M, plus the maximum index.
      const keptData: number[] = []
      for (let i = 0; i < k; i++) if (i % 3 === 0) keptData.push(i)
      const missing = k - keptData.length
      const parityIdx: number[] = []
      for (let t = 0; t < missing - 1; t++) parityIdx.push(m + t)
      parityIdx.push(maxJ)
      expect(parityIdx.length).toBe(missing)

      const slots = maxJ + 1 // parity slots: one past the largest index
      const shards: (Uint8Array | null)[] = new Array(k + slots).fill(null)
      for (const i of keptData) shards[i] = data[i]
      for (const j of parityIdx) shards[k + j] = rsParityForIndex(data, k, j, p)
      expectChunksEqual(rsReconstruct(shards, k, slots), data)

      // One frame fewer than K (drop the max-index parity) → null.
      shards[k + maxJ] = null
      expect(rsReconstruct(shards, k, slots)).toBeNull()
    }
  })

  it('reconstructs from a random mix of cycle-1 and extended parity', () => {
    const { k, m } = PROFILES.balanced
    const p = 64
    const rand = mulberry32(0x9200)
    const pool: number[] = []
    for (let j = 0; j < m + 16; j++) pool.push(j)
    pool.push(255 - k)
    for (let trial = 0; trial < 25; trial++) {
      const data = Array.from({ length: k }, () => randomBytes(rand, p))
      // A random K-subset of all frames (DATA ∪ parity pool).
      const frames: { slot: number; payload: Uint8Array }[] = []
      for (let i = 0; i < k; i++) frames.push({ slot: i, payload: data[i] })
      for (const j of pool) {
        frames.push({ slot: k + j, payload: rsParityForIndex(data, k, j, p) })
      }
      for (let i = frames.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1))
        ;[frames[i], frames[j]] = [frames[j], frames[i]]
      }
      const slots = 256 - k
      const shards: (Uint8Array | null)[] = new Array(k + slots).fill(null)
      for (const f of frames.slice(0, k)) shards[f.slot] = f.payload
      expectChunksEqual(rsReconstruct(shards, k, slots), data)
    }
  })

  it('last block: virtual chunks plus extended parity reconstruct', () => {
    // Balanced parameters; K′ = 13 real chunks (last one short), the
    // rest virtual. 10 DATA + 3 extended parity (one at the maximum
    // index) + 19 virtuals = K frames.
    const rand = mulberry32(0x9300)
    const { k, m, payloadSize: p } = PROFILES.balanced
    const kp = 13
    const real: Uint8Array[] = []
    for (let i = 0; i < kp - 1; i++) real.push(randomBytes(rand, p))
    real.push(randomBytes(rand, 400))
    const paddedReal = real.map((chunk) => {
      const out = new Uint8Array(p)
      out.set(chunk)
      return out
    })
    const expected = [...paddedReal]
    while (expected.length < k) expected.push(new Uint8Array(p))

    const slots = 256 - k
    const shards: (Uint8Array | null)[] = new Array(k + slots).fill(null)
    for (let i = 0; i < 10; i++) shards[i] = real[i]
    for (let i = kp; i < k; i++) shards[i] = new Uint8Array(p) // virtuals
    for (const j of [m, m + 5, 255 - k]) {
      shards[k + j] = rsParityForIndex(real, k, j, p)
    }
    expectChunksEqual(rsReconstruct(shards, k, slots), expected)
  })

  it('rejects parity indices outside 0..255 − K', () => {
    const rand = mulberry32(0x9400)
    const data = Array.from({ length: 4 }, () => randomBytes(rand, 16))
    expect(() => rsParityForIndex(data, 4, 252)).toThrow(RangeError) // 4 + 252 > 255
    expect(() => rsParityForIndex(data, 4, -1)).toThrow(RangeError)
    expect(rsParityForIndex(data, 4, 251)).toHaveLength(16) // 4 + 251 = 255: the maximum
    expect(() => rsParityForIndex(data, 33, 0)).toThrow(RangeError) // k > 32
    expect(() =>
      rsReconstruct(new Array(4 + 253).fill(null), 4, 253),
    ).toThrow(RangeError) // slot count beyond the index space
  })
})
