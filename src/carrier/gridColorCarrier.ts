// Grid Color carrier — sender side (`enhanche-design/06-carrier-
// evaluation.md` §3.6, `02-sender-design.md` §§5.1–5.2).
//
// The §3.5 grid, multiplexed by colour channel: one displayed tile
// composites three grid symbols of the same size N into a single RGB
// image — output cell colour is
//   (R symbol bit ? 255 : 0, G symbol bit ? 255 : 0, B symbol bit ? 255 : 0)
// over the three symbols' aligned cell grids, where a symbol bit is
// the symbol's pixel brightness (white cell = 1), the inverse of the
// codec's cell values (1 = black). This is channel
// multiplexing, not per-module colour encoding: each plane is an
// independent monochrome grid symbol, decoded by the same Rust→WASM
// grid decoder after a plane split (receiver side: `03` §4.3 step 3,
// `decoder/gridDecoder.ts`). The three symbols carry three
// consecutive frames of the sender's non-META sequence in R, G, B
// order, grouped by the sender engine per `02` §4.1; META showings
// never reach `encodeTile` — they are encoded through the plain
// `encode()` below as monochrome grid tiles.
//
// Sizes: N = 72 (517 B frames) and N = 88 (817 B) only. The 1217 B
// frame's N = 104 grid is not offered in colour (§3.6: fragile in
// colour at that size), so `encodeTile` rejects any frame longer
// than the N = 88 grid's capacity with `CarrierCapacityError`; the
// UI excludes the Fast profile for this carrier (04 §4.3.1).
//
// Rendering: integer module scale is a hard requirement (§3.6 — a
// fractional scale produces moiré that collapses decoding), which
// the stage's integer-pitch sizing already guarantees; `modules`
// counts N + the 1-cell tile border, exactly as for mono Grid, so
// stage sizing and the ≥ 4 px/module warning (05 R6) work unchanged.
//
// Sync bytes (§3.5.1): this carrier owns a counter like the mono
// Grid carrier's; it increments once per symbol encoded — three per
// tile, one per `encode()` — so every plane of every tile carries a
// distinct sync value, and a renderable held across a pause keeps
// its values.

import {
  CarrierCapacityError,
  createRenderable,
  type CarrierEncodeOptions,
  type CarrierEncoder,
  type CarrierRenderable,
} from './carrier';
import { GRID_QUIET_ZONE_MODULES } from './gridCarrier';
import {
  encodeGridFrame,
  gridCapacityBytes,
  gridSizeForPayload,
  type GridSize,
} from './gridCodec';

/** Largest frame a colour tile carries: the N = 88 grid's capacity. */
const COLOR_MAX_FRAME_BYTES = gridCapacityBytes(88);

let nextSync = 0;

function takeSync(): number {
  const sync = nextSync;
  nextSync = (nextSync + 1) & 0xff;
  return sync;
}

/** The three channel planes of one tile, in R, G, B order. */
type Planes = readonly [Uint8Array, Uint8Array, Uint8Array];

/**
 * Paint a colour tile: a white tile of `sizePx` × `sizePx` device
 * pixels, centred, at an integer module pitch wherever the size
 * allows one — the same geometry as the shared `paintModuleMatrix`,
 * except each symbol cell is filled with its RGB composite colour
 * instead of black. Cells are bucketed by their 3-bit colour mask
 * so the paint is at most eight fill passes. The quiet zone is the
 * tile's white border, as for mono Grid.
 *
 * Polarity: a plane's channel value is the plane symbol's pixel
 * brightness — a black cell contributes 0, a white cell 255 — so
 * each extracted plane is an ordinary monochrome photograph of its
 * symbol (dark = black cell), exactly what the grid decoder reads.
 * (In §3.6's formula, the "symbol bit" is that brightness bit; the
 * codec's cell values are its inverse, 1 = black.)
 */
function paintColorTile(
  ctx: CanvasRenderingContext2D,
  planes: Planes,
  n: number,
  quietZoneModules: number,
  sizePx: number,
): void {
  const total = n + quietZoneModules * 2;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, sizePx, sizePx);
  const colourOf = (mask: number): string =>
    `rgb(${mask & 1 ? 255 : 0},${mask & 2 ? 255 : 0},${mask & 4 ? 255 : 0})`;
  // The mask is over channel *brightness* bits: a set bit means the
  // plane's cell is white (channel value 255).
  const maskAt = (i: number): number =>
    (planes[0][i] ? 0 : 1) | (planes[1][i] ? 0 : 2) | (planes[2][i] ? 0 : 4);
  const pitch = Math.floor(sizePx / total);
  if (pitch >= 1) {
    const drawn = pitch * total;
    const origin = Math.floor((sizePx - drawn) / 2);
    // Mask 7 is white — already the tile colour; skip it.
    for (let mask = 0; mask < 7; mask++) {
      ctx.fillStyle = colourOf(mask);
      for (let y = 0; y < n; y++) {
        for (let x = 0; x < n; x++) {
          if (maskAt(y * n + x) !== mask) continue;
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
    // Sub-pixel regime (the stage warns far above this, 05 R6):
    // snap cell edges to device pixels, mirroring paintModuleMatrix.
    const scale = sizePx / total;
    for (let mask = 0; mask < 7; mask++) {
      ctx.fillStyle = colourOf(mask);
      for (let y = 0; y < n; y++) {
        for (let x = 0; x < n; x++) {
          if (maskAt(y * n + x) !== mask) continue;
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

/**
 * Build the renderable for one colour tile. The `matrix` field
 * carries the R plane's cell matrix: the `CarrierRenderable` shape
 * is monochrome, so the matrix is kept for shape compatibility
 * (module count and sizing) only — the tile's actual appearance is
 * painted by this renderable's own `draw()`, which composites all
 * three planes.
 */
function createColorRenderable(planes: Planes, n: GridSize): CarrierRenderable {
  return {
    carrierId: 'grid-color',
    matrix: { size: n, modules: planes[0] },
    quietZoneModules: GRID_QUIET_ZONE_MODULES,
    modules: n + GRID_QUIET_ZONE_MODULES * 2,
    draw(ctx, sizePx) {
      paintColorTile(ctx, planes, n, GRID_QUIET_ZONE_MODULES, sizePx);
    },
  };
}

class GridColorCarrierEncoder implements CarrierEncoder {
  readonly id = 'grid-color';
  readonly displayName = 'Grid Color';
  readonly framesPerShowing = 3 as const;

  /**
   * Single-symbol encode — the META path (and any lone frame): a
   * plain monochrome grid symbol, exactly as the mono Grid carrier
   * renders it, under this carrier's id and sync counter. META
   * frames (≤ 571 B by `01` §4.1) always land on the N = 72 grid.
   */
  async encode(
    bytes: Uint8Array,
    // Grid has no per-frame robustness knob (06 §3.5): the grid
    // size, chosen as the smallest that holds the frame, is the
    // robustness.
    _opts: CarrierEncodeOptions,
  ): Promise<CarrierRenderable> {
    const maxCapacity = gridCapacityBytes(104);
    if (bytes.length > maxCapacity) {
      throw new CarrierCapacityError(
        `grid carrier capacity exceeded: ${bytes.length} bytes > ${maxCapacity} bytes`,
      );
    }
    const encoded = encodeGridFrame(bytes, takeSync());
    return createRenderable(
      this.id,
      { size: encoded.n, modules: encoded.cells },
      GRID_QUIET_ZONE_MODULES,
    );
  }

  /**
   * Encode one colour tile from exactly three non-META frames, in
   * R, G, B order (`02` §5.1). All three symbols share one grid
   * size: the size the longest frame implies. Frames of one tile
   * are same-profile frames, so their lengths normally agree — the
   * one exception is the file's last DATA frame, whose true payload
   * is shorter (01 §5.3); it is encoded at the tile's size like any
   * other frame (its header carries its true length), never at a
   * smaller size of its own.
   */
  async encodeTile(
    frames: Uint8Array[],
    _opts: CarrierEncodeOptions,
  ): Promise<CarrierRenderable> {
    if (frames.length !== this.framesPerShowing) {
      throw new Error(
        `grid-color encodeTile expects exactly ${this.framesPerShowing} frames, got ${frames.length}`,
      );
    }
    let n: GridSize | null = null;
    for (const frame of frames) {
      if (frame.length > COLOR_MAX_FRAME_BYTES) {
        throw new CarrierCapacityError(
          `Grid Color cannot hold a ${frame.length}-byte frame: the largest ` +
            `colour grid (88×88) holds ${COLOR_MAX_FRAME_BYTES} bytes — the ` +
            `Fast profile's 1217-byte frames are not offered in colour (06 §3.6)`,
        );
      }
      const size = gridSizeForPayload(frame.length);
      if (size !== null && (n === null || size > n)) n = size;
    }
    // Every frame passed the capacity check, so a size exists.
    const tileSize = n as GridSize;
    const planes = frames.map(
      (frame) => encodeGridFrame(frame, takeSync(), tileSize).cells,
    ) as unknown as Planes;
    return createColorRenderable(planes, tileSize);
  }
}

export const gridColorCarrierEncoder: CarrierEncoder =
  new GridColorCarrierEncoder();
export { GridColorCarrierEncoder };
export default gridColorCarrierEncoder;
