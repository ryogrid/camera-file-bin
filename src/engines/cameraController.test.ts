/**
 * ROI tracker tests (05 §5.2, speed-up A; discipline in 03 §6.3):
 * the reset counter advances only on **attempted** captures — the
 * tracker exposes no other way to advance it, so captures the
 * prefilter skipped (which never reach `noteAttemptedMiss`) cannot
 * reset the ROI.
 */

import { describe, expect, it } from 'vitest'
import type { CarrierDecoder, CapturedFrame } from '../decoder/decoder'
import { CameraController, RoiTracker } from './cameraController'
import {
  FramePrefilter,
  MAX_ATTEMPTS_PER_SHOWING,
  type LuminanceSource,
} from './prefilter'

describe('RoiTracker (03 §6.3)', () => {
  it('starts unset; a successful decode localizes the ROI with a 10% margin', () => {
    const roi = new RoiTracker()
    expect(roi.current(1000, 800)).toBeNull()
    roi.noteSuccess({ x: 100, y: 50, width: 200, height: 100 })
    expect(roi.active).toBe(true)
    // 10% of 200 = 20 horizontally, 10% of 100 = 10 vertically.
    expect(roi.current(1000, 800)).toEqual({
      x: 80,
      y: 40,
      width: 240,
      height: 120,
    })
  })

  it('clamps the expanded ROI to the frame', () => {
    const roi = new RoiTracker()
    roi.noteSuccess({ x: 0, y: 0, width: 100, height: 100 })
    expect(roi.current(1000, 800)).toEqual({
      x: 0,
      y: 0,
      width: 110,
      height: 110,
    })
    roi.noteSuccess({ x: 950, y: 750, width: 100, height: 100 })
    expect(roi.current(1000, 800)).toEqual({
      x: 940,
      y: 740,
      width: 60,
      height: 60,
    })
  })

  it('resets after 3 consecutive attempted captures with no successful decode', () => {
    const roi = new RoiTracker()
    roi.noteSuccess({ x: 100, y: 50, width: 200, height: 100 })
    expect(roi.noteAttemptedMiss()).toBe(false)
    expect(roi.active).toBe(true)
    expect(roi.noteAttemptedMiss()).toBe(false)
    expect(roi.active).toBe(true)
    expect(roi.noteAttemptedMiss()).toBe(true)
    expect(roi.active).toBe(false)
    expect(roi.current(1000, 800)).toBeNull()
    // With no ROI set, further misses are no-ops.
    expect(roi.noteAttemptedMiss()).toBe(false)
  })

  it('a success clears the miss streak; bounds-less successes keep the ROI', () => {
    const roi = new RoiTracker()
    roi.noteSuccess({ x: 100, y: 50, width: 200, height: 100 })
    roi.noteAttemptedMiss()
    roi.noteAttemptedMiss()
    // A decoder that reports no location: streak clears, ROI stands.
    roi.noteSuccess(null)
    expect(roi.active).toBe(true)
    expect(roi.current(1000, 800)).toEqual({
      x: 80,
      y: 40,
      width: 240,
      height: 120,
    })
    roi.noteAttemptedMiss()
    roi.noteAttemptedMiss()
    expect(roi.active).toBe(true) // only 2 consecutive misses since the success
    expect(roi.noteAttemptedMiss()).toBe(true)
  })

  it('gross motion resets the ROI immediately', () => {
    const roi = new RoiTracker()
    roi.noteSuccess({ x: 100, y: 50, width: 200, height: 100 })
    roi.noteGrossMotion()
    expect(roi.active).toBe(false)
    expect(roi.current(1000, 800)).toBeNull()
  })

  it('new bounds replace the ROI', () => {
    const roi = new RoiTracker()
    roi.noteSuccess({ x: 100, y: 50, width: 200, height: 100 })
    roi.noteSuccess({ x: 300, y: 200, width: 50, height: 50 })
    expect(roi.current(1000, 800)).toEqual({
      x: 295,
      y: 195,
      width: 60,
      height: 60,
    })
  })
})

/**
 * The §6.3 full-frame retry spends a §6.2 attempt, so it must not
 * run once the showing's budget (MAX_ATTEMPTS_PER_SHOWING) is spent:
 * capture 1 (attempt + retry = 2 units) followed by an admitted
 * capture 2 (3rd unit) whose crop misses must NOT trigger a 4th
 * charged decode on the full frame. `runAttempt` is exercised
 * directly with fakes — the vitest environment is node (no DOM), so
 * the crop canvas is a stub and the pipeline a recording decoder
 * that always misses.
 */
describe('CameraController full-frame retry budget (03 §§6.2–6.3)', () => {
  interface Internals {
    prefilter: FramePrefilter
    roi: RoiTracker
    cropCanvas: unknown
    runAttempt(
      pipeline: CarrierDecoder,
      full: CapturedFrame,
      sourceCanvas: HTMLCanvasElement,
    ): Promise<void>
  }

  /** Uniform-luminance frame, as in prefilter.test.ts. */
  function uniform(v: number): LuminanceSource {
    const width = 48
    const height = 27
    const data = new Uint8ClampedArray(width * height * 4)
    for (let i = 0; i < width * height; i++) {
      data[i * 4] = v
      data[i * 4 + 1] = v
      data[i * 4 + 2] = v
      data[i * 4 + 3] = 255
    }
    return { data, width, height }
  }

  function makeHarness() {
    const decodedWidths: number[] = []
    const pipeline = {
      id: 'fake',
      wantsRoi: true,
      init: async () => {},
      decode: async (frame: CapturedFrame) => {
        decodedWidths.push(frame.width)
        return null // always a miss
      },
      dispose: () => {},
    } as unknown as CarrierDecoder
    const controller = new CameraController({ onFrameBytes: () => {} })
    const internals = controller as unknown as Internals
    // A localized ROI: bounds 200×100 at (100, 50) → crop 240×120.
    internals.roi.noteSuccess({ x: 100, y: 50, width: 200, height: 100 })
    internals.cropCanvas = {
      width: 0,
      height: 0,
      getContext: () => ({
        drawImage: () => {},
        getImageData: (
          _x: number,
          _y: number,
          w: number,
          h: number,
        ): ImageData =>
          ({
            data: new Uint8ClampedArray(w * h * 4),
            width: w,
            height: h,
          }) as ImageData,
      }),
    }
    const full: CapturedFrame = {
      data: {
        data: new Uint8ClampedArray(4),
        width: 1000,
        height: 800,
      } as ImageData,
      width: 1000,
      height: 800,
      timestamp: 0,
    }
    const sourceCanvas = {} as HTMLCanvasElement
    return { internals, pipeline, decodedWidths, full, sourceCanvas }
  }

  it('retries on the full frame after a cropped miss while budget remains', async () => {
    const { internals, pipeline, decodedWidths, full, sourceCanvas } =
      makeHarness()
    const p = internals.prefilter
    expect(p.assess(uniform(100)).attempt).toBe(true)
    p.noteAttempt() // the capture spends unit 1
    await internals.runAttempt(pipeline, full, sourceCanvas)
    // Crop (240 wide) missed; the retry spent unit 2 on the full frame.
    expect(decodedWidths).toEqual([240, 1000])
    expect(p.attemptsInShowing).toBe(2)
  })

  it('does not run the full-frame retry once the showing budget is spent', async () => {
    const { internals, pipeline, decodedWidths, full, sourceCanvas } =
      makeHarness()
    const p = internals.prefilter
    // Capture 1: attempt + its full-frame retry = 2 units spent.
    expect(p.assess(uniform(100)).attempt).toBe(true)
    p.noteAttempt()
    p.noteRetry()
    expect(p.attemptsInShowing).toBe(2)
    // Capture 2: a materially different photograph of the same
    // showing, admitted with one unit left; noteAttempt spends it.
    expect(p.assess(uniform(106)).attempt).toBe(true)
    p.noteAttempt()
    expect(p.attemptsInShowing).toBe(MAX_ATTEMPTS_PER_SHOWING)
    await internals.runAttempt(pipeline, full, sourceCanvas)
    // The crop was decoded (and missed), but the full-frame retry
    // must not run: it would be a 4th charged attempt, over the
    // §6.2 cap of 3.
    expect(decodedWidths).toEqual([240])
    expect(p.attemptsInShowing).toBe(MAX_ATTEMPTS_PER_SHOWING)
  })
})
