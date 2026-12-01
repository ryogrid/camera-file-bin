/**
 * Carrier layer — shared encoder interface and registry.
 *
 * A *carrier* is the on-screen symbology a protocol frame is drawn as
 * (QR Code, Aztec Code, the custom Grid code, …). Protocol frames are
 * carrier-agnostic byte strings (`01-transfer-format.md`); this module
 * is the only sender-side place that knows symbologies exist.
 *
 * Interface per `02-sender-design.md` §5.1; carrier set, labels and the
 * default per `06-carrier-evaluation.md` §4.1; stage contract per
 * `04-ui-design.md` §3.2 / `06` §5.2.
 */

/**
 * The decoder half of the carrier layer lives in
 * `decoder/decoder.ts`; `03-receiver-design.md` §2 presents both
 * halves as this module's contract, so the two core types are
 * re-exported here for the decoder modules that import them from
 * `carrier/carrier.ts`. Type-only: no runtime dependency.
 */
export type { CapturedFrame, CarrierDecoder } from '../decoder/decoder';

/** Identifiers of the carriers the v1 build can ship. */
export type CarrierId = 'qr' | 'aztec' | 'grid' | 'grid-color';

/**
 * Per-profile robustness, mapped per carrier (`02` §5.1):
 * Reliable → `high`, Balanced → `medium`, Fast → `low`.
 * For QR those are exactly `01`'s EC levels Q / M / L. Aztec is the v1
 * exception: it ignores the per-profile levels and uses one flat
 * `eccPercent` for all profiles (`06` §3.2, `aztecCarrier.ts`).
 */
export type CarrierRobustness = 'low' | 'medium' | 'high';

/**
 * Robustness a sender passes for META frames. On QR this yields EC-Q,
 * which is what `01` §4.1 mandates for META regardless of profile; on
 * carriers without a per-frame robustness knob (Aztec v1, Grid) it is
 * a no-op, which also satisfies §4.1 ("at least as strong as the
 * profile's DATA setting").
 */
export const META_ROBUSTNESS: CarrierRobustness = 'high';

/**
 * A symbol as a bitmap of modules, without any quiet zone.
 * Row-major, `size * size` entries; `1` = dark module, `0` = light.
 * (The shape `05-implementation-plan.md` §2.1 calls `ModuleMatrix`, so
 * the stage component can render it directly.)
 */
export interface ModuleMatrix {
  /** Modules across (the symbol is square for every v1 carrier). */
  size: number;
  modules: Uint8Array;
}

export interface CarrierEncodeOptions {
  /** Per-profile robustness, mapped per carrier (see above). */
  robustness: CarrierRobustness;
}

/**
 * The encoded form of one frame, ready to be shown on the stage.
 * Opaque to the sender engine: it carries the module matrix for the
 * stage component plus its own `draw()` for direct canvas painting.
 */
export interface CarrierRenderable {
  carrierId: string;
  /** Modules across, *including* the quiet zone (for sizing). */
  modules: number;
  /** Quiet-zone width per side, in modules (QR: 4, Aztec: 0, Grid: 1 — its tile border). */
  quietZoneModules: number;
  /** The symbol itself, without the quiet zone. */
  matrix: ModuleMatrix;
  /**
   * Paint the symbol — centred, at an integer module pitch, on a
   * white tile of `sizePx` × `sizePx` device pixels. The quiet zone
   * is part of the painted tile.
   */
  draw(ctx: CanvasRenderingContext2D, sizePx: number): void;
}

export interface CarrierEncoder {
  readonly id: string; // 'qr' | 'aztec' | 'grid' | 'grid-color' | …
  readonly displayName: string;
  /**
   * How many protocol frames one displayed tile carries: 1 for the
   * monochrome carriers, 3 for grid-color (`06` §3.6). This
   * capability is the ONLY carrier property the schedule and the
   * sender engine read (`02` §5.1): it decides how many schedule
   * entries one showing consumes.
   */
  readonly framesPerShowing: 1 | 3;
  /**
   * Encode one protocol frame. Rejects with `CarrierCapacityError`
   * if `bytes` cannot be represented at the requested robustness.
   * Must be deterministic. Async because the Aztec encoder
   * (zxing-wasm `writeBarcode`) returns a Promise; the QR encoder
   * resolves immediately. Encode-ahead in the sender engine
   * (`02` §5.3) absorbs the latency uniformly.
   */
  encode(
    bytes: Uint8Array,
    opts: CarrierEncodeOptions,
  ): Promise<CarrierRenderable>;
  /**
   * Present iff `framesPerShowing > 1`: encode ONE tile from exactly
   * `framesPerShowing` frames, in channel order (R, G, B for 3).
   * The engine hands over the next `framesPerShowing` non-META
   * schedule entries (peeked, not consumed, across a META
   * interruption, `02` §4.1); META frames are never passed here.
   */
  encodeTile?(
    frames: Uint8Array[],
    opts: CarrierEncodeOptions,
  ): Promise<CarrierRenderable>;
}

/** Thrown when a frame does not fit the carrier at the requested robustness. */
export class CarrierCapacityError extends Error {
  constructor(message: string, cause?: unknown) {
    super(
      cause instanceof Error ? `${message}: ${cause.message}` : message,
    );
    this.name = 'CarrierCapacityError';
    if (cause !== undefined) {
      // `Error.cause` is ES2022; the project's lib is ES2020, so
      // assign it structurally instead of via constructor options.
      (this as { cause?: unknown }).cause = cause;
    }
  }
}

/**
 * Paint a module matrix (plus its quiet zone) onto a canvas context
 * as a white tile of `sizePx` × `sizePx` device pixels, centred, at
 * an integer module pitch wherever the size allows one — hard-edged
 * modules are what the receiving camera resolves (`02` §5.4). This
 * is the shared implementation behind `CarrierRenderable.draw`.
 */
export function paintModuleMatrix(
  ctx: CanvasRenderingContext2D,
  matrix: ModuleMatrix,
  quietZoneModules: number,
  sizePx: number,
): void {
  const total = matrix.size + quietZoneModules * 2;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, sizePx, sizePx);
  ctx.fillStyle = '#000000';
  const pitch = Math.floor(sizePx / total);
  if (pitch >= 1) {
    const drawn = pitch * total;
    const origin = Math.floor((sizePx - drawn) / 2);
    for (let y = 0; y < matrix.size; y++) {
      for (let x = 0; x < matrix.size; x++) {
        if (matrix.modules[y * matrix.size + x]) {
          ctx.fillRect(
            origin + (x + quietZoneModules) * pitch,
            origin + (y + quietZoneModules) * pitch,
            pitch,
            pitch,
          );
        }
      }
    }
  } else {
    // Stage smaller than one device pixel per module: snap module
    // edges to device pixels so neighbours never bleed into each
    // other. (CodeStage warns the user once the painted pitch drops
    // below 4 device px/module, `05` R6; this branch is the last
    // resort far below that threshold.)
    const scale = sizePx / total;
    for (let y = 0; y < matrix.size; y++) {
      for (let x = 0; x < matrix.size; x++) {
        if (matrix.modules[y * matrix.size + x]) {
          const x0 = Math.round((x + quietZoneModules) * scale);
          const x1 = Math.round((x + quietZoneModules + 1) * scale);
          const y0 = Math.round((y + quietZoneModules) * scale);
          const y1 = Math.round((y + quietZoneModules + 1) * scale);
          ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
        }
      }
    }
  }
}

/** Build a `CarrierRenderable` from a symbol matrix and its quiet zone. */
export function createRenderable(
  carrierId: string,
  matrix: ModuleMatrix,
  quietZoneModules: number,
): CarrierRenderable {
  return {
    carrierId,
    matrix,
    quietZoneModules,
    modules: matrix.size + quietZoneModules * 2,
    draw(ctx, sizePx) {
      paintModuleMatrix(ctx, matrix, quietZoneModules, sizePx);
    },
  };
}

/* ------------------------------------------------------------------ */
/* Registry                                                            */
/* ------------------------------------------------------------------ */

/** One row of the UI's Code-type setting (`04` §4.3.1, `06` §4.1). */
export interface CarrierInfo {
  id: CarrierId;
  /** Setting label, worded by effect — decided in `06` §4.1. */
  label: string;
  displayName: string;
  /** Short effect phrase (the part of the label after the name). */
  effect: string;
  /** Experimental carriers are labelled as such in the UI. */
  experimental: boolean;
  isDefault: boolean;
  /**
   * Frames carried by one displayed tile (mirrors the encoder's
   * capability, `02` §5.1). Registry metadata because the sender
   * engine's clock arithmetic needs it synchronously, before the
   * encoder module has loaded; the encoder's own declaration is
   * authoritative at encode time and the two are pinned equal by
   * the carrier tests.
   */
  framesPerShowing: 1 | 3;
}

export const DEFAULT_CARRIER_ID: CarrierId = 'qr';

/** Every carrier the v1 build intends to ship (`06` §4.1). */
export const CARRIER_INFOS: readonly CarrierInfo[] = [
  {
    id: 'qr',
    label: 'QR — most compatible',
    displayName: 'QR Code',
    effect: 'most compatible',
    experimental: false,
    isDefault: true,
    framesPerShowing: 1,
  },
  {
    id: 'aztec',
    label: 'Aztec — no margins, central finder',
    displayName: 'Aztec Code',
    effect: 'no margins, central finder',
    experimental: false,
    isDefault: false,
    framesPerShowing: 1,
  },
  {
    id: 'grid',
    label: 'Grid — fastest, experimental',
    displayName: 'Grid',
    effect: 'fastest, experimental',
    experimental: true,
    isDefault: false,
    framesPerShowing: 1,
  },
  {
    id: 'grid-color',
    label: 'Grid Color — up to 3× in good light',
    displayName: 'Grid Color',
    effect: 'up to 3× in good light',
    experimental: true,
    isDefault: false,
    framesPerShowing: 3,
  },
];

/**
 * The `framesPerShowing` capability of a carrier ID, from the
 * registry metadata: 3 for grid-color, 1 for every other (or
 * unknown) carrier. The sender engine groups schedule entries by
 * this number (`02` §4.1).
 */
export function framesPerShowingOf(id: string): 1 | 3 {
  return CARRIER_INFOS.find((info) => info.id === id)?.framesPerShowing ?? 1;
}

/**
 * The shipped carrier list under the name `05-implementation-plan.md`
 * §2.1 gives the registry. This is the static metadata list; whether
 * a carrier's module can actually load in this build is the async
 * question `listAvailableCarriers()` answers.
 */
export const CARRIERS: readonly CarrierInfo[] = CARRIER_INFOS;

/**
 * Feature flag for the experimental Grid carrier. Even with the flag
 * on, Grid is registered only if its module actually loads (it is a
 * separate WASM-backed module that may be absent from a build);
 * flipping this flag — or the module failing to load — removes Grid
 * from the registry and nothing else changes (`06` §3.5.4).
 */
export const GRID_CARRIER_FEATURE_ENABLED = true;

function asCarrierEncoder(candidate: unknown, id: CarrierId): CarrierEncoder | null {
  if (
    candidate !== null &&
    typeof candidate === 'object' &&
    typeof (candidate as CarrierEncoder).encode === 'function' &&
    (candidate as CarrierEncoder).id === id
  ) {
    return candidate as CarrierEncoder;
  }
  return null;
}

async function loadGridCarrierEncoder(): Promise<CarrierEncoder | null> {
  if (!GRID_CARRIER_FEATURE_ENABLED) return null;
  try {
    // Literal specifier on purpose: `gridCarrier.ts` ships in v1, so
    // the bundler must include it (and its codec) in the build. The
    // try/catch still degrades any runtime load failure to "carrier
    // not registered", never a startup failure.
    const mod = (await import('./gridCarrier')) as unknown as Record<
      string,
      unknown
    >;
    const direct =
      asCarrierEncoder(mod.gridCarrierEncoder, 'grid') ??
      asCarrierEncoder(mod.default, 'grid');
    if (direct) return direct;
    if (typeof mod.createGridCarrierEncoder === 'function') {
      return asCarrierEncoder(
        await (mod.createGridCarrierEncoder as () => Promise<unknown>)(),
        'grid',
      );
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * The Grid Color encoder (`06` §3.6) rides on the same grid codec as
 * mono Grid, so it is gated by the same feature flag and the same
 * load-or-drop-out rule: if its module fails to load, Grid Color is
 * simply not registered.
 */
async function loadGridColorCarrierEncoder(): Promise<CarrierEncoder | null> {
  if (!GRID_CARRIER_FEATURE_ENABLED) return null;
  try {
    const mod = (await import('./gridColorCarrier')) as unknown as Record<
      string,
      unknown
    >;
    return (
      asCarrierEncoder(mod.gridColorCarrierEncoder, 'grid-color') ??
      asCarrierEncoder(mod.default, 'grid-color')
    );
  } catch {
    return null;
  }
}

/**
 * Instantiate the encoder for a carrier, or `null` when the carrier
 * is not available in this build (only possible for Grid). Standard
 * carriers are dynamic imports so their code — notably the Aztec
 * writer glue — stays out of the initial chunk (`05` §3).
 */
export async function createCarrierEncoder(
  id: CarrierId,
): Promise<CarrierEncoder | null> {
  switch (id) {
    case 'qr': {
      const mod = await import('./qrCarrier');
      return mod.qrCarrierEncoder;
    }
    case 'aztec': {
      const mod = await import('./aztecCarrier');
      return mod.aztecCarrierEncoder;
    }
    case 'grid':
      return loadGridCarrierEncoder();
    case 'grid-color':
      return loadGridColorCarrierEncoder();
  }
}

let availableCarriersPromise: Promise<CarrierInfo[]> | null = null;

/**
 * The carriers the UI may offer: the shipped set minus any whose
 * module fails to load (in practice only Grid / Grid Color can drop
 * out).
 */
export function listAvailableCarriers(): Promise<CarrierInfo[]> {
  availableCarriersPromise ??= (async () => {
    const infos: CarrierInfo[] = [];
    for (const info of CARRIER_INFOS) {
      if (info.id === 'grid') {
        if ((await loadGridCarrierEncoder()) !== null) infos.push(info);
      } else if (info.id === 'grid-color') {
        if ((await loadGridColorCarrierEncoder()) !== null) infos.push(info);
      } else {
        infos.push(info);
      }
    }
    return infos;
  })();
  return availableCarriersPromise;
}
