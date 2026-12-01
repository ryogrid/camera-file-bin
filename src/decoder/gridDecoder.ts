// Grid carrier — receiver side (`enhanche-design/06-carrier-evaluation.md`
// §3.5.3, §3.6, §5.1; decoder-layer contract in 03 §2, §4.3, §8).
//
// A `CarrierDecoder` whose decode() hands the captured frame's luma
// buffer to the Rust→WASM grid decoder (`decoder/grid/`, built by
// `decoder/grid/build.sh` into `decoder/grid/grid_decoder.wasm`).
// The WASM asset is bundled into `dist` and self-hosted via a Vite
// `?url` import — no CDN, offline after load (03 §3.2 pattern).
// Loading is lazy: nothing is fetched until init() or the first
// decode().
//
// Colour (06 §3.6): the same decoder doubles as the `grid-color`
// decoder. `decodeMulti()` first attempts the capture's luminance;
// if the capture is **chromatic** (mean inter-plane difference above
// `CHROMA_PLANE_THRESHOLD`, 03 §4.3 step 3) it then splits the
// capture into its R, G, and B planes and attempts each plane as a
// luminance image, whether or not the luminance attempt succeeded,
// returning every payload found. A plane IS a luma buffer, so the
// Rust decoder is unchanged — colour support is a property of this
// stage, not of the decoder core (03 §8).
//
// Each plane (and the luminance) runs on its **own WASM instance**:
// the module's "same showing" state (-2 below) keys on the previous
// call, so sharing one instance across planes would make plane G of
// a colour tile look like a re-photograph of plane R whenever their
// sync bytes and lengths coincide. Per-plane instances keep the -2
// meaning exact: same plane, same showing, photographed again.
//
// WASM ABI (hand-written glue, documented in the crate's lib.rs):
//   grid_alloc(len) -> ptr; grid_dealloc(ptr, len);
//   grid_decode(ptr, width, height, size_hint) -> i32
//     >= 0: payload length, bytes at grid_result_ptr();
//     -1:   no frame (erasure);
//     -2:   same showing as last time (sync byte + length equal) —
//           the result buffer still holds the previous payload.
//   grid_result_ptr() / grid_result_len() / grid_result_sync() /
//   grid_result_size().

import type { CapturedFrame, CarrierDecoder } from '../carrier/carrier';
import gridWasmUrl from './grid/grid_decoder.wasm?url';

/**
 * Chroma threshold of 03 §4.3 step 3 (0–255 scale): a capture whose
 * mean absolute inter-plane difference — (|R−G| + |G−B| + |R−B|)/3
 * averaged over its pixels — exceeds this is chromatic, and the
 * Grid stage attempts its colour planes. A monochrome symbol
 * photographs with near-identical planes, so the test is what keeps
 * mono symbols from costing three extra plane attempts per capture.
 */
export const CHROMA_PLANE_THRESHOLD = 10;

interface GridWasmExports {
  memory: WebAssembly.Memory;
  grid_alloc(len: number): number;
  grid_dealloc(ptr: number, len: number): void;
  grid_decode(ptr: number, width: number, height: number, sizeHint: number): number;
  grid_result_ptr(): number;
  grid_result_len(): number;
  grid_result_sync(): number;
  grid_result_size(): number;
}

/**
 * Fetch and compile the grid WASM module; every decoder core
 * instantiates its own copy of it (see the header note on -2
 * state). The `wasmBinary` seam (tests, mirroring
 * `ZxingDecoderOptions`) skips the fetch: Node cannot fetch the
 * `?url` asset. Called lazily — constructing a decoder fetches
 * nothing.
 */
async function compileGridModule(
  wasmBinary?: BufferSource,
): Promise<WebAssembly.Module> {
  if (wasmBinary !== undefined) {
    return WebAssembly.compile(wasmBinary);
  }
  const response = await fetch(gridWasmUrl);
  const bytes = await response.arrayBuffer();
  return WebAssembly.compile(bytes);
}

/** One WASM instance plus its "same showing" payload memory. */
class GridWasmCore {
  private exports: GridWasmExports | null = null;
  /** Payload of the most recent successful decode, for the WASM
   *  module's "same showing" (-2) result. */
  private lastPayload: Uint8Array | null = null;

  constructor(
    private readonly moduleSource: () => Promise<WebAssembly.Module>,
  ) {}

  async init(): Promise<void> {
    if (this.exports) return;
    const module = await this.moduleSource();
    const instance = await WebAssembly.instantiate(module, {});
    this.exports = instance.exports as unknown as GridWasmExports;
  }

  /** Decode one single-channel (luma) buffer; null on erasure. */
  async decodeLuma(
    luma: Uint8Array,
    width: number,
    height: number,
  ): Promise<Uint8Array | null> {
    await this.init();
    const wasm = this.exports;
    if (!wasm) return null;
    const ptr = wasm.grid_alloc(luma.length);
    try {
      // Re-read memory.buffer after allocation: growing memory
      // detaches the previous ArrayBuffer.
      new Uint8Array(wasm.memory.buffer, ptr, luma.length).set(luma);
      const result = wasm.grid_decode(ptr, width, height, 0);
      if (result === -1) return null;
      if (result === -2) {
        // Same showing re-photographed (§3.5.3 step 6): the payload
        // is the one already returned for the previous capture.
        return this.lastPayload ? this.lastPayload.slice() : null;
      }
      const outPtr = wasm.grid_result_ptr();
      const outLen = wasm.grid_result_len();
      const payload = new Uint8Array(
        wasm.memory.buffer,
        outPtr,
        outLen,
      ).slice();
      this.lastPayload = payload;
      return payload.slice();
    } finally {
      wasm.grid_dealloc(ptr, luma.length);
    }
  }

  dispose(): void {
    this.exports = null;
    this.lastPayload = null;
  }
}

/** Convert an RGBA ImageData buffer to luma (BT.601). */
function toLuma(frame: CapturedFrame): Uint8Array {
  const { data } = frame.data;
  const pixels = frame.width * frame.height;
  const luma = new Uint8Array(pixels);
  for (let i = 0; i < pixels; i++) {
    const r = data[i * 4];
    const g = data[i * 4 + 1];
    const b = data[i * 4 + 2];
    luma[i] = (r * 299 + g * 587 + b * 114) / 1000;
  }
  return luma;
}

/** Extract one colour channel of a capture as a single-channel buffer. */
export function extractPlane(
  frame: CapturedFrame,
  channel: 0 | 1 | 2,
): Uint8Array {
  const { data } = frame.data;
  const pixels = frame.width * frame.height;
  const plane = new Uint8Array(pixels);
  for (let i = 0; i < pixels; i++) {
    plane[i] = data[i * 4 + channel];
  }
  return plane;
}

/**
 * Mean absolute inter-plane difference of a capture (03 §4.3):
 * (|R−G| + |G−B| + |R−B|)/3 averaged over pixels, on a 0–255 scale.
 * Computed on a strided sample (every 4th pixel in each dimension):
 * the statistic is a whole-image mean and the threshold has an order
 * of magnitude of margin on both sides (mono photographs sit near
 * 0–5, colour tiles near 170), so sampling cannot flip the verdict
 * in practice — it only keeps the test cheaper than the decode it
 * gates.
 */
export function meanInterPlaneDifference(frame: CapturedFrame): number {
  const { data } = frame.data;
  const { width, height } = frame;
  const stride = 4;
  let sum = 0;
  let count = 0;
  for (let y = 0; y < height; y += stride) {
    let off = (y * width) * 4;
    for (let x = 0; x < width; x += stride) {
      const r = data[off];
      const g = data[off + 1];
      const b = data[off + 2];
      sum += (Math.abs(r - g) + Math.abs(g - b) + Math.abs(r - b)) / 3;
      count++;
      off += stride * 4;
    }
  }
  return count === 0 ? 0 : sum / count;
}

/** True when a capture is chromatic per the §4.3 step-3 test. */
export function isChromatic(frame: CapturedFrame): boolean {
  return meanInterPlaneDifference(frame) > CHROMA_PLANE_THRESHOLD;
}

export interface GridDecoderOptions {
  /**
   * WASM module bytes, skipping the `?url` fetch. Test seam only
   * (mirroring `ZxingDecoderOptions.moduleOverrides`); production
   * code never sets it.
   */
  wasmBinary?: BufferSource;
}

export class GridDecoder implements CarrierDecoder {
  readonly id = 'grid-v1';

  private modulePromise: Promise<WebAssembly.Module> | null = null;
  private readonly lumaCore: GridWasmCore;
  /** Per-plane cores for the chromatic path, created lazily. */
  private readonly planeCores: (GridWasmCore | null)[] = [null, null, null];

  constructor(private readonly options: GridDecoderOptions = {}) {
    const source = () => this.module();
    this.lumaCore = new GridWasmCore(source);
  }

  /** The shared compiled module, fetched/compiled on first use. */
  private module(): Promise<WebAssembly.Module> {
    this.modulePromise ??= compileGridModule(this.options.wasmBinary);
    return this.modulePromise;
  }

  async init(): Promise<void> {
    await this.lumaCore.init();
  }

  private planeCore(channel: 0 | 1 | 2): GridWasmCore {
    let core = this.planeCores[channel];
    if (!core) {
      core = new GridWasmCore(() => this.module());
      this.planeCores[channel] = core;
    }
    return core;
  }

  async decode(frame: CapturedFrame): Promise<Uint8Array | null> {
    return this.lumaCore.decodeLuma(toLuma(frame), frame.width, frame.height);
  }

  /**
   * Plane entry point: decode a single-channel buffer (one colour
   * plane of a capture, extracted by `extractPlane`) through the
   * Rust WASM decoder on that channel's own core.
   */
  async decodePlane(
    plane: Uint8Array,
    width: number,
    height: number,
    channel: 0 | 1 | 2,
  ): Promise<Uint8Array | null> {
    return this.planeCore(channel).decodeLuma(plane, width, height);
  }

  /**
   * The §4.3 step-3 Grid stage: attempt the luminance; if the
   * capture is chromatic, attempt the R, G, and B planes regardless
   * of the luminance outcome and return every payload found (up to
   * three plane frames plus a possible luminance delivery — the
   * pipeline validates and the engine dedups each independently).
   * A non-chromatic capture is decided by the luminance attempt
   * alone.
   */
  async decodeMulti(frame: CapturedFrame): Promise<Uint8Array[]> {
    const results: Uint8Array[] = [];
    const luma = await this.decode(frame);
    if (luma) results.push(luma);
    if (isChromatic(frame)) {
      for (const channel of [0, 1, 2] as const) {
        const payload = await this.decodePlane(
          extractPlane(frame, channel),
          frame.width,
          frame.height,
          channel,
        );
        if (payload) results.push(payload);
      }
    }
    return results;
  }

  dispose(): void {
    this.lumaCore.dispose();
    for (const core of this.planeCores) core?.dispose();
  }
}

export const gridDecoder: CarrierDecoder = new GridDecoder();
