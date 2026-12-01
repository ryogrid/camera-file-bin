/**
 * Grid Color receiver tests (06 §3.6, 03 §4.3 step 3): the Grid
 * stage's chromatic mode. Three grid symbols carrying three
 * protocol frames are composited into one RGB capture — channel
 * value = the symbol's plane pixel (black cell 0, white cell 255),
 * the construction the colour lab validated — and the stage must
 * return all three frames from that one capture, while a
 * monochrome capture stays a single luma attempt.
 *
 * Runs the real Rust WASM decoder, loaded through the same
 * `wasmBinary` test seam pattern as the zxing round-trip tests
 * (Node cannot fetch the Vite `?url` asset).
 */

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { encodeGridFrame } from '../carrier/gridCodec'
import {
  decodeFrame,
  encodeData,
  isFrameError,
} from '../protocol/format'
import { DecodePipeline, type CapturedFrame } from './decoder'
import {
  CHROMA_PLANE_THRESHOLD,
  GridDecoder,
  extractPlane,
  isChromatic,
  meanInterPlaneDifference,
} from './gridDecoder'

const wasmBytes = readFileSync(
  new URL('./grid/grid_decoder.wasm', import.meta.url),
)
const wasmBinary = wasmBytes.buffer.slice(
  wasmBytes.byteOffset,
  wasmBytes.byteOffset + wasmBytes.byteLength,
) as ArrayBuffer

const WASM_TEST_TIMEOUT = 60_000
const SESSION = 0x00c01007

/** Rasterise a cell matrix like the sender's tile: 1-cell white border. */
function rasterise(cells: Uint8Array, n: number, pxPerCell: number) {
  const size = (n + 2) * pxPerCell
  const px = new Uint8Array(size * size).fill(255)
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (!cells[y * n + x]) continue
      const gx = (x + 1) * pxPerCell
      const gy = (y + 1) * pxPerCell
      for (let dy = 0; dy < pxPerCell; dy++) {
        for (let dx = 0; dx < pxPerCell; dx++) {
          px[(gy + dy) * size + (gx + dx)] = 0
        }
      }
    }
  }
  return { px, size }
}

function frameOf(rgba: Uint8ClampedArray, size: number): CapturedFrame {
  return {
    data: { data: rgba, width: size, height: size } as ImageData,
    width: size,
    height: size,
    timestamp: 0,
  }
}

/** Composite three same-size symbols into one RGB capture. */
function composite(symbols: { cells: Uint8Array; n: number }[]): {
  frame: CapturedFrame
  size: number
} {
  const planes = symbols.map((s) => rasterise(s.cells, s.n, 8))
  const size = planes[0].size
  const rgba = new Uint8ClampedArray(size * size * 4)
  for (let i = 0; i < size * size; i++) {
    rgba[i * 4] = planes[0].px[i]
    rgba[i * 4 + 1] = planes[1].px[i]
    rgba[i * 4 + 2] = planes[2].px[i]
    rgba[i * 4 + 3] = 255
  }
  return { frame: frameOf(rgba, size), size }
}

function gridSymbol(frameBytes: Uint8Array, sync: number) {
  const encoded = encodeGridFrame(frameBytes, sync, 72)
  return { cells: encoded.cells, n: encoded.n }
}

function protocolFrame(index: number): Uint8Array {
  const payload = new Uint8Array(100)
  for (let i = 0; i < payload.length; i++) {
    payload[i] = (index * 67 + i * 3 + 11) & 0xff
  }
  return encodeData(SESSION, 0, index, payload)
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

describe('Grid stage chromatic mode (03 §4.3 step 3, 06 §3.6)', () => {
  it(
    'returns all three plane frames from one chromatic capture',
    async () => {
      const frames = [protocolFrame(0), protocolFrame(1), protocolFrame(2)]
      const { frame } = composite([
        gridSymbol(frames[0], 21),
        gridSymbol(frames[1], 22),
        gridSymbol(frames[2], 23),
      ])
      expect(isChromatic(frame)).toBe(true)
      expect(meanInterPlaneDifference(frame)).toBeGreaterThan(
        CHROMA_PLANE_THRESHOLD,
      )
      const decoder = new GridDecoder({ wasmBinary })
      const results = await decoder.decodeMulti(frame)
      for (const expected of frames) {
        expect(results.some((r) => sameBytes(r, expected))).toBe(true)
      }
      decoder.dispose()
    },
    WASM_TEST_TIMEOUT,
  )

  it(
    'decodePlane decodes a single extracted channel',
    async () => {
      const frames = [protocolFrame(0), protocolFrame(1), protocolFrame(2)]
      const { frame, size } = composite([
        gridSymbol(frames[0], 31),
        gridSymbol(frames[1], 32),
        gridSymbol(frames[2], 33),
      ])
      const decoder = new GridDecoder({ wasmBinary })
      const green = await decoder.decodePlane(
        extractPlane(frame, 1),
        size,
        size,
        1,
      )
      expect(green).not.toBeNull()
      expect(sameBytes(green!, frames[1])).toBe(true)
      decoder.dispose()
    },
    WASM_TEST_TIMEOUT,
  )

  it(
    'a monochrome capture is decided by the luminance attempt alone',
    async () => {
      const frameBytes = protocolFrame(0)
      const symbol = gridSymbol(frameBytes, 41)
      const { px, size } = rasterise(symbol.cells, symbol.n, 8)
      const rgba = new Uint8ClampedArray(size * size * 4)
      for (let i = 0; i < size * size; i++) {
        rgba[i * 4] = px[i]
        rgba[i * 4 + 1] = px[i]
        rgba[i * 4 + 2] = px[i]
        rgba[i * 4 + 3] = 255
      }
      const frame = frameOf(rgba, size)
      expect(isChromatic(frame)).toBe(false)
      expect(meanInterPlaneDifference(frame)).toBe(0)
      const decoder = new GridDecoder({ wasmBinary })
      const results = await decoder.decodeMulti(frame)
      expect(results.length).toBe(1)
      expect(sameBytes(results[0], frameBytes)).toBe(true)
      decoder.dispose()
    },
    WASM_TEST_TIMEOUT,
  )

  it(
    'the pipeline returns the three frames as ONE showing-attempt',
    async () => {
      const frames = [protocolFrame(0), protocolFrame(1), protocolFrame(2)]
      const { frame } = composite([
        gridSymbol(frames[0], 51),
        gridSymbol(frames[1], 52),
        gridSymbol(frames[2], 53),
      ])
      const grid = new GridDecoder({ wasmBinary })
      const pipeline = new DecodePipeline(
        [grid],
        (bytes) => !isFrameError(decodeFrame(bytes)),
      )
      await pipeline.init()
      const results = await pipeline.decodeAll(frame)
      // The three plane frames, plus possibly a luminance delivery
      // of one of them (the luma mix is dominated by the G plane) —
      // §4.3's stated maximum; the engine dedups the double delivery.
      expect(results.length).toBeGreaterThanOrEqual(3)
      expect(results.length).toBeLessThanOrEqual(4)
      for (const expected of frames) {
        expect(results.some((r) => sameBytes(r, expected))).toBe(true)
      }
      const stats = pipeline.getStats()
      expect(stats.framesAttempted).toBe(1) // one capture, one attempt
      expect(stats.validatedFrames).toBe(results.length)
      pipeline.dispose()
    },
    WASM_TEST_TIMEOUT,
  )
})
