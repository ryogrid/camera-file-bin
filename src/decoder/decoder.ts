/**
 * Decoder layer and the per-frame decode pipeline.
 *
 * Interfaces and attempt order are normative in
 * `03-receiver-design.md` §2 and §4.3; `05`/`06` reference that order
 * and this module implements it. Decoders return *candidate* bytes;
 * a candidate becomes a frame only after the injected validator
 * (protocol magic / version / lengths / CRC-32, owned by
 * `protocol/format.ts`) accepts it. Decoder output is never trusted
 * directly — that is what makes lossy fast paths and experimental
 * custom carriers safe to try.
 */

import { BarcodeDetectorDecoder } from './barcodeDetectorDecoder';
import { ZxingDecoder } from './zxingDecoder';

/** One captured camera frame, as handed to every decoder. */
export interface CapturedFrame {
  data: ImageData; // full-resolution capture (see `03` §6.1)
  width: number;
  height: number;
  timestamp: number; // performance.now() at capture
}

/** Axis-aligned bounding box of a decoded symbol, in capture pixels. */
export interface SymbolBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CarrierDecoder {
  readonly id: string; // 'zxing' | 'barcode-detector' | 'grid-v1' | …
  /** Load WASM etc.; idempotent. Rejects if the decoder cannot run at all. */
  init(): Promise<void>;
  /**
   * Inspect one captured camera frame. Returns the raw payload bytes
   * of the first decodable symbol, or null. Implementations must not
   * throw for "no symbol present" — that is the normal case.
   */
  decode(frame: CapturedFrame): Promise<Uint8Array | null>;
  /**
   * Optional multi-frame variant of `decode` for the one stage the
   * pipeline allows to return several frames from a single capture
   * (`03` §4.3 step 3: the Grid stage's chromatic mode returns up to
   * three plane frames, plus a possible luminance delivery). When a
   * decoder implements this, the pipeline prefers it over `decode`.
   * Returned payloads are unvalidated candidates, like `decode`'s.
   */
  decodeMulti?(frame: CapturedFrame): Promise<Uint8Array[]>;
  dispose(): void;
  /**
   * Bounds of the symbol this decoder most recently decoded, in the
   * pixel space of the frame it was decoded from, when the
   * decoder's results carry a location (`03` §6.3). Decoders whose
   * results carry none simply do not implement this, and the ROI
   * stays unset for their path.
   */
  lastSymbolBounds?(): SymbolBounds | null;
  /**
   * Optional capability flags for custom carriers (`03` §8): the
   * camera controller honours flags, it never branches on decoder
   * IDs.
   */
  wantsRoi?: boolean;
  minLongEdgePx?: number;
}

/**
 * Frame validation, injected by the receiver engine: true iff the
 * candidate bytes are a well-formed protocol frame (magic, version,
 * lengths and CRC-32 all check out).
 */
export type FrameValidator = (bytes: Uint8Array) => boolean;

/** Thrown when not one decoder in the pipeline can run (`03` §4.3). */
export class DecoderUnavailableError extends Error {
  constructor(message: string, cause?: unknown) {
    super(
      cause instanceof Error ? `${message}: ${cause.message}` : message,
    );
    this.name = 'DecoderUnavailableError';
    if (cause !== undefined) {
      // `Error.cause` is ES2022; the project's lib is ES2020, so
      // assign it structurally instead of via constructor options.
      (this as { cause?: unknown }).cause = cause;
    }
  }
}

export interface DecoderAttemptStats {
  /** Frames this decoder was tried on. */
  attempts: number;
  /** Validated frames this decoder produced. */
  hits: number;
}

/**
 * Pipeline counters, feeding the diagnostics of `03` §6.4 (the
 * fast-path vs primary split is `perDecoder`). Rates are derived by
 * the engine over its own time windows; these are cumulative counts.
 */
export interface DecodePipelineStats {
  framesAttempted: number;
  /** Candidates returned by any decoder (before validation). */
  candidatesReturned: number;
  /** Candidates that passed validation. */
  validatedFrames: number;
  /**
   * Candidates that failed validation. A failure never discards the
   * captured frame: the pipeline falls through to the next decoder
   * with the same frame (`03` §4.2).
   */
  crcFailures: number;
  perDecoder: Record<string, DecoderAttemptStats>;
}

/**
 * The decoder chain of `03` §4.3. The constructor takes the
 * candidate decoders in canonical attempt order —
 * BarcodeDetector fast path, Grid, zxing-wasm — and `init()` drops
 * the ones that cannot run in this environment (availability is a
 * separate question from per-frame order). Per captured frame:
 *
 * 1. the decoder that produced the most recent valid frame
 *    (stickiness — a session uses one carrier throughout), then
 * 2. the remaining decoders in canonical order,
 *
 * with early exit on the first candidate that validates. A candidate
 * that fails validation falls through to the next decoder *with the
 * same captured frame*: the fast path can save time but never lose
 * a frame the primary decoder would have caught.
 */
export class DecodePipeline implements CarrierDecoder {
  readonly id = 'pipeline';

  private readonly candidates: CarrierDecoder[];
  private readonly validate: FrameValidator;
  private chain: CarrierDecoder[] = [];
  private initPromise: Promise<void> | null = null;
  private lastSuccessful: CarrierDecoder | null = null;
  private readonly stats: DecodePipelineStats = {
    framesAttempted: 0,
    candidatesReturned: 0,
    validatedFrames: 0,
    crcFailures: 0,
    perDecoder: {},
  };

  constructor(candidates: CarrierDecoder[], validate: FrameValidator) {
    this.candidates = candidates;
    this.validate = validate;
  }

  init(): Promise<void> {
    this.initPromise ??= (async () => {
      const results = await Promise.allSettled(
        this.candidates.map((decoder) => decoder.init()),
      );
      this.chain = this.candidates.filter(
        (_, i) => results[i].status === 'fulfilled',
      );
      if (this.chain.length === 0) {
        const firstFailure = results.find(
          (r): r is PromiseRejectedResult => r.status === 'rejected',
        );
        throw new DecoderUnavailableError(
          'No barcode decoder can run in this browser',
          firstFailure?.reason,
        );
      }
    })();
    return this.initPromise;
  }

  /** Ids of the decoders that survived `init()`, in canonical order. */
  get activeDecoderIds(): string[] {
    return this.chain.map((decoder) => decoder.id);
  }

  /** Id of the decoder that produced the most recent valid frame. */
  get lastDecoderId(): string | null {
    return this.lastSuccessful?.id ?? null;
  }

  /** True when any decoder in the live chain accepts an ROI (`03` §8). */
  get wantsRoi(): boolean {
    return this.chain.some((decoder) => decoder.wantsRoi);
  }

  /**
   * Bounds of the most recently decoded symbol, delegated to the
   * decoder that produced it (`03` §6.3); null when that decoder
   * reports no location. Bounds are in the pixel space of the frame
   * the symbol was decoded from (a cropped frame's bounds are
   * relative to the crop — the controller translates).
   */
  lastSymbolBounds(): SymbolBounds | null {
    return this.lastSuccessful?.lastSymbolBounds?.() ?? null;
  }

  getStats(): DecodePipelineStats {
    return {
      ...this.stats,
      perDecoder: Object.fromEntries(
        Object.entries(this.stats.perDecoder).map(([id, s]) => [id, { ...s }]),
      ),
    };
  }

  async decode(frame: CapturedFrame): Promise<Uint8Array | null> {
    const results = await this.decodeAll(frame);
    return results.length > 0 ? results[0] : null;
  }

  /**
   * Run the chain over one capture and return **every** validated
   * frame it yields. Normally that is at most one — the chain exits
   * early on the first stage that validates — but the Grid stage's
   * chromatic mode (`03` §4.3 step 3) may return up to three plane
   * frames (plus a possible luminance delivery) from one capture.
   * However many frames come back, the call counts as **one**
   * showing-attempt in the stats and for §6.2's attempt budget.
   */
  async decodeAll(frame: CapturedFrame): Promise<Uint8Array[]> {
    await this.init();
    const sticky =
      this.lastSuccessful && this.chain.includes(this.lastSuccessful)
        ? this.lastSuccessful
        : null;
    const order = sticky
      ? [sticky, ...this.chain.filter((decoder) => decoder !== sticky)]
      : this.chain;

    this.stats.framesAttempted++;
    for (const decoder of order) {
      const per = (this.stats.perDecoder[decoder.id] ??= {
        attempts: 0,
        hits: 0,
      });
      per.attempts++;
      let candidates: Uint8Array[];
      try {
        candidates = decoder.decodeMulti
          ? await decoder.decodeMulti(frame)
          : [await decoder.decode(frame)].filter(
              (c): c is Uint8Array => c !== null,
            );
      } catch {
        // A throwing decoder is a miss, not a fatal error: the
        // remaining decoders still get the frame.
        candidates = [];
      }
      const validated: Uint8Array[] = [];
      for (const candidate of candidates) {
        this.stats.candidatesReturned++;
        if (this.validate(candidate)) {
          validated.push(candidate);
        } else {
          // Candidate failed validation (e.g. the BarcodeDetector
          // string path mangled a binary payload): it is dropped,
          // and a single-result stage falls through to the next
          // decoder with the SAME captured frame (`03` §4.2).
          this.stats.crcFailures++;
        }
      }
      if (validated.length > 0) {
        per.hits += validated.length;
        this.stats.validatedFrames += validated.length;
        this.lastSuccessful = decoder;
        return validated;
      }
    }
    return [];
  }

  dispose(): void {
    for (const decoder of this.candidates) {
      try {
        decoder.dispose();
      } catch {
        // Disposal is best-effort; one decoder must not block others.
      }
    }
    this.chain = [];
    this.lastSuccessful = null;
  }
}

/**
 * Load the Grid decoder (`decoder/gridDecoder.ts`, a separate
 * WASM-backed module). The specifier is literal so the bundler
 * includes the module and its `grid_decoder.wasm` asset in the
 * build. Contract expected from that module: a default export that
 * is a `CarrierDecoder` (instance or class), or a `gridDecoder`
 * instance, or an async `createGridDecoder()` factory. Any load
 * failure simply means the Grid carrier is not registered on the
 * receiver side.
 */
async function loadGridDecoder(): Promise<CarrierDecoder | null> {
  try {
    const mod = (await import('./gridDecoder')) as unknown as Record<
      string,
      unknown
    >;
    const candidate =
      mod.gridDecoder ?? mod.default ?? mod.createGridDecoder;
    let decoder: unknown = candidate;
    if (typeof candidate === 'function') {
      try {
        decoder = await (candidate as () => Promise<unknown> | unknown)();
      } catch {
        // A class-shaped export: construct instead of call.
        decoder = new (candidate as new () => unknown)();
      }
    }
    if (
      decoder !== null &&
      typeof decoder === 'object' &&
      typeof (decoder as CarrierDecoder).init === 'function' &&
      typeof (decoder as CarrierDecoder).decode === 'function'
    ) {
      return decoder as CarrierDecoder;
    }
    return null;
  } catch {
    return null;
  }
}

export interface DecodePipelineOptions {
  /** Set false to omit the BarcodeDetector fast path. Default: include. */
  includeBarcodeDetector?: boolean;
  /** Set false to skip loading the Grid decoder. Default: load if present. */
  includeGrid?: boolean;
  /** Supply a Grid decoder explicitly (skips the dynamic load). */
  gridDecoder?: CarrierDecoder | null;
}

/**
 * Assemble and initialise the standard pipeline: BarcodeDetector
 * fast path (where the platform offers it) → Grid (if its module is
 * present) → zxing-wasm. Rejects with `DecoderUnavailableError` if
 * no decoder can run at all.
 */
export async function createDecodePipeline(
  validate: FrameValidator,
  options: DecodePipelineOptions = {},
): Promise<DecodePipeline> {
  const candidates: CarrierDecoder[] = [];
  if (options.includeBarcodeDetector !== false) {
    candidates.push(new BarcodeDetectorDecoder());
  }
  const grid =
    options.gridDecoder ??
    (options.includeGrid === false ? null : await loadGridDecoder());
  if (grid) candidates.push(grid);
  candidates.push(new ZxingDecoder());
  const pipeline = new DecodePipeline(candidates, validate);
  await pipeline.init();
  return pipeline;
}
