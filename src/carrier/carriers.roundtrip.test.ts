/**
 * Carrier round-trip acceptance tests (`06-carrier-evaluation.md`
 * §5.3, gate 1): for each standard carrier, encode the largest frame
 * of each profile (517 / 817 / 1217 bytes), render the symbol,
 * decode it back through the real zxing-wasm decoder, and assert
 * byte equality. The Aztec runs pass `eccPercent` 23 exactly, via
 * `AZTEC_ECC_PERCENT` in `aztecCarrier.ts`.
 *
 * Environment notes: vitest runs these in Node, where the zxing-wasm
 * web glue cannot fetch its `.wasm` from a file path — so the
 * decoders/encoders under test are constructed with their
 * `wasmBinary` test seam, reading the exact `.wasm` files the app
 * ships. The browser path (locateFile → `?url` asset) is unaffected.
 * Frame bytes come from a seeded PRNG so the suite is deterministic.
 */

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { AztecCarrierEncoder } from './aztecCarrier';
import { qrCarrierEncoder } from './qrCarrier';
import type { CarrierRenderable } from './carrier';
import { DecodePipeline, type CapturedFrame } from '../decoder/decoder';
import { ZxingDecoder } from '../decoder/zxingDecoder';

const require = createRequire(import.meta.url);
/** The module-override seam wants an `ArrayBuffer` (not a Buffer). */
function wasmArrayBuffer(path: string): ArrayBuffer {
  const bytes = readFileSync(path);
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
}
const readerWasm = wasmArrayBuffer(
  require.resolve('zxing-wasm/reader/zxing_reader.wasm'),
);
const writerWasm = wasmArrayBuffer(
  require.resolve('zxing-wasm/writer/zxing_writer.wasm'),
);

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

/** Render a renderable to an RGBA frame at an integer module scale. */
function renderToFrame(
  renderable: CarrierRenderable,
  scale = 6,
  borderModules = 2,
): CapturedFrame {
  const total = renderable.modules + borderModules * 2;
  const width = total * scale;
  const data = new Uint8ClampedArray(width * width * 4).fill(255);
  const { matrix, quietZoneModules } = renderable;
  for (let y = 0; y < matrix.size; y++) {
    for (let x = 0; x < matrix.size; x++) {
      if (!matrix.modules[y * matrix.size + x]) continue;
      const px0 = (x + quietZoneModules + borderModules) * scale;
      const py0 = (y + quietZoneModules + borderModules) * scale;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const i = ((py0 + dy) * width + (px0 + dx)) * 4;
          data[i] = data[i + 1] = data[i + 2] = 0;
          data[i + 3] = 255;
        }
      }
    }
  }
  const imageData = { data, width, height: width, colorSpace: 'srgb' };
  return {
    data: imageData as unknown as ImageData,
    width,
    height: width,
    timestamp: 0,
  };
}

function makeZxingDecoder(): ZxingDecoder {
  return new ZxingDecoder({ moduleOverrides: { wasmBinary: readerWasm } });
}

describe('QR carrier → zxing decode round-trip', () => {
  it(
    'round-trips a 1217-byte frame (Fast profile, EC-L)',
    async () => {
      const bytes = seededBytes(1217, 0xcf01);
      const renderable = await qrCarrierEncoder.encode(bytes, {
        robustness: 'low',
      });
      // 1217 B at EC-L is QR version 25 = 117 modules (`06` §3.1),
      // plus the 4-module quiet zone on each side.
      expect(renderable.matrix.size).toBe(117);
      expect(renderable.modules).toBe(117 + 8);
      const decoded = await makeZxingDecoder().decode(
        renderToFrame(renderable),
      );
      expect(decoded).not.toBeNull();
      expect(decoded).toEqual(bytes);
    },
    WASM_TEST_TIMEOUT,
  );
});

describe('Aztec carrier → zxing decode round-trip (eccPercent 23)', () => {
  const aztec = new AztecCarrierEncoder({
    moduleOverrides: { wasmBinary: writerWasm },
  });
  for (const [size, seed] of [
    [517, 0xcf02],
    [817, 0xcf03],
    [1217, 0xcf04],
  ] as const) {
    it(
      `round-trips a ${size}-byte frame`,
      async () => {
        const bytes = seededBytes(size, seed);
        const renderable = await aztec.encode(bytes, {
          robustness: 'medium',
        });
        expect(renderable.quietZoneModules).toBe(0);
        expect(renderable.matrix.size).toBeGreaterThan(0);
        const decoded = await makeZxingDecoder().decode(
          renderToFrame(renderable),
        );
        expect(decoded).not.toBeNull();
        expect(decoded).toEqual(bytes);
      },
      WASM_TEST_TIMEOUT,
    );
  }
});

describe('DecodePipeline CRC fall-through (`03` §4.2)', () => {
  it('falls through to the next decoder with the same frame when a candidate fails validation', async () => {
    const bytes = seededBytes(1217, 0xcf05);
    const renderable = await qrCarrierEncoder.encode(bytes, {
      robustness: 'low',
    });
    const frame = renderToFrame(renderable);

    // A "fast path" that always returns mangled bytes (the lossy
    // string conversion of `03` §4.2), in front of the real decoder.
    const manglingDecoder = {
      id: 'mangling-fast-path',
      init: () => Promise.resolve(),
      decode: () => Promise.resolve(new Uint8Array([1, 2, 3])),
      dispose: () => undefined,
    };
    const pipeline = new DecodePipeline(
      [manglingDecoder, makeZxingDecoder()],
      (candidate) =>
        candidate.length === bytes.length &&
        candidate.every((b, i) => b === bytes[i]),
    );
    const decoded = await pipeline.decode(frame);
    expect(decoded).toEqual(bytes);
    const stats = pipeline.getStats();
    expect(stats.crcFailures).toBe(1);
    expect(stats.perDecoder['mangling-fast-path'].attempts).toBe(1);
    expect(stats.perDecoder['zxing'].hits).toBe(1);
    expect(pipeline.lastDecoderId).toBe('zxing');
  }, WASM_TEST_TIMEOUT);
});
