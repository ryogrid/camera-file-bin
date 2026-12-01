/**
 * CameraController — camera stream + decode loop for the receiver
 * (03-receiver-design §5–§6).
 *
 * Held by the App alongside the engine, so the stream survives panel
 * switches. The view lends it a `<video>` element via `attach()`; if
 * none is attached the controller uses its own offscreen element.
 *
 * Pipeline: getUserMedia constraint ladder (§5.1) → rAF sampling
 * driven by the camera's own frames, up to 30 captures/s (§6.1) →
 * per-showing attempt management by the frame-change prefilter on a
 * luminance thumbnail (§6.2) → the DecodePipeline of
 * `decoder/decoder.ts` (attempt order is normative in 03 §4.3),
 * cropping to the §6.3 region of interest once a symbol has been
 * localized → validated frames handed to the engine's frame intake.
 */

import { FramePrefilter, MAX_ATTEMPTS_PER_SHOWING } from './prefilter'
import {
  createDecodePipeline,
  type CarrierDecoder,
  type CapturedFrame,
  type FrameValidator,
  type SymbolBounds,
} from '../decoder/decoder'

export type CameraStatus =
  | 'off'
  | 'starting'
  | 'on'
  | 'denied'
  | 'absent'
  | 'error'

export interface CameraDeviceInfo {
  deviceId: string
  label: string
}

export interface CameraState {
  status: CameraStatus
  /** Exception name for the `error` state / last failure, else null. */
  errorName: string | null
  /** Non-fatal notice, e.g. "Camera disconnected". */
  notice: string | null
  torchSupported: boolean
  torchOn: boolean
  cameras: CameraDeviceInfo[]
  selectedDeviceId: string | null
  /** Active stream dimensions (0 when off). */
  width: number
  height: number
}

export interface CameraStats {
  /** Captures that passed the new-frame + rate gates. */
  sampledFrames: number
  /** Captures handed to the decode pipeline (prefilter passed). */
  decodeAttempts: number
  /** Captures that yielded a candidate payload. */
  decodedFrames: number
  /** Measured sampling rate over the trailing 2 s window. */
  samplingFps: number
}

export interface CameraControllerOptions {
  /** Called with every candidate payload the pipeline produces. */
  onFrameBytes: (bytes: Uint8Array) => void
  /** Called whenever the camera state changes. */
  onStateChange?: () => void
  /** Fatal pipeline failure (no decoder can run — 03 §10). */
  onError?: (kind: 'decoder', error: unknown) => void
  /** Injectable pipeline (tests); defaults to the standard pipeline. */
  pipeline?: CarrierDecoder
  /**
   * Frame validator handed to the standard pipeline factory: true
   * iff candidate bytes are a well-formed protocol frame (03 §2).
   * Defaults to accepting every candidate.
   */
  validate?: FrameValidator
}

/**
 * Rate gate of §6.1: at most 30 captures/s. Sender profiles top out
 * at 12 fps, so a 30 fps camera photographs each showing two to
 * three times; §6.2 turns those repeated sightings into multiple
 * decode attempts per showing instead of discarding them.
 */
const SAMPLE_INTERVAL_MS = 1000 / 30
/** Captures are decoded at native resolution, capped at 1920 px long edge. */
const MAX_LONG_EDGE = 1920
/** ROI margin: the symbol's bounding box grows by this on each side (§6.3). */
export const ROI_MARGIN_FRACTION = 0.1
/** ROI reset: consecutive attempted captures with no successful decode. */
export const ROI_RESET_AFTER_MISSES = 3

/**
 * Region-of-interest state (03 §6.3). Full-frame decoding is the
 * default; once a successful decode localizes a symbol, subsequent
 * attempts crop to its bounding box plus a 10 % margin. The ROI is
 * a hint, not a commitment — the controller retries a cropped miss
 * on the full frame — and it is reset after 3 consecutive
 * **attempted** captures with no successful decode (captures the
 * prefilter skipped never advance the counter: only
 * `noteAttemptedMiss()` does, and the controller calls it once per
 * attempted capture), or on gross motion.
 */
export class RoiTracker {
  private rect: SymbolBounds | null = null
  private attemptedMisses = 0

  /** The crop to attempt, margin included and clamped; null = full frame. */
  current(frameWidth: number, frameHeight: number): SymbolBounds | null {
    if (!this.rect) return null
    const mx = this.rect.width * ROI_MARGIN_FRACTION
    const my = this.rect.height * ROI_MARGIN_FRACTION
    const x = Math.max(0, Math.floor(this.rect.x - mx))
    const y = Math.max(0, Math.floor(this.rect.y - my))
    const right = Math.min(
      frameWidth,
      Math.ceil(this.rect.x + this.rect.width + mx),
    )
    const bottom = Math.min(
      frameHeight,
      Math.ceil(this.rect.y + this.rect.height + my),
    )
    if (right - x < 1 || bottom - y < 1) return null
    return { x, y, width: right - x, height: bottom - y }
  }

  /**
   * A capture yielded a valid frame: the miss streak clears, and
   * decoder-reported bounds (full-frame coordinates) replace the
   * ROI. Decoders that report no location pass null — the existing
   * ROI then stands.
   */
  noteSuccess(bounds: SymbolBounds | null): void {
    this.attemptedMisses = 0
    if (bounds && bounds.width > 0 && bounds.height > 0) {
      this.rect = { ...bounds }
    }
  }

  /**
   * One attempted capture produced no valid frame. Returns true
   * when this miss reset the ROI to the full frame.
   */
  noteAttemptedMiss(): boolean {
    if (!this.rect) return false
    this.attemptedMisses++
    if (this.attemptedMisses >= ROI_RESET_AFTER_MISSES) {
      this.rect = null
      this.attemptedMisses = 0
      return true
    }
    return false
  }

  /** Gross motion (the sender device moved): back to full frame. */
  noteGrossMotion(): void {
    this.rect = null
    this.attemptedMisses = 0
  }

  get active(): boolean {
    return this.rect !== null
  }

  reset(): void {
    this.rect = null
    this.attemptedMisses = 0
  }
}

interface TrackCapabilitiesLike {
  torch?: boolean
  focusMode?: string[]
  exposureMode?: string[]
}

const raf: (cb: (ts: number) => void) => number =
  typeof requestAnimationFrame === 'function'
    ? (cb) => requestAnimationFrame(cb)
    : (cb) => setTimeout(() => cb(performance.now()), 16) as unknown as number

const cancelRaf: (id: number) => void =
  typeof cancelAnimationFrame === 'function'
    ? (id) => cancelAnimationFrame(id)
    : (id) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>)

export class CameraController {
  private readonly onFrameBytes: (bytes: Uint8Array) => void
  private readonly onStateChange?: () => void
  private readonly onError?: (kind: 'decoder', error: unknown) => void
  private readonly injectedPipeline?: CarrierDecoder
  private readonly validate?: FrameValidator
  private pipeline: CarrierDecoder | null = null

  private status: CameraStatus = 'off'
  private errorName: string | null = null
  private notice: string | null = null

  private attachedVideo: HTMLVideoElement | null = null
  private internalVideo: HTMLVideoElement | null = null
  private stream: MediaStream | null = null
  private track: MediaStreamTrack | null = null
  private torchSupported = false
  private torchOn = false
  private cameras: CameraDeviceInfo[] = []
  private selectedDeviceId: string | null = null

  private captureCanvas: HTMLCanvasElement | null = null
  private cropCanvas: HTMLCanvasElement | null = null
  private thumbCanvas: HTMLCanvasElement | null = null
  private prefilter = new FramePrefilter()
  private roi = new RoiTracker()

  private rafId: number | null = null
  private lastSampleAt = 0
  private lastVideoTime = -1
  private decoding = false
  private startSeq = 0
  private disposed = false

  private sampledFrames = 0
  private decodeAttempts = 0
  private decodedFrames = 0
  private sampleTimes: number[] = []

  constructor(options: CameraControllerOptions) {
    this.onFrameBytes = options.onFrameBytes
    this.onStateChange = options.onStateChange
    this.onError = options.onError
    this.injectedPipeline = options.pipeline
    this.validate = options.validate
  }

  /**
   * Resolve the decode pipeline: an injected one (initialised here),
   * or the standard chain from `createDecodePipeline`, which
   * assembles *and* initialises it and rejects when no decoder can
   * run at all (03 §4.3).
   */
  private async acquirePipeline(): Promise<CarrierDecoder> {
    if (this.pipeline) return this.pipeline
    if (this.injectedPipeline) {
      await this.injectedPipeline.init()
      this.pipeline = this.injectedPipeline
      return this.pipeline
    }
    this.pipeline = await createDecodePipeline(this.validate ?? (() => true))
    return this.pipeline
  }

  // ------------------------------------------------------------ view hookup

  /** Lend the controller the view's <video> element (03 §5). */
  attach(video: HTMLVideoElement): void {
    if (this.attachedVideo === video) return
    this.detach()
    this.attachedVideo = video
    if (this.stream) {
      video.srcObject = this.stream
      void video.play().catch(() => {})
    }
  }

  detach(): void {
    if (this.attachedVideo) {
      this.attachedVideo.srcObject = null
      this.attachedVideo = null
    }
  }

  private videoElement(): HTMLVideoElement {
    if (this.attachedVideo) return this.attachedVideo
    if (!this.internalVideo) {
      this.internalVideo = document.createElement('video')
      this.internalVideo.muted = true
      this.internalVideo.playsInline = true
    }
    return this.internalVideo
  }

  // ------------------------------------------------------------ state

  getState(): CameraState {
    const settings = this.track?.getSettings()
    return {
      status: this.status,
      errorName: this.errorName,
      notice: this.notice,
      torchSupported: this.torchSupported,
      torchOn: this.torchOn,
      cameras: this.cameras.slice(),
      selectedDeviceId: this.selectedDeviceId,
      width: settings?.width ?? 0,
      height: settings?.height ?? 0,
    }
  }

  getStats(): CameraStats {
    const now = performance.now()
    this.sampleTimes = this.sampleTimes.filter((t) => now - t <= 2000)
    return {
      sampledFrames: this.sampledFrames,
      decodeAttempts: this.decodeAttempts,
      decodedFrames: this.decodedFrames,
      samplingFps: this.sampleTimes.length / 2,
    }
  }

  private emit(): void {
    this.onStateChange?.()
  }

  // ------------------------------------------------------------ lifecycle

  /**
   * Start the decoder pipeline, then the camera. A pipeline that
   * cannot run at all is fatal (03 §10): the camera is not started
   * and the failure is reported via `onError('decoder', …)` and by
   * rejecting this promise.
   */
  async start(): Promise<void> {
    if (this.status === 'on' || this.status === 'starting') return
    const seq = ++this.startSeq
    this.status = 'starting'
    this.errorName = null
    this.notice = null
    this.emit()

    try {
      await this.acquirePipeline()
    } catch (err) {
      if (seq !== this.startSeq || this.disposed) return
      this.status = 'off'
      this.emit()
      this.onError?.('decoder', err)
      throw err instanceof Error ? err : new Error(String(err))
    }
    if (seq !== this.startSeq || this.disposed) return

    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia
    ) {
      this.status = 'absent'
      this.errorName = 'NotFoundError'
      this.emit()
      return
    }

    const stream = await this.acquireStream()
    if (seq !== this.startSeq || this.disposed) {
      stream?.getTracks().forEach((t) => t.stop())
      return
    }
    if (!stream) return // status already set by acquireStream (denied/absent/error)

    this.stream = stream
    this.track = stream.getVideoTracks()[0] ?? null
    this.readCapabilities()
    await this.applyContinuousModes()
    await this.refreshDeviceList()

    const video = this.videoElement()
    video.srcObject = stream
    video.muted = true
    video.playsInline = true
    try {
      await video.play()
    } catch {
      // Autoplay policy: the stream is live; play() resolves on the
      // next user gesture. Sampling gates on readyState, so this is
      // not fatal.
    }
    if (this.track) {
      this.track.addEventListener('ended', this.onTrackEnded)
    }

    this.prefilter.reset()
    this.roi.reset()
    this.lastVideoTime = -1
    this.lastSampleAt = 0
    this.status = 'on'
    this.emit()
    this.rafId = raf(this.loop)
  }

  /** Stop the stream and the loop. Session state is unaffected. */
  stop(): void {
    this.startSeq++
    this.stopLoopAndStream()
    this.status = 'off'
    this.errorName = null
    this.emit()
  }

  dispose(): void {
    this.disposed = true
    this.startSeq++
    this.stopLoopAndStream()
    this.detach()
    this.pipeline?.dispose()
    this.pipeline = null
  }

  private stopLoopAndStream(): void {
    if (this.rafId !== null) {
      cancelRaf(this.rafId)
      this.rafId = null
    }
    if (this.track) {
      this.track.removeEventListener('ended', this.onTrackEnded)
      this.track = null
    }
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop())
      this.stream = null
    }
    const video = this.attachedVideo ?? this.internalVideo
    if (video) video.srcObject = null
    this.torchOn = false
    this.torchSupported = false
    this.decoding = false
  }

  private onTrackEnded = (): void => {
    // Device unplugged / stream revoked (03 §10): session is kept.
    this.stopLoopAndStream()
    this.status = 'off'
    this.notice = 'Camera disconnected'
    this.emit()
  }

  // ------------------------------------------------------------ acquisition

  /**
   * The §5.1 constraint ladder: progressively weaker constraints,
   * `ideal` (not `exact`) throughout so a near miss does not burn a
   * step. Resolution is preferred over frame rate. A chosen camera
   * (§5.3) replaces `facingMode` with an exact `deviceId` in every
   * step. Permission denial aborts the ladder immediately.
   */
  private async acquireStream(): Promise<MediaStream | null> {
    const selector: MediaTrackConstraints = this.selectedDeviceId
      ? { deviceId: { exact: this.selectedDeviceId } }
      : { facingMode: { ideal: 'environment' } }
    const ladder: MediaStreamConstraints[] = [
      {
        video: {
          ...selector,
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        },
      },
      {
        video: {
          ...selector,
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
      },
      { video: { ...selector } },
      { video: true },
    ]
    let lastError: unknown = null
    for (const constraints of ladder) {
      try {
        return await navigator.mediaDevices.getUserMedia(constraints)
      } catch (err) {
        lastError = err
        const name = (err as { name?: string })?.name
        if (name === 'NotAllowedError' || name === 'SecurityError') {
          this.status = 'denied'
          this.errorName = name
          this.emit()
          return null
        }
        // NotFoundError / OverconstrainedError / anything else: try
        // the next, weaker step.
      }
    }
    const name = (lastError as { name?: string })?.name ?? 'Error'
    this.status = name === 'NotFoundError' ? 'absent' : 'error'
    this.errorName = name
    this.emit()
    return null
  }

  private readCapabilities(): void {
    this.torchSupported = false
    if (!this.track?.getCapabilities) return
    try {
      const caps = this.track.getCapabilities() as TrackCapabilitiesLike
      this.torchSupported = caps.torch === true
    } catch {
      // Safari's support is partial; absence of capabilities is fine.
    }
  }

  /** Continuous focus/exposure where offered; best-effort (§5.2). */
  private async applyContinuousModes(): Promise<void> {
    if (!this.track?.getCapabilities || !this.track.applyConstraints) return
    try {
      const caps = this.track.getCapabilities() as TrackCapabilitiesLike
      const advanced: Record<string, string>[] = []
      if (caps.focusMode?.includes('continuous')) {
        advanced.push({ focusMode: 'continuous' })
      }
      if (caps.exposureMode?.includes('continuous')) {
        advanced.push({ exposureMode: 'continuous' })
      }
      if (advanced.length > 0) {
        await this.track.applyConstraints({
          advanced,
        } as MediaTrackConstraints)
      }
    } catch {
      // Defaults on most devices are already continuous.
    }
  }

  private async refreshDeviceList(): Promise<void> {
    if (!navigator.mediaDevices?.enumerateDevices) return
    try {
      const devices = await navigator.mediaDevices.enumerateDevices()
      this.cameras = devices
        .filter((d) => d.kind === 'videoinput')
        .map((d, i) => ({
          deviceId: d.deviceId,
          label: d.label || `Camera ${i + 1}`,
        }))
    } catch {
      // Labels are a convenience; the selector simply stays hidden.
    }
  }

  // ------------------------------------------------------------ track controls

  /** Toggle the torch (§5.2). No-op unless the track reports support. */
  async setTorch(on: boolean): Promise<void> {
    if (!this.track || !this.torchSupported) return
    try {
      await this.track.applyConstraints({
        advanced: [{ torch: on }],
      } as unknown as MediaTrackConstraints)
      this.torchOn = on
      this.emit()
    } catch {
      // Torch state stays as it was; the view reflects getState().
    }
  }

  /** Switch camera (§5.3): re-runs the ladder with the chosen deviceId. */
  async selectCamera(deviceId: string): Promise<void> {
    this.selectedDeviceId = deviceId
    this.emit()
    if (this.status === 'on' || this.status === 'starting') {
      this.stopLoopAndStream()
      this.status = 'off'
      await this.start()
    }
  }

  // ------------------------------------------------------------ decode loop

  /**
   * rAF sampling (§6.1–6.2): a capture happens only on a genuinely
   * new camera frame (`video.currentTime` changed, readyState ≥ 2)
   * and at most every 33 ms (30/s). The prefilter's per-showing
   * attempt management (§6.2) decides whether any decoder runs. The
   * full frame is captured (no fixed crop — the old qrbox is gone);
   * once a symbol has been localized, the attempt crops to the §6.3
   * ROI, with a full-frame retry on a cropped miss.
   */
  private loop = (): void => {
    if (this.status !== 'on' || this.disposed) return
    this.rafId = raf(this.loop)
    const video = this.videoElement()
    const now = performance.now()
    if (now - this.lastSampleAt < SAMPLE_INTERVAL_MS) return
    if (video.readyState < 2 || video.videoWidth === 0) return
    if (video.currentTime === this.lastVideoTime) return
    this.lastVideoTime = video.currentTime
    this.lastSampleAt = now
    this.sampledFrames++
    this.sampleTimes.push(now)

    // Frame-change prefilter on a 48×27 luminance thumbnail (§6.2).
    const thumb = this.drawToCanvas(video, 'thumb', 48, 27)
    if (!thumb) return
    const thumbCtx = thumb.getContext('2d', { willReadFrequently: true })
    if (!thumbCtx) return
    const thumbData = thumbCtx.getImageData(0, 0, 48, 27)
    const decision = this.prefilter.assess(thumbData)
    if (decision.grossMotion) this.roi.noteGrossMotion()
    if (!decision.attempt) return
    // An attempt is already in flight: this capture is NOT consumed
    // — `assess()` left the signature store untouched, so the same
    // showing is still attemptable when the decode finishes (§6.2).
    if (this.decoding) return

    // Full-frame capture at native resolution, capped at 1920 px.
    const scale = Math.min(
      1,
      MAX_LONG_EDGE / Math.max(video.videoWidth, video.videoHeight),
    )
    const w = Math.max(1, Math.round(video.videoWidth * scale))
    const h = Math.max(1, Math.round(video.videoHeight * scale))
    const canvas = this.drawToCanvas(video, 'capture', w, h)
    if (!canvas) return
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return
    const imageData = ctx.getImageData(0, 0, w, h)
    const frame: CapturedFrame = {
      data: imageData,
      width: w,
      height: h,
      timestamp: now,
    }

    const pipeline = this.pipeline
    if (!pipeline) return
    // The capture is now actually attempted: spend one attempt of
    // the showing's budget and record its signature (§6.2).
    this.prefilter.noteAttempt()
    this.decoding = true
    this.decodeAttempts++
    void this.runAttempt(pipeline, frame, canvas)
      .catch(() => {
        // "No symbol present" is the normal case; decoder failures
        // are not per-frame errors (03 §10).
      })
      .finally(() => {
        this.decoding = false
      })
  }

  /**
   * One attempted capture: run the pipeline — on the ROI crop when
   * one is known and the chain wants it, retrying on the full frame
   * before the capture is given up (§6.3; the retry spends another
   * attempt of the §6.2 budget, so it runs only while that budget
   * remains) — then deliver every validated
   * frame (the Grid stage's chromatic mode can return several from
   * one capture, §4.3; the call still counts as one attempt).
   */
  private async runAttempt(
    pipeline: CarrierDecoder,
    full: CapturedFrame,
    sourceCanvas: HTMLCanvasElement,
  ): Promise<void> {
    const roiRect =
      pipeline.wantsRoi === false
        ? null
        : this.roi.current(full.width, full.height)
    let frames: Uint8Array[] = []
    let cropAttempted = false
    let fromCrop = false
    if (roiRect) {
      const cropped = this.cropFrame(sourceCanvas, roiRect, full.timestamp)
      if (cropped) {
        cropAttempted = true
        frames = await this.pipelineFrames(pipeline, cropped)
        fromCrop = frames.length > 0
      }
    }
    if (frames.length === 0) {
      if (!cropAttempted) {
        // No ROI applied: the full frame is the attempt itself.
        frames = await this.pipelineFrames(pipeline, full)
      } else if (
        this.prefilter.attemptsInShowing < MAX_ATTEMPTS_PER_SHOWING
      ) {
        // The §6.3 full-frame retry after a cropped miss — it
        // spends another §6.2 attempt, so it runs only while the
        // showing's budget (§6.2) still has room.
        this.prefilter.noteRetry()
        frames = await this.pipelineFrames(pipeline, full)
      }
      // Otherwise the showing's §6.2 budget is spent: no retry.
    }

    if (frames.length === 0) {
      this.roi.noteAttemptedMiss()
      return
    }
    this.prefilter.noteSuccess()
    // ROI bookkeeping: bounds the pipeline reports are in the pixel
    // space of the frame it decoded — translate crop-relative
    // bounds back to full-frame coordinates.
    let bounds = this.pipelineBounds(pipeline)
    if (bounds && fromCrop && roiRect) {
      bounds = {
        x: bounds.x + roiRect.x,
        y: bounds.y + roiRect.y,
        width: bounds.width,
        height: bounds.height,
      }
    }
    this.roi.noteSuccess(bounds)
    if (this.disposed) return
    this.decodedFrames += frames.length
    for (const bytes of frames) this.onFrameBytes(bytes)
  }

  /** All validated frames a pipeline run yields (0..n, §4.3). */
  private async pipelineFrames(
    pipeline: CarrierDecoder,
    frame: CapturedFrame,
  ): Promise<Uint8Array[]> {
    const multi = (
      pipeline as { decodeAll?: (f: CapturedFrame) => Promise<Uint8Array[]> }
    ).decodeAll
    if (multi) return multi.call(pipeline, frame)
    const single = await pipeline.decode(frame)
    return single ? [single] : []
  }

  /** Bounds reported by the pipeline's last successful decoder, if any. */
  private pipelineBounds(pipeline: CarrierDecoder): SymbolBounds | null {
    return pipeline.lastSymbolBounds?.() ?? null
  }

  /** Crop a region out of the captured canvas into its own frame. */
  private cropFrame(
    source: HTMLCanvasElement,
    rect: SymbolBounds,
    timestamp: number,
  ): CapturedFrame | null {
    if (!this.cropCanvas) {
      this.cropCanvas = document.createElement('canvas')
    }
    const canvas = this.cropCanvas
    canvas.width = rect.width
    canvas.height = rect.height
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return null
    ctx.drawImage(
      source,
      rect.x,
      rect.y,
      rect.width,
      rect.height,
      0,
      0,
      rect.width,
      rect.height,
    )
    const data = ctx.getImageData(0, 0, rect.width, rect.height)
    return { data, width: rect.width, height: rect.height, timestamp }
  }

  private drawToCanvas(
    video: HTMLVideoElement,
    slot: 'capture' | 'thumb',
    width: number,
    height: number,
  ): HTMLCanvasElement | null {
    let canvas = slot === 'capture' ? this.captureCanvas : this.thumbCanvas
    if (!canvas) {
      canvas = document.createElement('canvas')
      if (slot === 'capture') this.captureCanvas = canvas
      else this.thumbCanvas = canvas
    }
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return null
    ctx.drawImage(video, 0, 0, width, height)
    return canvas
  }
}
