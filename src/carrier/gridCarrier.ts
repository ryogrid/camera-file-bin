// Grid carrier — sender side (`enhanche-design/06-carrier-evaluation.md`
// §3.5, §5.1). Encoding is pure TypeScript (build the cell matrix per
// §3.5.1, draw it to the stage canvas); the matching decoder is the
// Rust→WASM module behind `decoder/gridDecoder.ts`.
//
// The interfaces come from `carrier/carrier.ts` (02 §5.1): the
// renderable is the shared shape — the N×N cell matrix plus a
// quiet zone of 1 cell, the white tile border the stage paints
// around the symbol (§3.5.1, §5.2: the grid itself needs no quiet
// zone, the tile adds a 1-cell border), so `modules = N + 2` and
// painting is the shared `paintModuleMatrix` via `createRenderable`,
// exactly as for QR and Aztec.
//
// The sync byte (§3.5.1) is a carrier-local counter owned here: it
// increments once per encode() call — i.e. once per distinct frame
// showing the sender renders, including repeats of the same protocol
// frame in a later cycle — and wraps at 256. A renderable that is
// held across a pause or an extra slot is not re-encoded, so it
// keeps its sync value, as §3.5.1 requires.

import {
  CarrierCapacityError,
  createRenderable,
  type CarrierEncodeOptions,
  type CarrierEncoder,
  type CarrierRenderable,
} from './carrier';
import { encodeGridFrame, gridCapacityBytes, GRID_SIZES } from './gridCodec';

/** The grid tile's white border, in cells per side. */
export const GRID_QUIET_ZONE_MODULES = 1;

let nextSync = 0;

export const gridCarrierEncoder: CarrierEncoder = {
  id: 'grid',
  displayName: 'Grid — fastest, experimental',
  framesPerShowing: 1,

  async encode(
    bytes: Uint8Array,
    // Grid has no per-frame robustness knob (§4.2): the profile's
    // robustness is realised by the grid size, chosen as the smallest
    // grid that holds the frame — which is exactly the per-profile
    // sizing of §4.2 for the profiles' fixed frame sizes.
    _opts: CarrierEncodeOptions,
  ): Promise<CarrierRenderable> {
    const maxCapacity = gridCapacityBytes(GRID_SIZES[GRID_SIZES.length - 1]);
    if (bytes.length > maxCapacity) {
      throw new CarrierCapacityError(
        `grid carrier capacity exceeded: ${bytes.length} bytes > ${maxCapacity} bytes`,
      );
    }
    const sync = nextSync;
    nextSync = (nextSync + 1) & 0xff;
    const encoded = encodeGridFrame(bytes, sync);
    return createRenderable(
      'grid',
      { size: encoded.n, modules: encoded.cells },
      GRID_QUIET_ZONE_MODULES,
    );
  },
};
