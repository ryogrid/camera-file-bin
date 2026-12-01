/**
 * SenderEngine — the sending half of the transfer (02-sender-design).
 *
 * Framework-free: the App holds one instance for the page lifetime and
 * React components are views over its snapshots. The engine owns file
 * intake, the streaming SHA-256, the block plan, Reed–Solomon parity
 * (lazy, per block, with a 2-block lookahead window), the frame
 * schedule, the display clock, and the screen wake lock. Rendering
 * goes through the async `CarrierEncoder` of `carrier/carrier.ts`;
 * the engine never learns which symbology is in use.
 *
 * Honesty rule (02 §7.3): the channel is one-way, so state reports
 * cycles completed and the current position — never a delivery
 * percentage.
 */

import {
  MAX_FILE_SIZE,
  PROFILES,
  encodeData,
  encodeMeta,
  encodeParity,
  stripPath,
  type MetaInfo,
  type ProfileId,
} from '../protocol/format'
import { rsEncodeBlock } from '../protocol/rs'
import { Sha256Stream } from '../protocol/sha256'
import {
  META_ROBUSTNESS,
  createCarrierEncoder,
  type CarrierEncoder,
  type CarrierId,
  type CarrierRenderable,
  type CarrierRobustness,
} from '../carrier/carrier'
import {
  buildBlockPlan,
  chunksInBlock,
  cycleLength,
  entryAt,
  type BlockPlan,
  type ScheduleEntry,
} from './schedule'

export type SenderStatus =
  | 'idle'
  | 'preparing'
  | 'ready'
  | 'sending'
  | 'paused'
  | 'stopped'

export interface SenderError {
  kind: 'file-too-large' | 'file-read' | 'encode'
  message: string
}

export interface SenderState {
  state: SenderStatus
  fileName: string | null
  fileSize: number
  /** 0–1 while `preparing` (streaming hash progress); 1 otherwise. */
  prepareProgress: number
  profileId: ProfileId
  carrierId: string
  /** Completed cycles of the current run. */
  cycle: number
  /** Schedule index currently displayed (within the cycle). */
  positionInCycle: number
  /** Frames per cycle, META showings included. */
  cycleLength: number
  /** Estimated seconds for one full cycle at the profile's fps. */
  estimatedCycleSeconds: number
  /** Block index of the displayed frame (0 for META). */
  currentBlock: number
  blockCount: number
  currentFrameKind: 'meta' | 'data' | 'parity'
  /** Configured display rate of the profile. */
  fps: number
  /** Measured paint rate over the trailing window (0 when not sending). */
  measuredFps: number
  /** Fatal error; sending stopped. */
  error: SenderError | null
  /** Non-fatal notice (wake lock denied, …). */
  notice: string | null
}

/** The frame currently on the stage, for the view's renderer. */
export interface CurrentFrame {
  entry: ScheduleEntry
  /** Wire bytes of the frame (null while its block is still loading). */
  bytes: Uint8Array | null
  /** Carrier rendering of the frame (null until encoded). */
  renderable: CarrierRenderable | null
}

const ROBUSTNESS: Record<ProfileId, CarrierRobustness> = {
  reliable: 'high',
  balanced: 'medium',
  fast: 'low',
}

const HASH_SLICE_BYTES = 4 * 1024 * 1024

interface PreparedBlock {
  /** True (unpadded) chunk payloads, K′ of them. */
  chunks: Uint8Array[]
  /** M parity payloads, each exactly P bytes. */
  parity: Uint8Array[]
}

interface WakeLockSentinelLike {
  release(): Promise<void>
  addEventListener?: (type: string, listener: () => void) => void
}

function requestWakeLock(): Promise<WakeLockSentinelLike> | null {
  if (typeof navigator === 'undefined') return null
  const nav = navigator as Navigator & {
    wakeLock?: { request(type: 'screen'): Promise<WakeLockSentinelLike> }
  }
  if (!nav.wakeLock) return null
  try {
    return nav.wakeLock.request('screen')
  } catch {
    return null
  }
}

const raf: (cb: (ts: number) => void) => number =
  typeof requestAnimationFrame === 'function'
    ? (cb) => requestAnimationFrame(cb)
    : (cb) => setTimeout(() => cb(performance.now()), 16) as unknown as number

const cancelRaf: (id: number) => void =
  typeof cancelAnimationFrame === 'function'
    ? (id) => cancelAnimationFrame(id)
    : (id) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>)

function randomSessionId(): number {
  const buf = new Uint32Array(1)
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(buf)
    return buf[0]
  }
  return Math.floor(Math.random() * 0x100000000)
}

export class SenderEngine {
  private listeners = new Set<(s: SenderState) => void>()

  private status: SenderStatus = 'idle'
  private file: File | null = null
  private sessionId = 0
  private meta: MetaInfo | null = null
  private metaFrameBytes: Uint8Array | null = null
  private plan: BlockPlan | null = null
  private profileId: ProfileId = 'balanced'
  private carrierId: CarrierId = 'qr'
  private encoderPromises = new Map<string, Promise<CarrierEncoder>>()
  private prepareProgress = 1
  private error: SenderError | null = null
  private notice: string | null = null

  private blockCache = new Map<number, PreparedBlock>()
  private blockLoading = new Map<number, Promise<PreparedBlock>>()

  // Display clock (02 §5.3): rAF + phase accumulator.
  private rafId: number | null = null
  private lastTickTs: number | null = null
  private phaseMs = 0
  private paintedPosition = -1
  private paintedCycle = 0
  private paintedEntry: ScheduleEntry = { kind: 'meta', block: 0, frame: 0 }
  private paintedBytes: Uint8Array | null = null
  private paintedRenderable: CarrierRenderable | null = null
  private paintTimes: number[] = []

  // Encode-ahead: renderables are prepared one showing ahead of paint.
  private renderableCache = new Map<number, Promise<CarrierRenderable>>()
  private resolvedRenderables = new Map<number, CarrierRenderable>()
  private metaRenderable: CarrierRenderable | null = null

  private wakeLock: WakeLockSentinelLike | null = null
  private prepareSeq = 0
  private disposed = false

  private onVisibilityChange = (): void => {
    if (
      typeof document !== 'undefined' &&
      document.visibilityState === 'visible' &&
      this.status === 'sending'
    ) {
      void this.acquireWakeLock()
    }
  }

  constructor() {
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibilityChange)
    }
  }

  // ------------------------------------------------------------ state

  subscribe(fn: (s: SenderState) => void): () => void {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }

  getState(): SenderState {
    const plan = this.plan
    const len = plan ? cycleLength(plan) : 0
    return {
      state: this.status,
      fileName: this.file ? this.file.name : null,
      fileSize: this.file ? this.file.size : 0,
      prepareProgress: this.prepareProgress,
      profileId: this.profileId,
      carrierId: this.carrierId,
      cycle: this.paintedCycle,
      positionInCycle: this.paintedPosition < 0 ? 0 : this.paintedPosition,
      cycleLength: len,
      estimatedCycleSeconds:
        len === 0 ? 0 : len / PROFILES[this.profileId].fps,
      currentBlock: this.paintedEntry.block,
      blockCount: plan ? plan.blockCount : 0,
      currentFrameKind: this.paintedEntry.kind,
      fps: PROFILES[this.profileId].fps,
      measuredFps: this.measuredFps(),
      error: this.error,
      notice: this.notice,
    }
  }

  /** The frame on the stage (META preview while ready/stopped). */
  getCurrentFrame(): CurrentFrame | null {
    if (!this.metaFrameBytes) return null
    if (this.status === 'sending' || this.status === 'paused') {
      if (this.paintedPosition < 0) return null
      return {
        entry: this.paintedEntry,
        bytes: this.paintedBytes,
        renderable:
          this.paintedRenderable ??
          (this.paintedEntry.kind === 'meta' ? this.metaRenderable : null),
      }
    }
    // ready / stopped: static META preview so the user can aim (02 §6).
    return {
      entry: { kind: 'meta', block: 0, frame: 0 },
      bytes: this.metaFrameBytes,
      renderable: this.metaRenderable,
    }
  }

  private emit(): void {
    if (this.listeners.size === 0) return
    const snapshot = this.getState()
    for (const fn of this.listeners) fn(snapshot)
  }

  private measuredFps(): number {
    if (this.status !== 'sending' && this.status !== 'paused') return 0
    const now = performance.now()
    this.paintTimes = this.paintTimes.filter((t) => now - t <= 2000)
    return this.paintTimes.length / 2
  }

  // ------------------------------------------------------------ intake

  /**
   * Load and prepare a file (02 §2). Accepted only in idle / ready /
   * stopped; rejects while a run is active — changing the file means
   * Stop first, so an accidental drop cannot kill a transfer.
   * Preparation failures are reported through state (`error`), not by
   * rejecting: the promise resolves once preparation has finished or
   * failed.
   */
  async loadFile(file: File): Promise<void> {
    if (
      this.status === 'sending' ||
      this.status === 'paused' ||
      this.status === 'preparing'
    ) {
      throw new Error(
        `loadFile: not accepted while ${this.status}; stop the current transfer first`,
      )
    }
    const seq = ++this.prepareSeq
    this.status = 'preparing'
    this.error = null
    this.notice = null
    this.prepareProgress = file.size === 0 ? 1 : 0
    this.file = file
    this.blockCache.clear()
    this.blockLoading.clear()
    this.renderableCache.clear()
    this.resolvedRenderables.clear()
    this.metaRenderable = null
    this.paintedPosition = -1
    this.paintedRenderable = null
    this.paintedCycle = 0
    this.emit()

    // Size gate, before reading anything (02 §2.2 step 1).
    if (file.size > MAX_FILE_SIZE) {
      const fastSeconds = Math.ceil(file.size / (1200 * 12))
      this.error = {
        kind: 'file-too-large',
        message:
          `This file is ${(file.size / (1024 * 1024)).toFixed(1)} MiB; the limit is ` +
          `${MAX_FILE_SIZE / (1024 * 1024)} MiB (the receiver must hold the file in memory). ` +
          `Even at the Fast profile it would take ≈${fastSeconds} s per cycle.`,
      }
      this.file = null
      this.status = 'idle'
      this.emit()
      return
    }

    // Fresh session ID per preparation (01 §3.5).
    this.sessionId = randomSessionId()

    // Streaming hash (02 §2.2 step 2): 4 MiB slices into a pure-TS
    // incremental SHA-256 — SubtleCrypto has no incremental API.
    let digest: Uint8Array
    try {
      const stream = new Sha256Stream()
      if (file.size === 0) {
        digest = stream.digest()
      } else {
        let offset = 0
        while (offset < file.size) {
          const slice = file.slice(offset, offset + HASH_SLICE_BYTES)
          const buf = await slice.arrayBuffer()
          if (seq !== this.prepareSeq || this.disposed) return
          stream.update(new Uint8Array(buf))
          offset += buf.byteLength
          this.prepareProgress = offset / file.size
          this.emit()
        }
        digest = stream.digest()
      }
    } catch {
      if (seq !== this.prepareSeq || this.disposed) return
      this.error = { kind: 'file-read', message: 'The file could not be read.' }
      this.file = null
      this.status = 'idle'
      this.emit()
      return
    }
    if (seq !== this.prepareSeq || this.disposed) return

    const profile = PROFILES[this.profileId]
    this.meta = {
      fileSize: file.size,
      chunkPayloadSize: profile.payloadSize,
      k: profile.k,
      m: profile.m,
      blockCount: 0, // filled below
      sha256: digest,
      fileName: stripPath(file.name),
      mimeType: file.type ?? '',
    }
    this.plan = buildBlockPlan(
      file.size,
      profile.payloadSize,
      profile.k,
      profile.m,
      profile.fps,
    )
    this.meta.blockCount = this.plan.blockCount
    this.metaFrameBytes = encodeMeta(this.sessionId, this.meta)
    this.prepareProgress = 1
    this.paintedEntry = { kind: 'meta', block: 0, frame: 0 }
    this.paintedBytes = this.metaFrameBytes
    this.status = 'ready'
    this.emit()

    // Prepare the META preview rendering (not on the critical path).
    void this.renderableFor(0)
      .then((r) => {
        if (seq === this.prepareSeq && !this.disposed) {
          this.metaRenderable = r
          this.emit()
        }
      })
      .catch(() => {
        // Preview encode failure surfaces again, fatally, at start().
      })
  }

  /** Discard the loaded file and return to idle (ready/stopped only). */
  removeFile(): void {
    if (this.status !== 'ready' && this.status !== 'stopped' && this.status !== 'idle') {
      return
    }
    this.prepareSeq++
    this.file = null
    this.meta = null
    this.metaFrameBytes = null
    this.plan = null
    this.blockCache.clear()
    this.blockLoading.clear()
    this.renderableCache.clear()
    this.resolvedRenderables.clear()
    this.metaRenderable = null
    this.paintedPosition = -1
    this.paintedRenderable = null
    this.paintedCycle = 0
    this.error = null
    this.notice = null
    this.status = 'idle'
    this.emit()
  }

  // ------------------------------------------------------------ settings

  /** Profile change: ready/stopped only (02 §6); re-runs planning. */
  setProfile(id: ProfileId): void {
    if (this.status !== 'ready' && this.status !== 'stopped') return
    if (id === this.profileId || !this.file || !this.meta) return
    this.profileId = id
    this.replan()
  }

  /** Carrier change: ready/stopped only (02 §6); re-runs planning. */
  setCarrier(id: string): void {
    if (this.status !== 'ready' && this.status !== 'stopped') return
    if (id === this.carrierId || !this.file || !this.meta) return
    this.carrierId = id as CarrierId
    this.replan()
  }

  /** Re-run preparation steps 3–4 (02 §6): new plan, new META, hash reused. */
  private replan(): void {
    if (!this.file || !this.meta) return
    // A replan changes P/K/M, hence the META content — and 01 §4.1
    // forbids two different META contents under one session ID, so a
    // replan is a new transfer and takes a fresh session ID (01
    // §3.5), exactly as loadFile does. Reusing the old ID would make
    // the receiver's first-META-wins rule pin the stale META and drop
    // every frame of the new plan as an erasure, forever.
    this.sessionId = randomSessionId()
    const profile = PROFILES[this.profileId]
    this.meta = {
      ...this.meta,
      chunkPayloadSize: profile.payloadSize,
      k: profile.k,
      m: profile.m,
    }
    this.plan = buildBlockPlan(
      this.file.size,
      profile.payloadSize,
      profile.k,
      profile.m,
      profile.fps,
    )
    this.meta.blockCount = this.plan.blockCount
    this.metaFrameBytes = encodeMeta(this.sessionId, this.meta)
    this.blockCache.clear()
    this.blockLoading.clear()
    this.renderableCache.clear()
    this.resolvedRenderables.clear()
    this.metaRenderable = null
    this.paintedPosition = -1
    this.paintedRenderable = null
    this.paintedCycle = 0
    this.paintedEntry = { kind: 'meta', block: 0, frame: 0 }
    this.paintedBytes = this.metaFrameBytes
    this.error = null
    this.status = 'ready'
    this.emit()
    void this.renderableFor(0)
      .then((r) => {
        if (!this.disposed) {
          this.metaRenderable = r
          this.emit()
        }
      })
      .catch(() => {})
  }

  // ------------------------------------------------------------ run control

  /** ready|stopped → sending, always from cycle 0 (02 §6). */
  start(): void {
    if (this.status !== 'ready' && this.status !== 'stopped') return
    if (!this.plan || !this.metaFrameBytes) return
    this.error = null
    this.phaseMs = 0
    this.lastTickTs = null
    this.paintedPosition = -1
    this.paintedRenderable = null
    this.paintedCycle = 0
    this.paintTimes = []
    this.status = 'sending'
    void this.acquireWakeLock()
    this.emit()
    // Paint showing 0 (META) as soon as its rendering is ready.
    void this.renderableFor(0).then(
      (r) => {
        if (this.status === 'sending' && this.paintedPosition === -1) {
          this.paint(0, 0, r)
        }
      },
      (err: unknown) => this.failEncode(err),
    )
    this.rafId = raf(this.tick)
  }

  pause(): void {
    if (this.status !== 'sending') return
    this.status = 'paused'
    this.stopClock()
    void this.releaseWakeLock()
    this.emit()
  }

  resume(): void {
    if (this.status !== 'paused') return
    this.status = 'sending'
    this.lastTickTs = null
    void this.acquireWakeLock()
    this.emit()
    this.rafId = raf(this.tick)
  }

  /** sending|paused → stopped. Cycle/position are retained for display. */
  stop(): void {
    if (this.status !== 'sending' && this.status !== 'paused') return
    this.stopClock()
    void this.releaseWakeLock()
    this.status = 'stopped'
    // Stage returns to the META preview (02 §6).
    this.paintedEntry = { kind: 'meta', block: 0, frame: 0 }
    this.paintedBytes = this.metaFrameBytes
    this.emit()
  }

  /** sending|paused|stopped → sending, fresh from cycle 0. */
  restart(): void {
    if (
      this.status !== 'sending' &&
      this.status !== 'paused' &&
      this.status !== 'stopped'
    ) {
      return
    }
    this.stopClock()
    void this.releaseWakeLock()
    this.status = 'stopped'
    this.start()
  }

  dispose(): void {
    this.disposed = true
    this.prepareSeq++
    this.stopClock()
    void this.releaseWakeLock()
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibilityChange)
    }
    this.listeners.clear()
  }

  // ------------------------------------------------------------ display clock

  private stopClock(): void {
    if (this.rafId !== null) {
      cancelRaf(this.rafId)
      this.rafId = null
    }
    this.lastTickTs = null
  }

  /**
   * rAF loop with a phase accumulator (02 §5.3). Elapsed time per tick
   * is clamped to 250 ms; when the tab is hidden rAF stops firing, the
   * phase freezes, and the current frame simply stays up longer —
   * nothing is skipped and there is no catch-up burst on return.
   */
  private tick = (ts: number): void => {
    if (this.status !== 'sending') return
    this.rafId = raf(this.tick)
    if (this.lastTickTs !== null) {
      const dt = ts - this.lastTickTs
      if (dt > 0) this.phaseMs += Math.min(dt, 250)
    }
    this.lastTickTs = ts
    const profile = PROFILES[this.profileId]
    const absoluteSlot = Math.floor(this.phaseMs / (1000 / profile.fps))
    this.advanceTo(absoluteSlot)
  }

  private advanceTo(absoluteSlot: number): void {
    if (!this.plan) return
    const len = cycleLength(this.plan)
    const position = absoluteSlot % len
    const cycle = Math.floor(absoluteSlot / len)
    if (position === this.paintedPosition && cycle === this.paintedCycle) return

    const ready = this.resolvedRenderables.get(position)
    if (ready) {
      this.paint(position, cycle, ready)
      return
    }
    // Encode-ahead missed the boundary: hold the current frame one
    // extra slot (safe — receivers dedup repeats) and paint as soon
    // as the rendering lands, if it is still the current target.
    void this.renderableFor(position).then(
      (r) => {
        if (this.status !== 'sending') return
        const profile = PROFILES[this.profileId]
        const nowSlot = Math.floor(this.phaseMs / (1000 / profile.fps))
        if (nowSlot % len === position && this.paintedPosition !== position) {
          this.paint(position, Math.floor(nowSlot / len), r)
        }
      },
      (err: unknown) => this.failEncode(err),
    )
  }

  private paint(position: number, cycle: number, renderable: CarrierRenderable): void {
    if (!this.plan) return
    this.paintedPosition = position
    this.paintedCycle = cycle
    this.paintedRenderable = renderable
    this.paintedEntry = entryAt(this.plan, position)
    this.paintTimes.push(performance.now())
    // The painted frame's bytes, for views that render payloads.
    void this.frameBytes(this.paintedEntry).then((bytes) => {
      if (this.paintedPosition === position) {
        this.paintedBytes = bytes
      }
    })
    // Prune the encode-ahead caches to the current + next showing and
    // start preparing the next one.
    const len = cycleLength(this.plan)
    const next = (position + 1) % len
    for (const key of [...this.renderableCache.keys()]) {
      if (key !== position && key !== next) this.renderableCache.delete(key)
    }
    for (const key of [...this.resolvedRenderables.keys()]) {
      if (key !== position && key !== next) this.resolvedRenderables.delete(key)
    }
    void this.renderableFor(next).catch(() => {
      // A failure here surfaces when the next showing is due.
    })
    this.emit()
  }

  // ------------------------------------------------------------ frame production

  /**
   * Resolve the encoder for a carrier ID via the carrier layer's
   * async factory (encoders are dynamic imports, 05 §3); the promise
   * is cached per ID. Rejects when the carrier is unavailable in
   * this build — surfaced as an EncodeError at start (02 §8).
   */
  private encoderFor(id: string): Promise<CarrierEncoder> {
    let pending = this.encoderPromises.get(id)
    if (!pending) {
      pending = (async () => {
        const encoder = await createCarrierEncoder(id as CarrierId)
        if (!encoder) throw new Error(`carrier unavailable: ${id}`)
        return encoder
      })()
      this.encoderPromises.set(id, pending)
    }
    return pending
  }

  private renderableFor(position: number): Promise<CarrierRenderable> {
    const existing = this.renderableCache.get(position)
    if (existing) return existing
    const promise = (async () => {
      if (!this.plan) throw new Error('no plan')
      const entry = entryAt(this.plan, position)
      const bytes = await this.frameBytes(entry)
      // META is always encoded at the strongest robustness (01 §4.1:
      // QR level Q regardless of profile); DATA/PARITY use the
      // profile's mapped level.
      const robustness: CarrierRobustness =
        entry.kind === 'meta' ? META_ROBUSTNESS : ROBUSTNESS[this.profileId]
      const encoder = await this.encoderFor(this.carrierId)
      const renderable = await encoder.encode(bytes, { robustness })
      this.resolvedRenderables.set(position, renderable)
      if (entry.kind === 'meta') this.metaRenderable = renderable
      return renderable
    })()
    this.renderableCache.set(position, promise)
    return promise
  }

  private async frameBytes(entry: ScheduleEntry): Promise<Uint8Array> {
    if (!this.plan || !this.metaFrameBytes) throw new Error('no plan')
    if (entry.kind === 'meta') return this.metaFrameBytes
    const block = await this.prepareBlock(entry.block)
    if (entry.kind === 'data') {
      return encodeData(
        this.sessionId,
        entry.block,
        entry.frame,
        block.chunks[entry.frame],
      )
    }
    return encodeParity(
      this.sessionId,
      entry.block,
      entry.frame,
      block.parity[entry.frame],
    )
  }

  /**
   * Load + RS-encode one block, with the 2-block lookahead window of
   * 02 §3.2: while block b is on screen, b+1 is encoded and b−1 is
   * evicted. Re-encoding on later cycles is deterministic, so a
   * receiver cannot tell a re-encoded frame from a cached one.
   */
  private prepareBlock(blockIndex: number): Promise<PreparedBlock> {
    const cached = this.blockCache.get(blockIndex)
    if (cached) return Promise.resolve(cached)
    const loading = this.blockLoading.get(blockIndex)
    if (loading) return loading
    const promise = (async () => {
      if (!this.file || !this.plan) throw new Error('no file')
      const { chunkSize: p, k, m } = this.plan
      const start = blockIndex * k * p
      const end = Math.min(this.file.size, start + k * p)
      const buf = new Uint8Array(
        await this.file.slice(start, end).arrayBuffer(),
      )
      const kb = chunksInBlock(this.plan, blockIndex)
      const chunks: Uint8Array[] = []
      for (let i = 0; i < kb; i++) {
        chunks.push(buf.subarray(i * p, Math.min((i + 1) * p, buf.length)))
      }
      // Missing chunks (last block) are virtual zeros; the coding
      // length is always P (01 §5.3).
      const parity = rsEncodeBlock(chunks, k, m, p)
      const prepared: PreparedBlock = { chunks, parity }
      this.blockCache.set(blockIndex, prepared)
      this.blockLoading.delete(blockIndex)
      // Evict everything outside the lookahead window.
      for (const key of [...this.blockCache.keys()]) {
        if (key < blockIndex - 1 || key > blockIndex + 1) {
          this.blockCache.delete(key)
        }
      }
      return prepared
    })()
    this.blockLoading.set(blockIndex, promise)
    return promise
  }

  private failEncode(err: unknown): void {
    if (this.disposed || this.status !== 'sending') return
    this.stopClock()
    void this.releaseWakeLock()
    this.error = {
      kind: 'encode',
      message: `The ${this.carrierId} carrier could not encode a frame for the ${this.profileId} profile.`,
    }
    this.status = 'ready'
    this.emit()
    // Diagnostics only; per-frame logging is deliberately absent (02 §8).
    console.error('SenderEngine encode failure', err)
  }

  // ------------------------------------------------------------ wake lock

  private async acquireWakeLock(): Promise<void> {
    if (this.wakeLock) return
    const pending = requestWakeLock()
    if (!pending) {
      if (this.notice === null) {
        this.notice = 'Screen may sleep during transfer.'
        this.emit()
      }
      return
    }
    try {
      const sentinel = await pending
      if (this.status !== 'sending') {
        await sentinel.release().catch(() => {})
        return
      }
      this.wakeLock = sentinel
      sentinel.addEventListener?.('release', () => {
        if (this.wakeLock === sentinel) this.wakeLock = null
      })
    } catch {
      if (this.notice === null) {
        this.notice = 'Screen may sleep during transfer.'
        this.emit()
      }
    }
  }

  private async releaseWakeLock(): Promise<void> {
    const sentinel = this.wakeLock
    this.wakeLock = null
    if (sentinel) await sentinel.release().catch(() => {})
  }
}
