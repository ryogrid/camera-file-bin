/**
 * Extended-parity receiver tests (speed-up B; amended 01 §8.2,
 * 03 §7.1): PARITY frames are valid for storage iff their index is
 * ≤ 255 − K — not bounded by META's M, which describes cycle 1
 * only. From cycle 2 the sender emits fresh parity with indices
 * continuing past M; the engine must store, count, adopt (pre-META
 * and foreign-session buffers), and reconstruct from them.
 */

import { describe, expect, it, vi } from 'vitest'
import {
  encodeData,
  encodeMeta,
  encodeParity,
  type MetaInfo,
} from '../protocol/format'
import { gfMul, rsCoefficients } from '../protocol/rs'
import { sha256 } from '../protocol/sha256'
import { ReceiverEngine } from './receiverEngine'

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function randomBytes(rand: () => number, length: number): Uint8Array {
  const out = new Uint8Array(length)
  for (let i = 0; i < length; i++) out[i] = Math.floor(rand() * 256)
  return out
}

/** True Cauchy parity payload for index j over full-length chunks. */
function parityFor(chunks: Uint8Array[], k: number, j: number): Uint8Array {
  const p = chunks[0].length
  const row = rsCoefficients(k, j + 1)[j]
  const out = new Uint8Array(p)
  for (let i = 0; i < chunks.length; i++) {
    const c = row[i]
    if (c === 0) continue
    for (let t = 0; t < p; t++) out[t] ^= gfMul(c, chunks[i][t])
  }
  return out
}

interface Fixture {
  data: Uint8Array
  chunks: Uint8Array[]
  meta: MetaInfo
}

function fixture(seed: number, k: number, m: number, p: number): Fixture {
  const rand = mulberry32(seed)
  const data = randomBytes(rand, k * p)
  const chunks: Uint8Array[] = []
  for (let i = 0; i < k; i++) chunks.push(data.subarray(i * p, (i + 1) * p))
  return {
    data,
    chunks,
    meta: {
      fileSize: data.length,
      chunkPayloadSize: p,
      k,
      m,
      blockCount: 1,
      sha256: sha256(data),
      fileName: 'extended.bin',
      mimeType: 'application/octet-stream',
    },
  }
}

describe('ReceiverEngine extended parity (amended 01 §8.2)', () => {
  it('reconstructs a block from DATA plus extended parity past M', async () => {
    const session = 0x1111
    const { data, chunks, meta } = fixture(42, 8, 2, 100)
    const engine = new ReceiverEngine()
    engine.acceptFrame(encodeMeta(session, meta))
    // Only 3 of 8 DATA frames; the rest of the block arrives as
    // extended parity with indices 2..6 (M = 2, so all are past M).
    for (let i = 0; i < 3; i++) {
      engine.acceptFrame(encodeData(session, 0, i, chunks[i]))
    }
    for (let j = 2; j <= 6; j++) {
      engine.acceptFrame(encodeParity(session, 0, j, parityFor(chunks, 8, j)))
    }
    await vi.waitFor(() =>
      expect(engine.getState().session?.phase).toBe('complete'),
    )
    const result = engine.getState().session?.result
    expect(result?.size).toBe(data.length)
    const bytes = new Uint8Array(await result!.blob.arrayBuffer())
    expect(bytes).toEqual(data)
    engine.dispose()
  })

  it('accepts parity index 255 − K and drops index 256 − K', () => {
    const session = 0x2222
    const { meta } = fixture(7, 32, 4, 50)
    const engine = new ReceiverEngine()
    engine.acceptFrame(encodeMeta(session, meta))
    const payload = new Uint8Array(50)
    engine.acceptFrame(encodeParity(session, 0, 255 - 32, payload))
    let state = engine.getState()
    expect(state.session?.framesHeld).toBe(1)
    expect(state.stats.invalidFrames).toBe(0)
    // One past the end of the index space: dropped as invalid.
    engine.acceptFrame(encodeParity(session, 0, 256 - 32, payload))
    state = engine.getState()
    expect(state.session?.framesHeld).toBe(1)
    expect(state.stats.invalidFrames).toBe(1)
    // The accepted slot is a normal slot: a re-send is a duplicate.
    engine.acceptFrame(encodeParity(session, 0, 255 - 32, payload))
    state = engine.getState()
    expect(state.session?.framesHeld).toBe(1)
    expect(state.stats.duplicateFrames).toBe(1)
    engine.dispose()
  })

  it('completes a block from extended parity alone, all indices ≥ 32', async () => {
    // Balanced parameters (K = 32, M = 8): no DATA at all, and the
    // 32 frames that complete the block are parity indices 40..71 —
    // every one of them past the old < 32 truncation bound, so this
    // pins the full-slot-space RS call (no bounded fallback).
    const session = 0x4444
    const { data, chunks, meta } = fixture(23, 32, 8, 800)
    const engine = new ReceiverEngine()
    engine.acceptFrame(encodeMeta(session, meta))
    for (let j = 40; j <= 71; j++) {
      engine.acceptFrame(encodeParity(session, 0, j, parityFor(chunks, 32, j)))
    }
    await vi.waitFor(() =>
      expect(engine.getState().session?.phase).toBe('complete'),
    )
    const result = engine.getState().session?.result
    expect(result?.size).toBe(data.length)
    const bytes = new Uint8Array(await result!.blob.arrayBuffer())
    expect(bytes).toEqual(data)
    engine.dispose()
  })

  it('adopts pre-META extended parity when META arrives', () => {
    const session = 0x3333
    const { chunks, meta } = fixture(9, 8, 2, 100)
    const engine = new ReceiverEngine()
    engine.acceptFrame(encodeParity(session, 0, 5, parityFor(chunks, 8, 5)))
    engine.acceptFrame(encodeData(session, 0, 0, chunks[0]))
    let state = engine.getState()
    expect(state.session?.meta).toBeNull()
    expect(state.session?.framesHeld).toBe(2) // the pending buffer
    engine.acceptFrame(encodeMeta(session, meta))
    state = engine.getState()
    expect(state.session?.framesHeld).toBe(2) // adopted, not dropped
    expect(state.stats.invalidFrames).toBe(0)
    expect(state.stats.droppedFrames).toBe(0)
    engine.dispose()
  })

  it('carries extended parity through a foreign-session switch', async () => {
    const a = fixture(11, 8, 2, 100)
    const b = fixture(12, 8, 2, 100)
    const engine = new ReceiverEngine()
    // Session A gets META + one DATA: progress worth prompting over.
    engine.acceptFrame(encodeMeta(0xaaaa, a.meta))
    engine.acceptFrame(encodeData(0xaaaa, 0, 0, a.chunks[0]))
    // Session B appears with META and an extended parity frame.
    engine.acceptFrame(encodeMeta(0xbbbb, b.meta))
    engine.acceptFrame(encodeParity(0xbbbb, 0, 3, parityFor(b.chunks, 8, 3)))
    expect(engine.getState().pendingSessionPrompt?.sessionId).toBe(0xbbbb)
    engine.confirmSessionSwitch(true)
    let state = engine.getState()
    expect(state.session?.sessionId).toBe(0xbbbb)
    expect(state.session?.framesHeld).toBe(1) // the extended parity, adopted
    // The rest of B arrives as DATA; with the held parity that is
    // 8 distinct frames and the block completes.
    for (let i = 0; i < 7; i++) {
      engine.acceptFrame(encodeData(0xbbbb, 0, i, b.chunks[i]))
    }
    await vi.waitFor(() =>
      expect(engine.getState().session?.phase).toBe('complete'),
    )
    state = engine.getState()
    const bytes = new Uint8Array(await state.session!.result!.blob.arrayBuffer())
    expect(bytes).toEqual(b.data)
    engine.dispose()
  })
})
