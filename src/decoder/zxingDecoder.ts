/**
 * Primary decoder: zxing-wasm (ZXing-C++) — `03-receiver-design.md` §3.
 *
 * Reads QR Code and Aztec — every standard symbology the sender can
 * emit — and returns the payload as raw bytes (`result.bytes`),
 * which the binary frame format requires. The format list is
 * restricted to `[QRCode, Aztec]` to keep per-attempt cost down and
 * avoid false positives from other symbologies in the scene; Data
 * Matrix is deliberately not advertised (the sender cannot produce
 * it, `06` §4.4).
 *
 * All zxing-wasm API knowledge is confined to this file. The reader
 * WASM is loaded lazily on first use and always from the app's own
 * assets: the library's default `locateFile` fetches from a public
 * CDN, which would break offline use and the no-external-assets
 * rule, so it is overridden with the Vite `?url` asset (`03` §3.2).
 */

import {
  prepareZXingModule,
  readBarcodes,
  type ReadResult,
  type ZXingModuleOverrides,
} from 'zxing-wasm/reader';
import zxingReaderWasmUrl from 'zxing-wasm/reader/zxing_reader.wasm?url';
import type {
  CapturedFrame,
  CarrierDecoder,
  SymbolBounds,
} from './decoder';

export interface ZxingDecoderOptions {
  /**
   * Extra Emscripten module overrides, merged over the self-hosted
   * `locateFile`. Test seam only (e.g. injecting `wasmBinary` where
   * the web glue cannot fetch from a file path); production code
   * never sets it. The library caches the module per overrides, so
   * a process should not mix override sets.
   */
  moduleOverrides?: ZXingModuleOverrides;
}

export class ZxingDecoder implements CarrierDecoder {
  readonly id = 'zxing';

  /**
   * ZXing accepts (and benefits from) the §6.3 region of interest:
   * the controller crops attempts to the last known symbol location
   * when any decoder in the chain raises this flag.
   */
  readonly wantsRoi = true;

  private initPromise: Promise<void> | null = null;
  private bounds: SymbolBounds | null = null;

  constructor(private readonly options: ZxingDecoderOptions = {}) {}

  init(): Promise<void> {
    this.initPromise ??= (async () => {
      await prepareZXingModule({
        overrides: {
          locateFile: (path: string) =>
            path.endsWith('.wasm') ? zxingReaderWasmUrl : path,
          ...this.options.moduleOverrides,
        },
        fireImmediately: true,
      });
    })();
    return this.initPromise;
  }

  async decode(frame: CapturedFrame): Promise<Uint8Array | null> {
    await this.init();
    const results = await readBarcodes(frame.data, {
      formats: ['QRCode', 'Aztec'],
      tryHarder: true,
      maxNumberOfSymbols: 1,
    });
    const first = results.find((result: ReadResult) => result.isValid);
    if (!first) return null;
    // The result's position points localize the symbol for the
    // §6.3 ROI: keep their bounding box for the controller.
    const { topLeft, topRight, bottomLeft, bottomRight } = first.position;
    const xs = [topLeft.x, topRight.x, bottomLeft.x, bottomRight.x];
    const ys = [topLeft.y, topRight.y, bottomLeft.y, bottomRight.y];
    const minX = Math.min(...xs);
    const minY = Math.min(...ys);
    this.bounds = {
      x: minX,
      y: minY,
      width: Math.max(...xs) - minX,
      height: Math.max(...ys) - minY,
    };
    return first.bytes;
  }

  /** Bounds of the most recently decoded symbol (`03` §6.3). */
  lastSymbolBounds(): SymbolBounds | null {
    return this.bounds;
  }

  dispose(): void {
    // The WASM module is a process-wide singleton owned by the
    // library; there is nothing per-instance to release. Decoding
    // simply stops when the engine stops calling.
  }
}
