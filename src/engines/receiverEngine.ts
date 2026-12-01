/**
 * ReceiverEngine — session tracking and reassembly for the receiver
 * (03-receiver-design §7; normative rules in 01 §8).
 *
 * Framework-free: the App holds one instance for the page lifetime;
 * React components are views over its snapshots. The engine owns the
 * CameraController, the frame intake (`acceptFrame` — used by the
 * decode pipeline and by tests alike), per-session collection with
 * pre-META buffering, Reed–Solomon block reconstruction, whole-file
 * SHA-256 verification, progress/ETA accounting, the session-switch
 * prompt state, and an event ring buffer.
 *
 * A reconstructed file is exposed in state for an explicit Save; it
 * is never downloaded automatically (03 §7.4).
 */

import {
  FrameType,
  MAX_FILE_SIZE,
  checkFrameAgainstMeta,
  decodeFrame,
  isFrameError,
  segmentFile,
  type DataFrame,
  type Frame,
  type MetaInfo,
  type ParityFrame,
  type Segmentation,
} from '../protocol/format'
import { rsReconstruct } from '../protocol/rs'
import { sha256 } from '../protocol/sha256'
import {
  CameraController,
  type CameraDeviceInfo,
  type CameraStatus,
} from './cameraController'

export interface ReceiverError {
  kind: 'decoder' | 'camera'
  message: string
}

export interface DecodeStats {
  /** Captures sampled by the camera loop (0 without a camera). */
  sampledFrames: number
  /** Captures handed to the decode pipeline. */
  decodeAttempts: number
  /** Candidate payloads handed to `acceptFrame`. */
  decodedFrames: number
  /** Measured camera sampling rate. */
  samplingFps: number
  /** New frames stored for the active session. */
  acceptedFrames: number
  /** Valid frames already held (the sender cycles; this is normal). */
  duplicateFrames: number
  /** Candidates that failed the frame CRC-32. */
  crcFailures: number
  /** Candidates failing envelope/body validation. */
  invalidFrames: number
  /** Valid frames dropped by a buffer cap. */
  droppedFrames: number
}

export interface BlockProgress {
  index: number
  /** Distinct real frames held for this block. */
  held: number
  /** Real frames needed to reconstruct (K, or K′ for the last block). */
  needed: number
  decoded: boolean
}

export interface BlockGap {
  /** First incomplete block of the range (inclusive). */
  start: number
  /** Last incomplete block of the range (inclusive). */
  end: number
  /** Smallest frames-needed within the range. */
  minFramesNeeded: number
}

export interface ReceivedFile {
  name: string
  size: number
  mimeType: string
  blob: Blob
  /** Object URL for the blob ('' where the platform cannot mint one). */
  url: string
}

export type SessionPhase = 'collecting' | 'verifying' | 'complete' | 'hash-mismatch'

export interface SessionState {
  sessionId: number
  meta: MetaInfo | null
  blocksDone: number
  blockCount: number | null
  /** Distinct valid frames held for this session, all blocks. */
  framesHeld: number
  /** Σ (K_b − held_b) over incomplete blocks; null until META. */
  framesNeeded: number | null
  /** Incomplete blocks as condensed ranges (at most 8 entries). */
  missingBlocks: BlockGap[]
  /** Total incomplete blocks (not capped). */
  missingBlockCount: number
  /** The incomplete block closest to done, if any. */
  closestBlock: { block: number; framesNeeded: number } | null
  etaSeconds: number | null
  phase: SessionPhase
  /** Reconstructed bytes (01 §8.5 accounting). */
  reconstructedBytes: number
  /** reconstructedBytes / fileSize (0 until META; 1 when complete). */
  progress: number
  blocks: BlockProgress[]
  result: ReceivedFile | null
  startedAt: number
  /** When the last *new* frame was accepted (null if none yet). */
  lastFrameAt: number | null
}

/**
 * The most recent CRC-valid frame the intake processed (04 §5.4's
 * last-frame chip). Updated for duplicates too, marked as such;
 * frames that fail body validation or a buffer cap do not count.
 */
export interface LastFrameRecord {
  type: 'META' | 'DATA' | 'PARITY'
  /** Block index; null for META. */
  blockIndex: number | null
  /** Frame index within the block (parity index for PARITY); null for META. */
  frameIndex: number | null
  wasDuplicate: boolean
  /** performance.now() at intake. */
  at: number
}

export interface ReceiverEvent {
  at: number
  kind:
    | 'session-started'
    | 'meta'
    | 'block-complete'
    | 'complete'
    | 'hash-mismatch'
    | 'session-prompt'
    | 'session-switch'
    | 'frames-rejected'
    | 'camera'
    | 'reset'
  message: string
}

export interface ReceiverState {
  camera: CameraStatus
  cameraError: string | null
  cameraNotice: string | null
  torchSupported: boolean
  torchOn: boolean
  cameras: CameraDeviceInfo[]
  session: SessionState | null
  stats: DecodeStats
  pendingSessionPrompt: {
    sessionId: number
    fileName?: string
    /** Incoming file's size from its META (04 §5.6 prompt body). */
    fileSize?: number
  } | null
  /** Last accepted frame, for the last-frame chip (04 §5.4). */
  lastFrame: LastFrameRecord | null
  /**
   * File name of the transfer whose SHA-256 check failed, kept
   * outside the (discarded) session state for the mismatch panel
   * only (01 §8.4); null unless the phase is `hash-mismatch`.
   */
  mismatchFileName: string | null
  error: ReceiverError | null
  /** Event ring buffer, oldest first, at most 50 entries. */
  events: ReceiverEvent[]
  /** Camera on, session collecting, no new frame for 30 s. */
  noFramesHint: boolean
}

// ------------------------------------------------------------ internals

type BlockFrame = DataFrame | ParityFrame

interface BlockRecord {
  data: Map<number, Uint8Array>
  parity: Map<number, Uint8Array>
  decoded: boolean
  /** K (padded-form) or K′ (true-form) chunk payloads once decoded. */
  chunks: Uint8Array[] | null
}

interface SessionRecord {
  sessionId: number
  meta: MetaInfo | null
  seg: Segmentation | null
  blocks: BlockRecord[]
  /** Frames collected before META, keyed by dedup key (01 §8.2). */
  pending: Map<string, BlockFrame>
  pendingBytes: number
  phase: SessionPhase
  result: ReceivedFile | null
  startedAt: number
  lastFrameAt: number | null
  /** Timestamps of new-frame accepts (ETA, 03 §7.6). */
  acquisitions: number[]
}

interface PendingSession {
  sessionId: number
  meta: MetaInfo | null
  frames: Map<string, BlockFrame>
  bytes: number
  firstSeenAt: number
}

/** Per-session pre-META buffer caps (03 §7.2). */
const PENDING_MAX_FRAMES = 2048
const PENDING_MAX_BYTES = 8 * 1024 * 1024
/** Unadopted session buffers retained; a third evicts the oldest. */
const MAX_PENDING_SESSIONS = 2
/** How long a declined session ID stops prompting (03 §7.5). */
const PROMPT_SUPPRESS_MS = 30_000
/** No-new-frame hint threshold (03 §9). */
const NO_FRAMES_HINT_MS = 30_000
const EVENT_LIMIT = 50
/** Emit an aggregated reject event every this many rejects. */
const REJECT_EVENT_EVERY = 25

function frameKey(frame: BlockFrame): string {
  return frame.type === FrameType.Data
    ? `${frame.blockIndex}:data:${frame.frameIndex}`
    : `${frame.blockIndex}:parity:${frame.parityIndex}`
}

/**
 * Body validation against META, per amended 01 §8.2 — the protocol
 * codec's `checkFrameAgainstMeta` owns the whole rule, including
 * the PARITY bound: indices are valid up to 255 − K, **not** bounded
 * by M (M describes cycle 1 only; from cycle 2 the sender emits
 * extended parity continuing past M, 01 §§7, 8.2).
 */
function checkAgainstMeta(meta: MetaInfo, frame: BlockFrame): string | null {
  return checkFrameAgainstMeta(meta, frame)
}

function freshBlock(): BlockRecord {
  return { data: new Map(), parity: new Map(), decoded: false, chunks: null }
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]
  return diff === 0
}

export class ReceiverEngine {
  private listeners = new Set<(s: ReceiverState) => void>()
  private controller: CameraController | null = null

  private active: SessionRecord | null = null
  private pendingSessions = new Map<number, PendingSession>()
  private pendingPrompt: {
    sessionId: number
    fileName?: string
    fileSize?: number
  } | null = null
  private suppressUntil = new Map<number, number>()
  private lastFrame: LastFrameRecord | null = null
  private mismatchFileName: string | null = null

  private error: ReceiverError | null = null
  private events: ReceiverEvent[] = []

  private acceptedFrames = 0
  private duplicateFrames = 0
  private crcFailures = 0
  private invalidFrames = 0
  private droppedFrames = 0
  private payloadsReceived = 0
  private rejectsSinceEvent = 0

  private housekeeping: ReturnType<typeof setInterval> | null = null
  private autoStopTimer: ReturnType<typeof setTimeout> | null = null
  private disposed = false

  // ------------------------------------------------------------ state

  subscribe(fn: (s: ReceiverState) => void): () => void {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }

  getState(): ReceiverState {
    const cam = this.controller?.getState()
    const camStats = this.controller?.getStats()
    const session = this.active ? this.sessionSnapshot(this.active) : null
    const now = performance.now()
    return {
      camera: cam?.status ?? 'off',
      cameraError: cam?.errorName ?? null,
      cameraNotice: cam?.notice ?? null,
      torchSupported: cam?.torchSupported ?? false,
      torchOn: cam?.torchOn ?? false,
      cameras: cam?.cameras ?? [],
      session,
      stats: {
        sampledFrames: camStats?.sampledFrames ?? 0,
        decodeAttempts: camStats?.decodeAttempts ?? 0,
        decodedFrames: this.payloadsReceived,
        samplingFps: camStats?.samplingFps ?? 0,
        acceptedFrames: this.acceptedFrames,
        duplicateFrames: this.duplicateFrames,
        crcFailures: this.crcFailures,
        invalidFrames: this.invalidFrames,
        droppedFrames: this.droppedFrames,
      },
      pendingSessionPrompt: this.pendingPrompt,
      lastFrame: this.lastFrame,
      mismatchFileName: this.mismatchFileName,
      error: this.error,
      events: this.events.slice(),
      noFramesHint:
        (cam?.status ?? 'off') === 'on' &&
        session !== null &&
        session.phase === 'collecting' &&
        now - (session.lastFrameAt ?? session.startedAt) > NO_FRAMES_HINT_MS,
    }
  }

  private emit(): void {
    if (this.listeners.size === 0) return
    const snapshot = this.getState()
    for (const fn of this.listeners) fn(snapshot)
  }

  private pushEvent(kind: ReceiverEvent['kind'], message: string): void {
    this.events.push({ at: performance.now(), kind, message })
    if (this.events.length > EVENT_LIMIT) {
      this.events.splice(0, this.events.length - EVENT_LIMIT)
    }
  }

  // ------------------------------------------------------------ camera

  private ensureController(): CameraController {
    if (!this.controller) {
      this.controller = new CameraController({
        onFrameBytes: (bytes) => this.acceptFrame(bytes),
        // The pipeline's per-frame validator (03 §2): a candidate
        // counts as a frame only if the protocol codec accepts it.
        validate: (bytes) => {
          try {
            return !isFrameError(decodeFrame(bytes))
          } catch {
            return false
          }
        },
        onStateChange: () => {
          if (this.controller?.getState().status !== 'on') {
            this.stopHousekeeping()
          }
          this.emit()
        },
        onError: (kind, err) => {
          if (kind === 'decoder') {
            this.error = {
              kind: 'decoder',
              message: 'The code reader could not be loaded.',
            }
            this.pushEvent('camera', 'Decoder failed to load')
            console.error('ReceiverEngine decoder failure', err)
          }
          this.emit()
        },
      })
    }
    return this.controller
  }

  /** Lend the controller the view's <video> element. */
  attachVideo(video: HTMLVideoElement): void {
    this.ensureController().attach(video)
  }

  detachVideo(): void {
    this.controller?.detach()
  }

  async startCamera(): Promise<void> {
    const controller = this.ensureController()
    await controller.start()
    if (controller.getState().status === 'on') {
      this.pushEvent('camera', 'Camera started')
      this.startHousekeeping()
    }
    this.emit()
  }

  stopCamera(): void {
    this.cancelAutoStop()
    this.controller?.stop()
    this.stopHousekeeping()
    this.emit()
  }

  async setTorch(on: boolean): Promise<void> {
    await this.controller?.setTorch(on)
    this.emit()
  }

  async selectCamera(deviceId: string): Promise<void> {
    await this.ensureController().selectCamera(deviceId)
    this.emit()
  }

  // ------------------------------------------------------------ frame intake

  /**
   * Frame intake: the single entry point for candidate payloads,
   * used by the camera decode pipeline and by tests (05 §5.3).
   * Validation is the protocol codec's (magic, version, lengths,
   * CRC-32); anything failing it is an erasure, never an error.
   */
  acceptFrame(bytes: Uint8Array): void {
    if (this.disposed) return
    this.payloadsReceived++
    let frame: Frame
    try {
      const result = decodeFrame(bytes)
      if (isFrameError(result)) {
        if (result.reason === 'crc-mismatch') this.crcFailures++
        else this.invalidFrames++
        this.noteReject()
        return
      }
      frame = result
    } catch {
      this.invalidFrames++
      this.noteReject()
      return
    }

    if (frame.type === 'reserved' || frame.type === FrameType.Status) {
      // Reserved types are ignored, not errors (§3.2); STATUS is the
      // sender-side back-channel, meaningless here.
      return
    }

    const now = performance.now()

    if (!this.active) {
      this.active = this.freshSession(frame.sessionId, now)
      this.pushEvent(
        'session-started',
        `Receiving frames (session ${frame.sessionId.toString(16)})`,
      )
      this.routeActive(frame, now)
      this.emit()
      return
    }

    if (frame.sessionId === this.active.sessionId) {
      if (this.active.phase !== 'complete') this.routeActive(frame, now)
      this.emit()
      return
    }

    // A different session's frame (01 §8.3, 03 §7.5).
    const active = this.active
    const activeEmpty =
      active.meta === null && active.pending.size === 0 && active.phase === 'collecting'
    if (active.phase === 'complete' || active.phase === 'hash-mismatch' || activeEmpty) {
      // Nothing worth keeping: switch silently.
      const ps = this.bufferForeign(frame, now)
      this.revokeResult(this.active)
      this.adoptPending(ps)
      this.pushEvent(
        'session-switch',
        `Switched to a new transfer (session ${frame.sessionId.toString(16)})`,
      )
    } else {
      const ps = this.bufferForeign(frame, now)
      this.maybePrompt(ps, now)
    }
    this.emit()
  }

  private noteReject(): void {
    this.rejectsSinceEvent++
    if (this.rejectsSinceEvent >= REJECT_EVENT_EVERY) {
      const total = this.crcFailures + this.invalidFrames
      this.pushEvent(
        'frames-rejected',
        `${total} frames ignored so far (damaged or unreadable)`,
      )
      this.rejectsSinceEvent = 0
    }
    this.emit()
  }

  /** Route a frame of the active session (01 §8.2). */
  private routeActive(frame: Frame, now: number): void {
    const session = this.active
    if (!session) return

    // After a hash mismatch the session's state was discarded (01
    // §8.4); the first frame of the fresh transfer — META included —
    // returns it to collecting.
    if (session.phase === 'hash-mismatch') session.phase = 'collecting'

    if (frame.type === FrameType.Meta) {
      if (session.meta) {
        // First valid META wins (§4.1); later ones are duplicates.
        this.duplicateFrames++
        this.noteFrame(frame, true, now)
        return
      }
      if (!this.metaPlausible(frame.meta)) {
        this.invalidFrames++
        return
      }
      this.adoptMeta(session, frame.meta)
      this.noteFrame(frame, false, now)
      return
    }

    // DATA / PARITY.
    const blockFrame = frame as BlockFrame

    if (!session.meta) {
      // Pre-META buffering: frames are self-describing; file them
      // under their dedup key until META defines the plan (§8.2).
      const key = frameKey(blockFrame)
      if (session.pending.has(key)) {
        this.duplicateFrames++
        this.noteFrame(frame, true, now)
        return
      }
      if (
        session.pending.size >= PENDING_MAX_FRAMES ||
        session.pendingBytes + blockFrame.payload.length > PENDING_MAX_BYTES
      ) {
        this.droppedFrames++
        return
      }
      session.pending.set(key, blockFrame)
      session.pendingBytes += blockFrame.payload.length
      this.noteAccept(session, now)
      this.noteFrame(frame, false, now)
      return
    }

    if (checkAgainstMeta(session.meta, blockFrame) !== null) {
      this.invalidFrames++
      return
    }
    const outcome = this.storeValidated(session, blockFrame)
    if (outcome === 'duplicate') {
      this.duplicateFrames++
      this.noteFrame(frame, true, now)
      return
    }
    this.noteAccept(session, now)
    this.noteFrame(frame, false, now)
    this.tryDecodeBlock(session, blockFrame.blockIndex)
  }

  private noteAccept(session: SessionRecord, now: number): void {
    this.acceptedFrames++
    session.lastFrameAt = now
    session.acquisitions.push(now)
  }

  /** Update the last-frame record (04 §5.4) for an accepted frame. */
  private noteFrame(frame: Frame, wasDuplicate: boolean, now: number): void {
    if (frame.type === FrameType.Meta) {
      this.lastFrame = {
        type: 'META',
        blockIndex: null,
        frameIndex: null,
        wasDuplicate,
        at: now,
      }
    } else if (frame.type === FrameType.Data) {
      this.lastFrame = {
        type: 'DATA',
        blockIndex: frame.blockIndex,
        frameIndex: frame.frameIndex,
        wasDuplicate,
        at: now,
      }
    } else if (frame.type === FrameType.Parity) {
      this.lastFrame = {
        type: 'PARITY',
        blockIndex: frame.blockIndex,
        frameIndex: frame.parityIndex,
        wasDuplicate,
        at: now,
      }
    }
  }

  /** Defensive bound: the shared 64 MiB cap and §4.1 field ranges. */
  private metaPlausible(meta: MetaInfo): boolean {
    return (
      meta.k >= 1 &&
      meta.k <= 32 &&
      meta.m <= 32 &&
      meta.chunkPayloadSize >= 1 &&
      meta.fileSize <= MAX_FILE_SIZE &&
      meta.blockCount <= 1_000_000
    )
  }

  // ------------------------------------------------------------ sessions

  private freshSession(sessionId: number, now: number): SessionRecord {
    return {
      sessionId,
      meta: null,
      seg: null,
      blocks: [],
      pending: new Map(),
      pendingBytes: 0,
      phase: 'collecting',
      result: null,
      startedAt: now,
      lastFrameAt: null,
      acquisitions: [],
    }
  }

  /** Buffer a foreign session's frame in its own pending buffer (§7.2). */
  private bufferForeign(frame: Frame, now: number): PendingSession {
    let ps = this.pendingSessions.get(frame.sessionId)
    if (!ps) {
      if (this.pendingSessions.size >= MAX_PENDING_SESSIONS) {
        // A third distinct session appears: discard the oldest
        // unadopted buffer (01 §8.2).
        const oldest = this.pendingSessions.keys().next().value
        if (oldest !== undefined) this.pendingSessions.delete(oldest)
      }
      ps = {
        sessionId: frame.sessionId,
        meta: null,
        frames: new Map(),
        bytes: 0,
        firstSeenAt: now,
      }
      this.pendingSessions.set(frame.sessionId, ps)
    }
    if (frame.type === FrameType.Meta) {
      if (ps.meta) {
        this.duplicateFrames++
        this.noteFrame(frame, true, now)
      } else if (this.metaPlausible(frame.meta)) {
        ps.meta = frame.meta
        this.noteFrame(frame, false, now)
      }
      return ps
    }
    if (frame.type === FrameType.Data || frame.type === FrameType.Parity) {
      const blockFrame = frame as BlockFrame
      const key = frameKey(blockFrame)
      if (ps.frames.has(key)) {
        this.duplicateFrames++
        this.noteFrame(frame, true, now)
        return ps
      }
      if (
        ps.frames.size >= PENDING_MAX_FRAMES ||
        ps.bytes + blockFrame.payload.length > PENDING_MAX_BYTES
      ) {
        this.droppedFrames++
        return ps
      }
      ps.frames.set(key, blockFrame)
      ps.bytes += blockFrame.payload.length
      this.noteFrame(frame, false, now)
    }
    return ps
  }

  private maybePrompt(ps: PendingSession, now: number): void {
    if (this.pendingPrompt?.sessionId === ps.sessionId) {
      // The prompt is already up; fill in name/size if the pending
      // session's META has since arrived (04 §5.6 shows both).
      if (ps.meta) {
        this.pendingPrompt.fileName = ps.meta.fileName
        this.pendingPrompt.fileSize = ps.meta.fileSize
      }
      return
    }
    const suppressedUntil = this.suppressUntil.get(ps.sessionId) ?? 0
    if (now < suppressedUntil) return
    this.pendingPrompt = {
      sessionId: ps.sessionId,
      fileName: ps.meta?.fileName,
      fileSize: ps.meta?.fileSize,
    }
    this.pushEvent(
      'session-prompt',
      'A different file is being sent — switch to it?',
    )
  }

  /**
   * The session-switch prompt's answer (03 §7.5). Accept: discard the
   * active session and adopt the pending one. Decline: discard that
   * session's buffer and stop prompting for it for 30 s.
   */
  confirmSessionSwitch(accept: boolean): void {
    const prompt = this.pendingPrompt
    if (!prompt) return
    this.pendingPrompt = null
    const ps = this.pendingSessions.get(prompt.sessionId)
    if (!accept) {
      this.pendingSessions.delete(prompt.sessionId)
      this.suppressUntil.set(prompt.sessionId, performance.now() + PROMPT_SUPPRESS_MS)
      this.emit()
      return
    }
    if (ps) {
      this.revokeResult(this.active)
      this.adoptPending(ps)
      this.pushEvent(
        'session-switch',
        `Switched to a new transfer (session ${prompt.sessionId.toString(16)})`,
      )
    }
    this.emit()
  }

  /** Make a pending session the active one, adopting its contents. */
  private adoptPending(ps: PendingSession): void {
    const session = this.freshSession(ps.sessionId, ps.firstSeenAt)
    for (const [key, frame] of ps.frames) session.pending.set(key, frame)
    session.pendingBytes = ps.bytes
    this.pendingSessions.delete(ps.sessionId)
    this.active = session
    this.mismatchFileName = null
    this.pushEvent(
      'session-started',
      `Receiving frames (session ${ps.sessionId.toString(16)})`,
    )
    if (ps.meta) this.adoptMeta(session, ps.meta)
  }

  /**
   * Apply a session's first valid META: size the block table, adopt
   * the pre-META buffer (dropping frames that fall outside the plan,
   * §8.2), and decode whatever is already complete.
   */
  private adoptMeta(session: SessionRecord, meta: MetaInfo): void {
    session.meta = meta
    this.mismatchFileName = null
    session.seg = segmentFile(meta.fileSize, meta.chunkPayloadSize, meta.k)
    session.blocks = Array.from({ length: meta.blockCount }, () => freshBlock())
    this.pushEvent(
      'meta',
      `Receiving ${meta.fileName || 'file'} (${meta.fileSize} bytes, ${meta.blockCount} blocks)`,
    )
    for (const frame of session.pending.values()) {
      if (checkAgainstMeta(meta, frame) === null) {
        this.storeValidated(session, frame)
      }
    }
    session.pending.clear()
    session.pendingBytes = 0
    for (let b = 0; b < meta.blockCount; b++) this.tryDecodeBlock(session, b)
    if (meta.blockCount === 0) void this.verify(session)
  }

  /**
   * Store a body-validated frame in its block's map. Returns
   * 'duplicate' when the slot was already filled (first copy wins,
   * §8.2) or the block is already decoded.
   */
  private storeValidated(
    session: SessionRecord,
    frame: BlockFrame,
  ): 'stored' | 'duplicate' {
    const block = session.blocks[frame.blockIndex]
    if (!block || block.decoded) return 'duplicate'
    if (frame.type === FrameType.Data) {
      if (block.data.has(frame.frameIndex)) return 'duplicate'
      block.data.set(frame.frameIndex, frame.payload)
    } else {
      if (block.parity.has(frame.parityIndex)) return 'duplicate'
      block.parity.set(frame.parityIndex, frame.payload)
    }
    return 'stored'
  }

  // ------------------------------------------------------------ RS decode + completion

  /** Real data chunks in block `b` (K, or K′ for the last block). */
  private blockK(session: SessionRecord, blockIndex: number): number {
    const meta = session.meta
    const seg = session.seg
    if (!meta || !seg) return 0
    return blockIndex === meta.blockCount - 1 ? seg.lastBlockChunks : meta.k
  }

  /**
   * Decode trigger (03 §7.3): when a block's held count of distinct
   * real frames reaches K_b, reconstruct it — the last block's
   * virtual chunks are supplied as known zero rows, so K_b real
   * frames plus K − K_b virtual frames make the K frames 01 §6.3
   * requires. With all K_b DATA frames present, decode is a copy.
   */
  private tryDecodeBlock(session: SessionRecord, blockIndex: number): void {
    const meta = session.meta
    if (!meta || session.phase === 'complete') return
    const block = session.blocks[blockIndex]
    if (!block || block.decoded) return
    const kb = this.blockK(session, blockIndex)
    const held = block.data.size + block.parity.size
    if (held < kb) return

    let chunks: Uint8Array[] | null = null
    let allData = block.data.size >= kb
    if (allData) {
      for (let i = 0; i < kb; i++) {
        if (!block.data.has(i)) {
          allData = false
          break
        }
      }
    }
    if (allData) {
      chunks = []
      for (let i = 0; i < kb; i++) chunks.push(block.data.get(i)!)
    } else {
      const p = meta.chunkPayloadSize
      // The block's full slot space (01 §8.2): K DATA slots plus
      // (256 − K) PARITY slots — extended parity indices past M
      // live at meta.k + j like any other parity frame.
      const shards: (Uint8Array | null)[] = new Array(256).fill(null)
      for (const [i, payload] of block.data) shards[i] = payload
      // Virtual chunks of the last block: known all-zero rows (§5.3).
      for (let i = kb; i < meta.k; i++) shards[i] = new Uint8Array(p)
      for (const [j, payload] of block.parity) shards[meta.k + j] = payload
      chunks = this.reconstruct(shards, meta)
      if (!chunks) return // inconsistent lengths; keep collecting
    }

    block.decoded = true
    block.chunks = chunks
    block.parity.clear() // parity payloads are freed once decoded (§7.3)
    this.pushEvent('block-complete', `Block ${blockIndex + 1} of ${meta.blockCount} complete`)
    if (session.blocks.every((b) => b.decoded)) {
      void this.verify(session)
    }
    this.emit()
  }

  /**
   * RS reconstruction over the block's full slot space (01 §6.2):
   * the RS layer accepts parity slots up to index 255 − K, so the
   * call passes the held shards with `m` = one past the largest
   * parity index actually supplied — a block held together only by
   * extended parity (indices ≥ M, or ≥ 32) reconstructs directly.
   */
  private reconstruct(
    shards: (Uint8Array | null)[],
    meta: MetaInfo,
  ): Uint8Array[] | null {
    let m = 0
    for (let slot = shards.length - 1; slot >= meta.k; slot--) {
      if (shards[slot]) {
        m = slot - meta.k + 1
        break
      }
    }
    try {
      return rsReconstruct(shards.slice(0, meta.k + m), meta.k, m)
    } catch {
      return null
    }
  }

  /**
   * Completion (01 §8.4): all blocks reconstructed → assemble, trim
   * to fileSize, and require an exact SHA-256 match before the file
   * may be offered. A mismatch discards the session's state in full
   * (META included) and is surfaced, never silently retried.
   */
  private async verify(session: SessionRecord): Promise<void> {
    if (session.phase === 'verifying' || session.phase === 'complete') return
    const meta = session.meta
    if (!meta) return
    session.phase = 'verifying'
    this.emit()

    const parts: Uint8Array[] = []
    for (const block of session.blocks) {
      if (block.chunks) parts.push(...block.chunks)
    }
    const assembled = new Uint8Array(meta.fileSize)
    let offset = 0
    for (const part of parts) {
      const take = Math.min(part.length, meta.fileSize - offset)
      if (take <= 0) break
      assembled.set(part.subarray(0, take), offset)
      offset += take
    }

    const digest = await this.hashBytes(assembled)
    if (this.active !== session || session.phase !== 'verifying') return

    if (digest && equalBytes(digest, meta.sha256)) {
      session.phase = 'complete'
      const blob = new Blob([assembled], {
        type: meta.mimeType || 'application/octet-stream',
      })
      let url = ''
      try {
        url = URL.createObjectURL(blob)
      } catch {
        url = ''
      }
      session.result = {
        name: meta.fileName,
        size: meta.fileSize,
        mimeType: meta.mimeType,
        blob,
        url,
      }
      this.pushEvent('complete', `Received and verified: ${meta.fileName || 'file'}`)
      this.scheduleCameraAutoStop()
    } else {
      // 01 §8.4: on mismatch the session's state is discarded in
      // full — frames, blocks, segmentation, and the META itself —
      // so subsequent frames under this session ID are treated as a
      // fresh transfer (a re-sent META is adopted, not ignored as a
      // duplicate of the discarded one). The file name survives
      // outside the session state, for the mismatch panel only.
      this.mismatchFileName = meta.fileName
      session.phase = 'hash-mismatch'
      session.meta = null
      session.seg = null
      session.blocks = []
      session.pending.clear()
      session.pendingBytes = 0
      session.acquisitions = []
      session.result = null
      this.pushEvent(
        'hash-mismatch',
        'The received data does not match the sender\u2019s checksum; nothing was saved.',
      )
    }
    this.emit()
  }

  /** WebCrypto one-shot (03 §7.4); pure-TS fallback off secure contexts. */
  private async hashBytes(data: Uint8Array): Promise<Uint8Array | null> {
    try {
      if (typeof crypto !== 'undefined' && crypto.subtle?.digest) {
        // Copy so the view is backed by a plain ArrayBuffer.
        const copy = new Uint8Array(data.byteLength)
        copy.set(data)
        const out = await crypto.subtle.digest('SHA-256', copy)
        return new Uint8Array(out)
      }
    } catch {
      // fall through to the pure-TS implementation
    }
    try {
      return sha256(data)
    } catch {
      return null
    }
  }

  // ------------------------------------------------------------ controls

  /** Clear the active session and any prompt; the camera is untouched. */
  reset(): void {
    this.cancelAutoStop()
    this.revokeResult(this.active)
    this.active = null
    this.pendingSessions.clear()
    this.pendingPrompt = null
    this.suppressUntil.clear()
    this.lastFrame = null
    this.mismatchFileName = null
    this.pushEvent('reset', 'Session cleared')
    this.emit()
  }

  /** Trigger a browser download of the verified file (explicit Save). */
  saveFile(): void {
    const result = this.active?.result
    if (!result || typeof document === 'undefined') return
    const href = result.url || URL.createObjectURL(result.blob)
    const a = document.createElement('a')
    a.href = href
    a.download = result.name || 'download'
    document.body.appendChild(a)
    a.click()
    a.remove()
  }

  dispose(): void {
    this.disposed = true
    this.cancelAutoStop()
    this.stopHousekeeping()
    this.controller?.dispose()
    this.revokeResult(this.active)
    this.listeners.clear()
  }

  private revokeResult(session: SessionRecord | null): void {
    const url = session?.result?.url
    if (url) {
      try {
        URL.revokeObjectURL(url)
      } catch {
        // platform without blob URLs; nothing to revoke
      }
    }
  }

  // ------------------------------------------------------------ timers

  private startHousekeeping(): void {
    if (this.housekeeping) return
    this.housekeeping = setInterval(() => this.emit(), 1000)
    ;(this.housekeeping as { unref?: () => void }).unref?.()
  }

  private stopHousekeeping(): void {
    if (this.housekeeping) {
      clearInterval(this.housekeeping)
      this.housekeeping = null
    }
  }

  /** The camera stops 1 s after completion (04 §5.5), unless reset. */
  private scheduleCameraAutoStop(): void {
    this.cancelAutoStop()
    this.autoStopTimer = setTimeout(() => {
      this.autoStopTimer = null
      if (this.active?.phase === 'complete') this.stopCamera()
    }, 1000)
    ;(this.autoStopTimer as { unref?: () => void }).unref?.()
  }

  private cancelAutoStop(): void {
    if (this.autoStopTimer) {
      clearTimeout(this.autoStopTimer)
      this.autoStopTimer = null
    }
  }

  // ------------------------------------------------------------ snapshot

  private sessionSnapshot(session: SessionRecord): SessionState {
    const meta = session.meta
    const now = performance.now()
    let framesHeld = 0
    let framesNeeded: number | null = null
    let reconstructedBytes = 0
    const blocks: BlockProgress[] = []

    if (!meta) {
      framesHeld = session.pending.size
    } else {
      framesNeeded = 0
      for (let b = 0; b < meta.blockCount; b++) {
        const block = session.blocks[b]
        const kb = this.blockK(session, b)
        const held = block.decoded
          ? kb
          : block.data.size + block.parity.size
        framesHeld += held
        if (!block.decoded) framesNeeded += kb - held
        if (block.decoded) {
          const remaining = meta.fileSize - b * meta.k * meta.chunkPayloadSize
          reconstructedBytes += Math.min(kb * meta.chunkPayloadSize, remaining)
        }
        blocks.push({ index: b, held, needed: kb, decoded: block.decoded })
      }
    }

    // Missing-block summary: condensed ranges + the closest block.
    const missingBlocks: BlockGap[] = []
    let missingBlockCount = 0
    let closestBlock: SessionState['closestBlock'] = null
    if (meta) {
      let runStart = -1
      let runMin = Number.POSITIVE_INFINITY
      const flush = (end: number) => {
        if (runStart >= 0 && missingBlocks.length < 8) {
          missingBlocks.push({
            start: runStart,
            end,
            minFramesNeeded: runMin,
          })
        }
        runStart = -1
        runMin = Number.POSITIVE_INFINITY
      }
      for (let b = 0; b < meta.blockCount; b++) {
        const progress = blocks[b]
        if (progress.decoded) {
          flush(b - 1)
          continue
        }
        missingBlockCount++
        const need = progress.needed - progress.held
        if (runStart < 0) {
          runStart = b
          runMin = need
        } else {
          runMin = Math.min(runMin, need)
        }
        if (!closestBlock || need < closestBlock.framesNeeded) {
          closestBlock = { block: b, framesNeeded: need }
        }
      }
      flush(meta.blockCount - 1)
    }

    // ETA: accepts in the trailing 60 s window; needs ≥ 10 s of data.
    let etaSeconds: number | null = null
    if (framesNeeded !== null && framesNeeded > 0) {
      const window = session.acquisitions.filter((t) => now - t <= 60_000)
      if (window.length >= 2) {
        const span = (window[window.length - 1] - window[0]) / 1000
        if (span >= 10) {
          const rate = (window.length - 1) / span
          if (rate > 0) etaSeconds = framesNeeded / rate
        }
      }
    }

    return {
      sessionId: session.sessionId,
      meta: session.meta,
      blocksDone: blocks.filter((b) => b.decoded).length,
      blockCount: meta ? meta.blockCount : null,
      framesHeld,
      framesNeeded,
      missingBlocks,
      missingBlockCount,
      closestBlock,
      etaSeconds,
      phase: session.phase,
      reconstructedBytes,
      progress:
        meta && meta.fileSize > 0
          ? reconstructedBytes / meta.fileSize
          : session.phase === 'complete'
            ? 1
            : 0,
      blocks,
      result: session.result,
      startedAt: session.startedAt,
      lastFrameAt: session.lastFrameAt,
    }
  }
}
