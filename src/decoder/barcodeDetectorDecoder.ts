/**
 * BarcodeDetector fast path — `03-receiver-design.md` §4.
 *
 * Where the platform provides `BarcodeDetector` (Chrome/Edge on
 * Android and desktop), it runs in front of zxing-wasm in the
 * pipeline: it is hardware/OS-accelerated and typically answers in
 * under a millisecond, so most frames never reach the WASM decoder.
 *
 * THE BINARY CAVEAT (`03` §4.2): `BarcodeDetector` exposes only
 * `rawValue`, a **string**. For byte-mode symbols carrying arbitrary
 * binary, the platform's string decoding (UTF-8) can be lossy —
 * invalid sequences may be replaced, silently corrupting the
 * payload. This decoder therefore returns *untrusted candidates*:
 * the string re-encoded with `TextEncoder`. The pipeline validates
 * every candidate (magic / version / lengths / CRC-32) and, on
 * failure, falls through to the next decoder with the same captured
 * frame — so this fast path can only ever save time, never lose a
 * frame the primary decoder would have caught.
 */

import type {
  CapturedFrame,
  CarrierDecoder,
  SymbolBounds,
} from './decoder';

/* Minimal structural types for the BarcodeDetector API, which is
 * not part of TypeScript's DOM lib. Only what this file uses. */
interface DetectedBarcodeLike {
  rawValue: string;
  format: string;
  /** Symbol location in the source image, where the platform reports it. */
  boundingBox?: { x: number; y: number; width: number; height: number };
}

interface BarcodeDetectorLike {
  detect(source: ImageData): Promise<DetectedBarcodeLike[]>;
}

interface BarcodeDetectorConstructorLike {
  new (options?: { formats?: string[] }): BarcodeDetectorLike;
  getSupportedFormats(): Promise<string[]>;
}

function barcodeDetectorConstructor():
  | BarcodeDetectorConstructorLike
  | undefined {
  return (
    globalThis as { BarcodeDetector?: BarcodeDetectorConstructorLike }
  ).BarcodeDetector;
}

/** Formats this app can consume, in BarcodeDetector naming. */
const WANTED_FORMATS = ['qr_code', 'aztec'] as const;

export class BarcodeDetectorDecoder implements CarrierDecoder {
  readonly id = 'barcode-detector';

  private detector: BarcodeDetectorLike | null = null;
  private initPromise: Promise<void> | null = null;
  private bounds: SymbolBounds | null = null;

  /** True where the platform exposes the API at all. */
  static isApiPresent(): boolean {
    return barcodeDetectorConstructor() !== undefined;
  }

  init(): Promise<void> {
    this.initPromise ??= (async () => {
      const ctor = barcodeDetectorConstructor();
      if (!ctor) {
        throw new Error('BarcodeDetector is not available on this platform');
      }
      const supported = await ctor.getSupportedFormats();
      const formats = WANTED_FORMATS.filter((format) =>
        supported.includes(format),
      );
      if (formats.length === 0) {
        throw new Error(
          `BarcodeDetector supports none of: ${WANTED_FORMATS.join(', ')}`,
        );
      }
      this.detector = new ctor({ formats: [...formats] });
    })();
    return this.initPromise;
  }

  async decode(frame: CapturedFrame): Promise<Uint8Array | null> {
    await this.init();
    if (!this.detector) return null;
    let found: DetectedBarcodeLike[];
    try {
      found = await this.detector.detect(frame.data);
    } catch {
      // detect() rejects on some platforms for transient reasons
      // (e.g. a frame mid-teardown). That is a miss, not an error:
      // the pipeline still has the frame for the next decoder.
      return null;
    }
    const first = found.find((barcode) => barcode.rawValue.length > 0);
    if (!first) return null;
    if (first.boundingBox) {
      // Reported for the §6.3 ROI; this path does not itself
      // consume an ROI (no `wantsRoi`), it only localizes.
      this.bounds = { ...first.boundingBox };
    }
    // Candidate bytes only — see the binary caveat above. Whether
    // these bytes are a real frame is the validator's call.
    return new TextEncoder().encode(first.rawValue);
  }

  /** Bounds of the most recently detected symbol (`03` §6.3). */
  lastSymbolBounds(): SymbolBounds | null {
    return this.bounds;
  }

  dispose(): void {
    this.detector = null;
  }
}
