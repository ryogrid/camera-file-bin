/**
 * Grid Color carrier tests (`06-carrier-evaluation.md` §3.6,
 * `02-sender-design.md` §5.1): `encodeTile` composites three grid
 * symbols into one RGB tile; splitting the painted tile into its
 * R, G, B planes and running each through the real Rust→WASM grid
 * decoder must return the three frames byte-exact. Also pinned:
 * the N = 104 size is rejected in colour, a shorter frame in a
 * mixed tile is encoded at the tile's size, and the single-frame
 * `encode()` (the META path) is a plain monochrome grid symbol.
 *
 * The tile is painted through the renderable's own `draw()` into a
 * recording canvas context, then rasterised — so the composite
 * geometry itself is under test, not just the codec. The WASM
 * decoder is loaded through the same `wasmBinary` seam as the
 * other round-trip tests.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  CarrierCapacityError,
  createCarrierEncoder,
  framesPerShowingOf,
  listAvailableCarriers,
  type CarrierRenderable,
} from './carrier';
import { gridColorCarrierEncoder } from './gridColorCarrier';
import { decodeGridCells } from './gridCodec';
import { GridDecoder, extractPlane } from '../decoder/gridDecoder';
import type { CapturedFrame } from '../decoder/decoder';

const wasmBytes = readFileSync(
  new URL('../decoder/grid/grid_decoder.wasm', import.meta.url),
);
const wasmBinary = wasmBytes.buffer.slice(
  wasmBytes.byteOffset,
  wasmBytes.byteOffset + wasmBytes.byteLength,
) as ArrayBuffer;

const WASM_TEST_TIMEOUT = 60_000;

/** Deterministic byte source (mulberry32). */
function seededBytes(length: number, seed: number): Uint8Array {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) bytes[i] = Math.floor(next() * 256);
  return bytes;
}

interface FillRecord {
  x: number;
  y: number;
  w: number;
  h: number;
  style: string;
}

/** A minimal CanvasRenderingContext2D stand-in that records fills. */
function recordingCtx(): {
  ctx: CanvasRenderingContext2D;
  fills: FillRecord[];
} {
  const fills: FillRecord[] = [];
  const ctx = {
    fillStyle: '#000000',
    fillRect(x: number, y: number, w: number, h: number) {
      fills.push({ x, y, w, h, style: String(this.fillStyle) });
    },
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, fills };
}

function parseStyle(style: string): [number, number, number] {
  if (style === '#ffffff') return [255, 255, 255];
  if (style === '#000000') return [0, 0, 0];
  const match = /^rgb\((\d+),(\d+),(\d+)\)$/.exec(style);
  if (!match) throw new Error(`unexpected fill style ${style}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/**
 * Paint a renderable at an integer module scale and rasterise the
 * recorded fills (in draw order) into an RGBA captured frame.
 */
function paintToFrame(renderable: CarrierRenderable, scale = 6): CapturedFrame {
  const size = renderable.modules * scale;
  const { ctx, fills } = recordingCtx();
  renderable.draw(ctx, size);
  const data = new Uint8ClampedArray(size * size * 4);
  for (const fill of fills) {
    const [r, g, b] = parseStyle(fill.style);
    for (let y = fill.y; y < fill.y + fill.h; y++) {
      for (let x = fill.x; x < fill.x + fill.w; x++) {
        const i = (y * size + x) * 4;
        data[i] = r;
        data[i + 1] = g;
        data[i + 2] = b;
        data[i + 3] = 255;
      }
    }
  }
  return {
    data: { data, width: size, height: size } as unknown as ImageData,
    width: size,
    height: size,
    timestamp: 0,
  };
}

/** Decode all three planes of a painted colour tile, in R, G, B order. */
async function decodeTile(
  renderable: CarrierRenderable,
): Promise<(Uint8Array | null)[]> {
  const frame = paintToFrame(renderable);
  const decoder = new GridDecoder({ wasmBinary });
  try {
    const out: (Uint8Array | null)[] = [];
    for (const channel of [0, 1, 2] as const) {
      out.push(
        await decoder.decodePlane(
          extractPlane(frame, channel),
          frame.width,
          frame.height,
          channel,
        ),
      );
    }
    return out;
  } finally {
    decoder.dispose();
  }
}

describe('Grid Color carrier (06 §3.6)', () => {
  it('declares framesPerShowing = 3 in the encoder and the registry', async () => {
    expect(gridColorCarrierEncoder.framesPerShowing).toBe(3);
    expect(framesPerShowingOf('grid-color')).toBe(3);
    expect(framesPerShowingOf('grid')).toBe(1);
    const encoder = await createCarrierEncoder('grid-color');
    expect(encoder).not.toBeNull();
    expect(encoder!.framesPerShowing).toBe(3);
    expect(typeof encoder!.encodeTile).toBe('function');
    const infos = await listAvailableCarriers();
    expect(infos.map((info) => info.id)).toContain('grid-color');
    const info = infos.find((i) => i.id === 'grid-color');
    expect(info?.label).toBe('Grid Color — up to 3× in good light');
    expect(info?.framesPerShowing).toBe(encoder!.framesPerShowing);
  });

  it(
    'round-trips three 517-byte frames (N = 72) plane by plane',
    async () => {
      const frames = [
        seededBytes(517, 0xc001),
        seededBytes(517, 0xc002),
        seededBytes(517, 0xc003),
      ];
      const renderable = await gridColorCarrierEncoder.encodeTile!(frames, {
        robustness: 'high',
      });
      expect(renderable.carrierId).toBe('grid-color');
      expect(renderable.modules).toBe(72 + 2); // N + 1-cell border per side
      const decoded = await decodeTile(renderable);
      expect(decoded).toEqual(frames);
    },
    WASM_TEST_TIMEOUT,
  );

  it(
    'round-trips three 817-byte frames (N = 88)',
    async () => {
      const frames = [
        seededBytes(817, 0xc004),
        seededBytes(817, 0xc005),
        seededBytes(817, 0xc006),
      ];
      const renderable = await gridColorCarrierEncoder.encodeTile!(frames, {
        robustness: 'medium',
      });
      expect(renderable.modules).toBe(88 + 2);
      const decoded = await decodeTile(renderable);
      expect(decoded).toEqual(frames);
    },
    WASM_TEST_TIMEOUT,
  );

  it(
    'encodes a shorter frame at the tile size in a mixed tile',
    async () => {
      // The file's last DATA frame is shorter than its tile-mates
      // (01 §5.3); the tile's grid size follows the longest frame
      // and the short frame still round-trips byte-exact.
      const frames = [
        seededBytes(817, 0xc007),
        seededBytes(817, 0xc008),
        seededBytes(120, 0xc009),
      ];
      const renderable = await gridColorCarrierEncoder.encodeTile!(frames, {
        robustness: 'medium',
      });
      expect(renderable.modules).toBe(88 + 2);
      const decoded = await decodeTile(renderable);
      expect(decoded).toEqual(frames);
    },
    WASM_TEST_TIMEOUT,
  );

  it('rejects a 1217-byte frame with CarrierCapacityError (no N = 104 in colour)', async () => {
    const frames = [
      seededBytes(517, 0xc00a),
      seededBytes(1217, 0xc00b),
      seededBytes(517, 0xc00c),
    ];
    await expect(
      gridColorCarrierEncoder.encodeTile!(frames, { robustness: 'low' }),
    ).rejects.toBeInstanceOf(CarrierCapacityError);
  });

  it('rejects a tile that does not hold exactly three frames', async () => {
    await expect(
      gridColorCarrierEncoder.encodeTile!(
        [seededBytes(517, 0xc00d), seededBytes(517, 0xc00e)],
        { robustness: 'high' },
      ),
    ).rejects.toThrow(/exactly 3/);
  });

  it('encode() renders a META-length frame as a monochrome grid symbol', async () => {
    const metaLength = seededBytes(200, 0xc00f);
    const renderable = await gridColorCarrierEncoder.encode(metaLength, {
      robustness: 'high',
    });
    expect(renderable.carrierId).toBe('grid-color');
    expect(renderable.modules).toBe(72 + 2);
    // The single-symbol path is the plain grid codec: the reference
    // decoder reads the frame back out of the renderable's matrix.
    const decoded = decodeGridCells(
      renderable.matrix.modules,
      renderable.matrix.size,
    );
    expect(decoded).toEqual(metaLength);
  });
});
