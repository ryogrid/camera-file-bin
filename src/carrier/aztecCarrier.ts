/**
 * Aztec carrier (dense standard option) — `06-carrier-evaluation.md`
 * §3.2, `02-sender-design.md` §5.2.
 *
 * Encoded with zxing-wasm's writer (`writeBarcode`), which accepts
 * the raw frame bytes as a `Uint8Array` — no text transcoding. The
 * writer's WASM is loaded lazily on first encode and always from the
 * app's own assets (the `?url` import below), never the CDN default.
 *
 * Robustness is NOT mapped per profile in v1: every profile uses the
 * single constant `AZTEC_ECC_PERCENT = 23` — the writer's standard
 * default share — passed explicitly so a library default change can
 * never silently alter the wire behaviour (`06` §3.2). In the
 * zxing-wasm v3 writer API the percentage is expressed through the
 * symbology options string as `ecLevel=23%` (there is no dedicated
 * `eccPercent` field; verified against zxing-wasm 3.1.8).
 *
 * The renderable's matrix comes from the writer result's `symbol`
 * (a one-channel image at scale 1: 0 = dark, 255 = light), so the
 * reported module count is whatever the writer actually produced.
 * Aztec requires no quiet zone (`06` §3.2); the stage adds its own
 * visual border.
 */

import {
  prepareZXingModule,
  writeBarcode,
  type ZXingModuleOverrides,
} from 'zxing-wasm/writer';
import zxingWriterWasmUrl from 'zxing-wasm/writer/zxing_writer.wasm?url';
import {
  CarrierCapacityError,
  createRenderable,
  type CarrierEncoder,
  type CarrierEncodeOptions,
  type CarrierRenderable,
} from './carrier';

/** The one Aztec error-correction share used for every profile. */
export const AZTEC_ECC_PERCENT = 23;

export interface AztecCarrierOptions {
  /**
   * Extra Emscripten module overrides, merged over the self-hosted
   * `locateFile`. This is a test seam (e.g. injecting `wasmBinary`
   * where the web glue cannot fetch from a file path); production
   * code uses the default instance and never sets it. Note the
   * library caches the module per overrides, so a process should
   * not mix override sets.
   */
  moduleOverrides?: ZXingModuleOverrides;
}

class AztecCarrierEncoder implements CarrierEncoder {
  readonly id = 'aztec';
  readonly displayName = 'Aztec Code';
  readonly framesPerShowing = 1 as const;

  private initPromise: Promise<void> | null = null;

  constructor(private readonly options: AztecCarrierOptions = {}) {
    // `options` here are the carrier's own construction options
    // (module overrides), not the per-encode options.
  }

  private init(): Promise<void> {
    this.initPromise ??= (async () => {
      await prepareZXingModule({
        overrides: {
          locateFile: (path: string) =>
            path.endsWith('.wasm') ? zxingWriterWasmUrl : path,
          ...this.options.moduleOverrides,
        },
        fireImmediately: true,
      });
    })();
    return this.initPromise;
  }

  async encode(
    bytes: Uint8Array,
    // Ignored in v1: Aztec uses the flat `AZTEC_ECC_PERCENT` for
    // every profile instead of the per-profile robustness levels.
    _opts: CarrierEncodeOptions,
  ): Promise<CarrierRenderable> {
    await this.init();
    const result = await writeBarcode(bytes, {
      format: 'Aztec',
      options: `ecLevel=${AZTEC_ECC_PERCENT}%`,
      scale: 1,
      rotate: 0,
      invert: false,
      addHRT: false,
      addQuietZones: false,
    });
    if (result.error) {
      throw new CarrierCapacityError(
        `Aztec Code cannot hold ${bytes.length} bytes: ${result.error}`,
      );
    }
    const { symbol } = result;
    if (symbol.width !== symbol.height) {
      // Aztec symbols are square; a non-square result means the
      // writer API changed shape under us — fail loudly, not weirdly.
      throw new Error(
        `Unexpected Aztec symbol geometry: ${symbol.width}×${symbol.height}`,
      );
    }
    const modules = new Uint8Array(symbol.width * symbol.height);
    for (let i = 0; i < modules.length; i++) {
      modules[i] = symbol.data[i] < 128 ? 1 : 0;
    }
    return createRenderable(this.id, { size: symbol.width, modules }, 0);
  }
}

export const aztecCarrierEncoder: CarrierEncoder = new AztecCarrierEncoder();
export { AztecCarrierEncoder };
export default aztecCarrierEncoder;
