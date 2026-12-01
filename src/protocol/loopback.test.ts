import { describe, expect, it } from 'vitest'
import {
  FrameType,
  PROFILES,
  checkFrameAgainstMeta,
  chunkLength,
  decodeFrame,
  encodeData,
  encodeMeta,
  encodeParity,
  isFrameError,
  segmentFile,
  type Frame,
  type MetaInfo,
  type Profile,
} from './format'
import { rsEncodeBlock, rsReconstruct } from './rs'
import { bytesToHex, sha256 } from './sha256'
import { mulberry32, randomBytes } from './testUtils'

const SESSION = 0x0ddc0de

// ------------------------------------------------------------- Sender (test)

/** One full sender cycle of §7 (META first, then per block DATA + PARITY). */
function buildCycle(file: Uint8Array, profile: Profile, sessionId: number): Uint8Array[] {
  const { payloadSize: p, k, m } = profile
  const seg = segmentFile(file.length, p, k)
  const meta: MetaInfo = {
    fileSize: file.length,
    chunkPayloadSize: p,
    k,
    m,
    blockCount: seg.blockCount,
    sha256: sha256(file),
    fileName: 'payload.bin',
    mimeType: 'application/octet-stream',
  }
  const frames: Uint8Array[] = [encodeMeta(sessionId, meta)]
  for (let b = 0; b < seg.blockCount; b++) {
    const realChunks = b < seg.blockCount - 1 ? k : seg.lastBlockChunks
    const chunks: Uint8Array[] = []
    for (let i = 0; i < realChunks; i++) {
      const start = (b * k + i) * p
      const chunk = file.subarray(start, Math.min(start + p, file.length))
      chunks.push(chunk)
      frames.push(encodeData(sessionId, b, i, chunk))
    }
    const parity = rsEncodeBlock(chunks, k, m, p)
    for (let j = 0; j < m; j++) {
      frames.push(encodeParity(sessionId, b, j, parity[j]))
    }
  }
  return frames
}

// ------------------------------------------------------------ Channel (test)

interface ChannelOptions {
  dropRate: number
  corruptRate: number
  duplicateRate: number
  shuffleWindow: number
}

/** Scripted lossy channel: drops, bit corruption, duplication, reordering. */
function runChannel(
  frames: Uint8Array[],
  rand: () => number,
  options: ChannelOptions,
): Uint8Array[] {
  const delivered: Uint8Array[] = []
  for (const frame of frames) {
    if (rand() < options.dropRate) continue
    if (rand() < options.corruptRate) {
      const corrupted = frame.slice()
      corrupted[Math.floor(rand() * corrupted.length)] ^= 0x40
      delivered.push(corrupted)
      continue
    }
    delivered.push(frame)
    if (rand() < options.duplicateRate) delivered.push(frame)
  }
  const window = Math.max(1, options.shuffleWindow)
  for (let start = 0; start < delivered.length; start += window) {
    const slice = delivered.slice(start, start + window)
    for (let i = slice.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1))
      ;[slice[i], slice[j]] = [slice[j], slice[i]]
    }
    delivered.splice(start, slice.length, ...slice)
  }
  return delivered
}

// ----------------------------------------------------------- Receiver (test)

/**
 * A receiver written against the protocol APIs only, following §8:
 * frames are collected per session (before META too), validated against
 * META when it arrives, blocks are reconstructed with rsReconstruct
 * (virtual zero chunks for the last block), and completion requires the
 * whole-file SHA-256 to match META (§8.4).
 */
class TestReceiver {
  private sessionId: number | null = null
  private meta: MetaInfo | null = null
  private pending: Frame[] = []
  private slots = new Map<number, (Uint8Array | null)[]>()
  private reconstructed = new Map<number, Uint8Array[]>()
  rejected = 0

  accept(bytes: Uint8Array): void {
    const decoded = decodeFrame(bytes)
    if (isFrameError(decoded) || decoded.type === 'reserved') {
      this.rejected++
      return
    }
    if (this.sessionId === null) this.sessionId = decoded.sessionId
    if (decoded.sessionId !== this.sessionId) return
    if (decoded.type === FrameType.Meta) {
      if (this.meta) return // first valid META wins (§4.1)
      this.meta = decoded.meta
      const buffered = this.pending
      this.pending = []
      for (const frame of buffered) this.store(frame)
      return
    }
    if (decoded.type === FrameType.Status) return
    if (!this.meta) {
      this.pending.push(decoded) // §8.2: collect before META
      return
    }
    this.store(decoded)
  }

  private store(frame: Frame): void {
    const meta = this.meta
    if (!meta || (frame.type !== FrameType.Data && frame.type !== FrameType.Parity)) return
    if (checkFrameAgainstMeta(meta, frame) !== null) return
    let block = this.slots.get(frame.blockIndex)
    if (!block) {
      block = new Array<Uint8Array | null>(meta.k + meta.m).fill(null)
      this.slots.set(frame.blockIndex, block)
    }
    const slotIndex =
      frame.type === FrameType.Data ? frame.frameIndex : meta.k + frame.parityIndex
    if (block[slotIndex] === null) {
      block[slotIndex] = frame.payload // first copy wins (§8.2)
    }
    this.tryReconstruct(frame.blockIndex)
  }

  private tryReconstruct(blockIndex: number): void {
    const meta = this.meta
    if (!meta || this.reconstructed.has(blockIndex)) return
    const block = this.slots.get(blockIndex)
    if (!block) return
    const shards = block.slice()
    if (blockIndex === meta.blockCount - 1) {
      // Virtual chunks of the last block count as received (§5.3).
      const seg = segmentFile(meta.fileSize, meta.chunkPayloadSize, meta.k)
      for (let i = seg.lastBlockChunks; i < meta.k; i++) {
        shards[i] = new Uint8Array(meta.chunkPayloadSize)
      }
    }
    const chunks = rsReconstruct(shards, meta.k, meta.m)
    if (chunks) this.reconstructed.set(blockIndex, chunks)
  }

  /** The reassembled file once §8.4 completion holds, else null. */
  completedFile(): Uint8Array | null {
    const meta = this.meta
    if (!meta) return null
    if (this.reconstructed.size !== meta.blockCount) return null
    const out = new Uint8Array(meta.fileSize)
    let offset = 0
    for (let b = 0; b < meta.blockCount; b++) {
      const chunks = this.reconstructed.get(b)!
      for (let i = 0; i < meta.k; i++) {
        const length = chunkLength(meta.fileSize, meta.chunkPayloadSize, b * meta.k + i)
        if (length === 0) continue
        out.set(chunks[i].subarray(0, length), offset)
        offset += length
      }
    }
    if (offset !== meta.fileSize) return null
    return bytesToHex(sha256(out)) === bytesToHex(meta.sha256) ? out : null
  }
}

// -------------------------------------------------------------------- Tests

function runLoopback(
  fileSize: number,
  profile: Profile,
  channelOptions: ChannelOptions,
  seed: number,
): { cycles: number; receiver: TestReceiver } {
  const rand = mulberry32(seed)
  const file = randomBytes(rand, fileSize)
  const cycle = buildCycle(file, profile, SESSION)
  const receiver = new TestReceiver()
  let cycles = 0
  while (receiver.completedFile() === null && cycles < 60) {
    cycles++
    for (const delivered of runChannel(cycle, rand, channelOptions)) {
      receiver.accept(delivered)
    }
  }
  return { cycles, receiver }
}

describe('loopback simulation (05 §5.3)', () => {
  const harsh: ChannelOptions = {
    dropRate: 0.3,
    corruptRate: 0.05,
    duplicateRate: 0.25,
    shuffleWindow: 8,
  }

  it('transfers a multi-block file under a harsh channel, for every profile', () => {
    const cases: { profile: Profile; fileSize: number; seed: number }[] = [
      { profile: PROFILES.reliable, fileSize: 20_000, seed: 101 }, // 40 chunks, 3 blocks
      { profile: PROFILES.balanced, fileSize: 100_000, seed: 202 }, // 125 chunks, 4 blocks
      { profile: PROFILES.fast, fileSize: 100_000, seed: 303 }, // 84 chunks, 3 blocks
    ]
    for (const { profile, fileSize, seed } of cases) {
      const rand = mulberry32(seed)
      const file = randomBytes(rand, fileSize)
      const cycle = buildCycle(file, profile, SESSION)
      const receiver = new TestReceiver()
      let cycles = 0
      while (receiver.completedFile() === null && cycles < 60) {
        cycles++
        for (const delivered of runChannel(cycle, rand, harsh)) {
          receiver.accept(delivered)
        }
      }
      const received = receiver.completedFile()
      expect(received).not.toBeNull()
      expect(received!).toEqual(file)
      expect(cycles).toBeGreaterThan(0)
    }
  })

  it('transfers single-block and tiny files over a clean channel', () => {
    for (const profile of [PROFILES.reliable, PROFILES.balanced, PROFILES.fast]) {
      for (const fileSize of [1, profile.payloadSize, profile.payloadSize + 1, 10_000]) {
        const { cycles, receiver } = runLoopback(
          fileSize,
          profile,
          { dropRate: 0, corruptRate: 0, duplicateRate: 0, shuffleWindow: 1 },
          9000 + fileSize,
        )
        expect(cycles).toBe(1)
        expect(receiver.completedFile()).not.toBeNull()
      }
    }
  })

  it('completes an empty file from META alone (§5.4)', () => {
    const { receiver } = runLoopback(
      0,
      PROFILES.balanced,
      { dropRate: 0, corruptRate: 0, duplicateRate: 0, shuffleWindow: 1 },
      1,
    )
    const received = receiver.completedFile()
    expect(received).not.toBeNull()
    expect(received!.length).toBe(0)
  })

  it('corrupted frames make no progress; the clean cycle then completes', () => {
    const rand = mulberry32(4711)
    const file = randomBytes(rand, 5_000)
    const cycle = buildCycle(file, PROFILES.balanced, SESSION)
    const receiver = new TestReceiver()
    for (const frame of cycle) {
      const corrupted = frame.slice()
      corrupted[10] ^= 0x01
      receiver.accept(corrupted)
    }
    expect(receiver.rejected).toBe(cycle.length)
    expect(receiver.completedFile()).toBeNull()
    for (const frame of cycle) receiver.accept(frame)
    expect(receiver.completedFile()).toEqual(file)
  })

  it('negative case: a block kept below K distinct frames never completes', () => {
    const rand = mulberry32(8080)
    const profile = PROFILES.balanced
    const file = randomBytes(rand, 60_000) // 75 chunks, 3 blocks
    const cycle = buildCycle(file, profile, SESSION)
    const receiver = new TestReceiver()
    // Deliver everything except: block 0's parity, and block 0 DATA
    // frames with index ≥ K−2 — block 0 can never reach K distinct.
    const starved = cycle.filter((frame) => {
      const decoded = decodeFrame(frame)
      if (isFrameError(decoded)) return false
      if (decoded.type === FrameType.Parity && decoded.blockIndex === 0) return false
      if (
        decoded.type === FrameType.Data &&
        decoded.blockIndex === 0 &&
        decoded.frameIndex >= profile.k - 2
      ) {
        return false
      }
      return true
    })
    for (let cycleNo = 0; cycleNo < 5; cycleNo++) {
      for (const frame of starved) receiver.accept(frame)
    }
    expect(receiver.completedFile()).toBeNull()
  })
})
