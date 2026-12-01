// Grid carrier — receiver side (`enhanche-design/06-carrier-evaluation.md`
// §3.5.3, §5.1; decoder-layer contract in 03 §2 and §8).
//
// A `CarrierDecoder` whose decode() hands the captured frame's luma
// buffer to the Rust→WASM grid decoder (`decoder/grid/`, built by
// `decoder/grid/build.sh` into `decoder/grid/grid_decoder.wasm`).
// The WASM asset is bundled into `dist` and self-hosted via a Vite
// `?url` import — no CDN, offline after load (03 §3.2 pattern).
// Loading is lazy: nothing is fetched until init() or the first
// decode().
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

async function loadGridWasm(): Promise<GridWasmExports> {
  let instance: WebAssembly.Instance;
  try {
    const streaming = await WebAssembly.instantiateStreaming(
      fetch(gridWasmUrl),
      {},
    );
    instance = streaming.instance;
  } catch {
    // Fallback for servers without the application/wasm MIME type.
    const response = await fetch(gridWasmUrl);
    const bytes = await response.arrayBuffer();
    const result = await WebAssembly.instantiate(bytes, {});
    instance = result.instance;
  }
  return instance.exports as unknown as GridWasmExports;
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

export class GridDecoder implements CarrierDecoder {
  readonly id = 'grid-v1';

  private exportsPromise: Promise<GridWasmExports> | null = null;
  private exports: GridWasmExports | null = null;
  /** Payload of the most recent successful decode, for the WASM
   *  module's "same showing" (-2) result. */
  private lastPayload: Uint8Array | null = null;

  async init(): Promise<void> {
    if (this.exports) return;
    if (!this.exportsPromise) {
      this.exportsPromise = loadGridWasm();
    }
    this.exports = await this.exportsPromise;
  }

  async decode(frame: CapturedFrame): Promise<Uint8Array | null> {
    await this.init();
    const wasm = this.exports;
    if (!wasm) return null;
    const luma = toLuma(frame);
    const ptr = wasm.grid_alloc(luma.length);
    try {
      // Re-read memory.buffer after allocation: growing memory
      // detaches the previous ArrayBuffer.
      new Uint8Array(wasm.memory.buffer, ptr, luma.length).set(luma);
      const result = wasm.grid_decode(ptr, frame.width, frame.height, 0);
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
    this.exportsPromise = null;
    this.lastPayload = null;
  }
}

export const gridDecoder: CarrierDecoder = new GridDecoder();
