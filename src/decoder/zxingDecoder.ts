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
import type { CapturedFrame, CarrierDecoder } from './decoder';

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

  private initPromise: Promise<void> | null = null;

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
    return first ? first.bytes : null;
  }

  dispose(): void {
    // The WASM module is a process-wide singleton owned by the
    // library; there is nothing per-instance to release. Decoding
    // simply stops when the engine stops calling.
  }
}
