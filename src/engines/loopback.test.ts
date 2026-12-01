/**
 * Loopback simulation test (05 §5.3): the end-to-end proof without
 * devices. Test files are generated with a seeded PRNG, framed with
 * the protocol layer directly, and fed to `ReceiverEngine.acceptFrame`
 * over multiple cycles through a scripted channel model (drops,
 * duplicates, CRC-killing corruption, small-window shuffle). The
 * engine must reach the verified state with the source file's exact
 * bytes — and must *not* produce a file when a block is unrecoverable.
 *
 * Runs headlessly in Node: the engine's camera is never started, and
 * verification uses WebCrypto (globalThis.crypto) as in the browser.
 */

import { describe, expect, it, vi } from 'vitest'
import {
  FrameType,
  PROFILES,
  decodeFrame,
  encodeData,
  encodeMeta,
  encodeParity,
  isFrameError,
  segmentFile,
  type MetaFrame,
  type MetaInfo,
  type Profile,
  type ProfileId,
} from '../protocol/format'
import { rsEncodeBlock } from '../protocol/rs'
import { sha256 } from '../protocol/sha256'
import { ReceiverEngine } from './receiverEngine'
import { SenderEngine } from './senderEngine'

// ------------------------------------------------------------ helpers

/** Deterministic PRNG (mulberry32) so the suite never flakes. */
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

const SESSION_ID = 0x00c0ffee

/** Build one full sender cycle of wire frames for `data` (01 §7 order). */
function buildCycle(data: Uint8Array, profile: Profile, sessionId = SESSION_ID): Uint8Array[] {
  const seg = segmentFile(data.length, profile.payloadSize, profile.k)
  const meta: MetaInfo = {
    fileSize: data.length,
    chunkPayloadSize: profile.payloadSize,
    k: profile.k,
    m: profile.m,
    blockCount: seg.blockCount,
    sha256: sha256(data),
    fileName: 'loopback.bin',
    mimeType: 'application/octet-stream',
  }
  const frames: Uint8Array[] = [encodeMeta(sessionId, meta)]
  const p = profile.payloadSize
  for (let b = 0; b < seg.blockCount; b++) {
    const kb = b === seg.blockCount - 1 ? seg.lastBlockChunks : profile.k
    const chunks: Uint8Array[] = []
    for (let i = 0; i < kb; i++) {
      const start = (b * profile.k + i) * p
      chunks.push(data.subarray(start, Math.min(start + p, data.length)))
    }
    for (let i = 0; i < kb; i++) {
      frames.push(encodeData(sessionId, b, i, chunks[i]))
    }
    const parity = rsEncodeBlock(chunks, profile.k, profile.m, p)
    for (let j = 0; j < profile.m; j++) {
      frames.push(encodeParity(sessionId, b, j, parity[j]))
    }
  }
  return frames
}

interface ChannelOptions {
  dropRate: number
  corruptRate: number
  duplicateRate: number
  shuffleWindow: number
  seed: number
}

/**
 * One pass of the channel over a cycle: drop / corrupt / duplicate
 * per frame (seeded), then shuffle within a small window.
 */
function channelPass(frames: Uint8Array[], opts: ChannelOptions): Uint8Array[] {
  const rand = mulberry32(opts.seed)
  const emitted: Uint8Array[] = []
  for (const frame of frames) {
    if (rand() < opts.dropRate) continue
    if (rand() < opts.corruptRate) {
      const corrupted = frame.slice()
      corrupted[10] ^= 0xff // payload byte; the frame must die at CRC
      emitted.push(corrupted)
      continue
    }
    emitted.push(frame)
    if (rand() < opts.duplicateRate) emitted.push(frame)
  }
  const window = Math.max(1, opts.shuffleWindow)
  const out: Uint8Array[] = []
  for (let i = 0; i < emitted.length; i += window) {
    const slice = emitted.slice(i, i + window)
    for (let j = slice.length - 1; j > 0; j--) {
      const k = Math.floor(rand() * (j + 1))
      ;[slice[j], slice[k]] = [slice[k], slice[j]]
    }
    out.push(...slice)
  }
  return out
}

async function feedUntilComplete(
  engine: ReceiverEngine,
  cycle: Uint8Array[],
  channel: Omit<ChannelOptions, 'seed'>,
  maxCycles = 60,
): Promise<boolean> {
  for (let pass = 0; pass < maxCycles; pass++) {
    for (const frame of channelPass(cycle, { ...channel, seed: 1000 + pass })) {
      engine.acceptFrame(frame)
    }
    const phase = engine.getState().session?.phase
    if (phase === 'complete' || phase === 'hash-mismatch') {
      return phase === 'complete'
    }
  }
  // A verification may still be in flight after the final pass.
  await vi.waitFor(
    () => {
      expect(engine.getState().session?.phase).not.toBe('verifying')
    },
    { timeout: 5000, interval: 5 },
  ).catch(() => {})
  return engine.getState().session?.phase === 'complete'
}

async function resultBytes(engine: ReceiverEngine): Promise<Uint8Array> {
  const result = engine.getState().session?.result
  expect(result).not.toBeNull()
  return new Uint8Array(await result!.blob.arrayBuffer())
}

// ------------------------------------------------------------ tests

const profileCases: { id: ProfileId; size: number }[] = [
  { id: 'reliable', size: 9_000 }, // 2 blocks (8,000 + 1,000)
  { id: 'balanced', size: 30_000 }, // 2 blocks (25,600 + 4,400)
  { id: 'fast', size: 40_000 }, // 2 blocks (38,400 + 1,600)
]

describe('loopback simulation', () => {
  for (const { id, size } of profileCases) {
    it(`${id}: clean channel, single cycle`, async () => {
      const data = randomBytes(mulberry32(42), size)
      const engine = new ReceiverEngine()
      const cycle = buildCycle(data, PROFILES[id])
      for (const frame of cycle) engine.acceptFrame(frame)
      await vi.waitFor(
        () => expect(engine.getState().session?.phase).toBe('complete'),
        { timeout: 5000, interval: 5 },
      )
      expect(await resultBytes(engine)).toEqual(data)
      expect(engine.getState().session?.progress).toBe(1)
      engine.dispose()
    })

    it(`${id}: 15% drop + duplicates + shuffle`, async () => {
      const data = randomBytes(mulberry32(43), size)
      const engine = new ReceiverEngine()
      const cycle = buildCycle(data, PROFILES[id])
      const ok = await feedUntilComplete(engine, cycle, {
        dropRate: 0.15,
        corruptRate: 0,
        duplicateRate: 0.3,
        shuffleWindow: 5,
      })
      expect(ok).toBe(true)
      expect(await resultBytes(engine)).toEqual(data)
      expect(engine.getState().stats.duplicateFrames).toBeGreaterThan(0)
      engine.dispose()
    })

    it(`${id}: 30% drop + 5% corruption`, async () => {
      const data = randomBytes(mulberry32(44), size)
      const engine = new ReceiverEngine()
      const cycle = buildCycle(data, PROFILES[id])
      const ok = await feedUntilComplete(engine, cycle, {
        dropRate: 0.3,
        corruptRate: 0.05,
        duplicateRate: 0.1,
        shuffleWindow: 4,
      })
      expect(ok).toBe(true)
      expect(await resultBytes(engine)).toEqual(data)
      // Corrupted frames died at the CRC and were counted, not stored.
      expect(engine.getState().stats.crcFailures).toBeGreaterThan(0)
      engine.dispose()
    })
  }

  it('frames arriving before META are buffered and adopted', async () => {
    const data = randomBytes(mulberry32(45), 9_000)
    const engine = new ReceiverEngine()
    const cycle = buildCycle(data, PROFILES.reliable)
    const [meta, ...rest] = cycle
    // All DATA/PARITY frames first, META last.
    for (const frame of rest) engine.acceptFrame(frame)
    expect(engine.getState().session?.meta).toBeNull()
    expect(engine.getState().session?.framesHeld).toBeGreaterThan(0)
    engine.acceptFrame(meta)
    await vi.waitFor(
      () => expect(engine.getState().session?.phase).toBe('complete'),
      { timeout: 5000, interval: 5 },
    )
    expect(await resultBytes(engine)).toEqual(data)
    engine.dispose()
  })

  it('parity alone can reconstruct a block (erasures up to M)', async () => {
    const data = randomBytes(mulberry32(46), 8_000) // exactly one Reliable block
    const profile = PROFILES.reliable
    const engine = new ReceiverEngine()
    const cycle = buildCycle(data, profile)
    // Drop the first M DATA frames of the block; parity must cover.
    let dropped = 0
    for (const frame of cycle) {
      const isData = frame[2] === 0x12
      if (isData && dropped < profile.m) {
        dropped++
        continue
      }
      engine.acceptFrame(frame)
    }
    await vi.waitFor(
      () => expect(engine.getState().session?.phase).toBe('complete'),
      { timeout: 5000, interval: 5 },
    )
    expect(await resultBytes(engine)).toEqual(data)
    engine.dispose()
  })

  it('negative: a block held below K distinct frames never completes', async () => {
    const data = randomBytes(mulberry32(47), 9_000)
    const profile = PROFILES.reliable
    const engine = new ReceiverEngine()
    const cycle = buildCycle(data, profile)
    // Withhold block 0's frames beyond K−1 distinct ones, forever:
    // deliver META, all of block 1, and only K−1 distinct block-0
    // frames, repeated over several cycles.
    const block0 = cycle.filter((f) => {
      if (f[2] === 0x11) return false // META handled separately
      const view = new DataView(f.buffer, f.byteOffset)
      return view.getUint32(7, true) === 0
    })
    const meta = cycle[0]
    const others = cycle.filter((f) => !block0.includes(f) && f !== meta)
    const subset = block0.slice(0, profile.k - 1)
    for (let pass = 0; pass < 3; pass++) {
      engine.acceptFrame(meta)
      for (const frame of [...subset, ...others]) engine.acceptFrame(frame)
    }
    const state = engine.getState()
    expect(state.session?.phase).toBe('collecting')
    expect(state.session?.result).toBeNull()
    expect(state.session?.blocks[0].decoded).toBe(false)
    expect(state.session?.blocks[1].decoded).toBe(true)
    expect(state.session?.framesNeeded).toBeGreaterThanOrEqual(1)
    engine.dispose()
  })

  it('mixed sessions under one ID surface as a hash mismatch, not a file', async () => {
    const rand = mulberry32(48)
    const dataA = randomBytes(rand, 8_000)
    const dataB = randomBytes(rand, 8_000)
    const profile = PROFILES.reliable
    const engine = new ReceiverEngine()
    const cycleA = buildCycle(dataA, profile)
    const cycleB = buildCycle(dataB, profile)
    // META of A, but block 0 entirely from B (same session ID).
    engine.acceptFrame(cycleA[0])
    for (const frame of cycleB.slice(1)) engine.acceptFrame(frame)
    await vi.waitFor(
      () => expect(engine.getState().session?.phase).toBe('hash-mismatch'),
      { timeout: 5000, interval: 5 },
    )
    expect(engine.getState().session?.result).toBeNull()
    engine.dispose()
  })

  it('lastFrame tracks the latest accepted frame, duplicates marked (04 §5.4)', () => {
    const data = randomBytes(mulberry32(51), 9_000)
    const engine = new ReceiverEngine()
    const cycle = buildCycle(data, PROFILES.reliable)
    expect(engine.getState().lastFrame).toBeNull()

    const [meta, firstData, secondData] = cycle
    engine.acceptFrame(meta)
    let last = engine.getState().lastFrame
    expect(last?.type).toBe('META')
    expect(last?.wasDuplicate).toBe(false)

    engine.acceptFrame(meta) // duplicate META: first copy wins
    last = engine.getState().lastFrame
    expect(last?.type).toBe('META')
    expect(last?.wasDuplicate).toBe(true)

    engine.acceptFrame(firstData)
    last = engine.getState().lastFrame
    expect(last?.type).toBe('DATA')
    expect(last?.blockIndex).toBe(0)
    expect(last?.frameIndex).toBe(0)
    expect(last?.wasDuplicate).toBe(false)
    expect(last?.at).toBeGreaterThan(0)

    engine.acceptFrame(firstData) // duplicate DATA frame
    last = engine.getState().lastFrame
    expect(last?.type).toBe('DATA')
    expect(last?.wasDuplicate).toBe(true)

    engine.acceptFrame(secondData)
    last = engine.getState().lastFrame
    expect(last?.frameIndex).toBe(1)
    expect(last?.wasDuplicate).toBe(false)
    engine.dispose()
  })

  it('after a hash mismatch, a different file under the same session ID completes (01 §8.4)', async () => {
    const rand = mulberry32(52)
    const dataA = randomBytes(rand, 8_000)
    const dataB = randomBytes(rand, 8_000)
    const profile = PROFILES.reliable
    const engine = new ReceiverEngine()
    const cycleA = buildCycle(dataA, profile)
    const cycleB = buildCycle(dataB, profile)
    // A's META + B's block under one session ID: every frame is
    // CRC-valid, all blocks reconstruct, the hash cannot match.
    engine.acceptFrame(cycleA[0])
    for (const frame of cycleB.slice(1)) engine.acceptFrame(frame)
    await vi.waitFor(
      () => expect(engine.getState().session?.phase).toBe('hash-mismatch'),
      { timeout: 5000, interval: 5 },
    )
    expect(engine.getState().session?.result).toBeNull()
    // §8.4: the session's state — META included — was discarded; the
    // failed file's name survives only as display state.
    expect(engine.getState().session?.meta).toBeNull()
    expect(engine.getState().mismatchFileName).toBe('loopback.bin')

    // B's own cycle under the SAME session ID is a fresh transfer:
    // its META is adopted (not ignored as a duplicate of the
    // discarded one) and the file completes.
    for (const frame of cycleB) engine.acceptFrame(frame)
    await vi.waitFor(
      () => expect(engine.getState().session?.phase).toBe('complete'),
      { timeout: 5000, interval: 5 },
    )
    expect(await resultBytes(engine)).toEqual(dataB)
    expect(engine.getState().mismatchFileName).toBeNull()
    engine.dispose()
  })

  it('sender profile change mid-setup: receiver switches and completes the file', async () => {
    const data = randomBytes(mulberry32(53), 9_000)
    const sender = new SenderEngine()
    await sender.loadFile(
      new File([new Uint8Array(data)], 'e2e.bin', {
        type: 'application/octet-stream',
      }),
    )
    const metaFrameOf = (): MetaFrame => {
      const frame = decodeFrame(sender.getCurrentFrame()?.bytes ?? new Uint8Array())
      expect(isFrameError(frame)).toBe(false)
      expect(frame.type).toBe(FrameType.Meta)
      return frame as MetaFrame
    }
    const oldSessionId = metaFrameOf().sessionId

    // The reported flow: stop the run, change the profile. The
    // replan must present a NEW session ID (01 §3.5/§4.1).
    sender.start()
    sender.stop()
    sender.setProfile('fast')
    const newMeta = metaFrameOf()
    expect(newMeta.sessionId).not.toBe(oldSessionId)
    expect(newMeta.meta.chunkPayloadSize).toBe(PROFILES.fast.payloadSize)

    const receiver = new ReceiverEngine()
    // The receiver had adopted the old (Balanced) transfer.
    const oldCycle = buildCycle(data, PROFILES.balanced, oldSessionId)
    for (const frame of oldCycle.slice(0, 6)) receiver.acceptFrame(frame)
    expect(receiver.getState().session?.sessionId).toBe(oldSessionId)

    // New-profile frames arrive under the new session ID: the
    // receiver prompts, the user switches, the file completes.
    const newCycle = buildCycle(data, PROFILES.fast, newMeta.sessionId)
    for (const frame of newCycle.slice(0, 6)) receiver.acceptFrame(frame)
    expect(receiver.getState().pendingSessionPrompt?.sessionId).toBe(
      newMeta.sessionId,
    )
    receiver.confirmSessionSwitch(true)
    for (const frame of newCycle) receiver.acceptFrame(frame)
    await vi.waitFor(
      () => expect(receiver.getState().session?.phase).toBe('complete'),
      { timeout: 5000, interval: 5 },
    )
    expect(await resultBytes(receiver)).toEqual(data)
    sender.dispose()
    receiver.dispose()
  })

  it('empty file completes from META alone', async () => {
    const engine = new ReceiverEngine()
    const cycle = buildCycle(new Uint8Array(0), PROFILES.balanced)
    expect(cycle).toHaveLength(1)
    engine.acceptFrame(cycle[0])
    await vi.waitFor(
      () => expect(engine.getState().session?.phase).toBe('complete'),
      { timeout: 5000, interval: 5 },
    )
    const bytes = await resultBytes(engine)
    expect(bytes).toHaveLength(0)
    engine.dispose()
  })

  it('a second session prompts instead of merging; declining keeps the first', async () => {
    const dataA = randomBytes(mulberry32(49), 9_000)
    const dataB = randomBytes(mulberry32(50), 9_000)
    const engine = new ReceiverEngine()
    const cycleA = buildCycle(dataA, PROFILES.reliable, 111)
    const cycleB = buildCycle(dataB, PROFILES.reliable, 222)
    // Start A (META + a few frames), then B's frames arrive.
    for (const frame of cycleA.slice(0, 6)) engine.acceptFrame(frame)
    for (const frame of cycleB.slice(0, 6)) engine.acceptFrame(frame)
    expect(engine.getState().pendingSessionPrompt?.sessionId).toBe(222)
    // The prompt carries the incoming file's name and size (04 §5.6).
    expect(engine.getState().pendingSessionPrompt?.fileName).toBe('loopback.bin')
    expect(engine.getState().pendingSessionPrompt?.fileSize).toBe(9_000)
    expect(engine.getState().session?.sessionId).toBe(111)
    engine.confirmSessionSwitch(false)
    expect(engine.getState().pendingSessionPrompt).toBeNull()
    // A still completes from its own frames.
    for (const frame of cycleA) engine.acceptFrame(frame)
    await vi.waitFor(
      () => expect(engine.getState().session?.phase).toBe('complete'),
      { timeout: 5000, interval: 5 },
    )
    expect(await resultBytes(engine)).toEqual(dataA)
    engine.dispose()
  })
})
