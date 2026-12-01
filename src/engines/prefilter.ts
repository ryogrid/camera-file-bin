/**
 * Frame-change prefilter for the receiver decode loop (03 §6.2).
 *
 * Most camera captures are near-identical to the previous one (the
 * sender holds each frame for 83–167 ms; the camera produces 30–60
 * fps). Decoding all of them wastes battery and CPU, so each capture
 * is first reduced to a signature over a downscaled luminance
 * thumbnail (48×27). If the mean absolute difference against the
 * previous signature is below ε, the capture is skipped: no decoder
 * runs.
 *
 * The prefilter never *accepts* anything; it only declines work. Its
 * failure mode is decoding a frame it could have skipped (wasted ms),
 * never missing a new frame — a changed sender frame changes the
 * thumbnail massively, because the code fills a large part of it.
 *
 * The input is structural (`{ data, width, height }`) rather than
 * `ImageData` so the class is unit-testable with synthetic frames.
 */

export interface LuminanceSource {
  /** RGBA pixel data, `width * height * 4` bytes. */
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

export const THUMB_WIDTH = 48;
export const THUMB_HEIGHT = 27;

/**
 * Mean-absolute-luminance-difference threshold (luminance on a
 * 0–255 scale). Static-scene sensor noise moves the mean by ≲ 1;
 * any sender frame change moves it by tens. ε = 3 is conservative:
 * it can only ever cost a wasted decode, never a missed frame.
 */
export const CHANGE_EPSILON = 3;

function signatureOf(frame: LuminanceSource): Float32Array {
  const { data, width, height } = frame;
  const sig = new Float32Array(THUMB_WIDTH * THUMB_HEIGHT);
  for (let ty = 0; ty < THUMB_HEIGHT; ty++) {
    // Box-sample: map the thumbnail cell back to a source rectangle.
    const y0 = Math.floor((ty * height) / THUMB_HEIGHT);
    const y1 = Math.max(y0 + 1, Math.floor(((ty + 1) * height) / THUMB_HEIGHT));
    for (let tx = 0; tx < THUMB_WIDTH; tx++) {
      const x0 = Math.floor((tx * width) / THUMB_WIDTH);
      const x1 = Math.max(x0 + 1, Math.floor(((tx + 1) * width) / THUMB_WIDTH));
      let sum = 0;
      let count = 0;
      for (let y = y0; y < y1 && y < height; y++) {
        let off = (y * width + x0) * 4;
        for (let x = x0; x < x1 && x < width; x++) {
          // Rec. 601 luma.
          sum += 0.299 * data[off] + 0.587 * data[off + 1] + 0.114 * data[off + 2];
          off += 4;
          count++;
        }
      }
      sig[ty * THUMB_WIDTH + tx] = count === 0 ? 0 : sum / count;
    }
  }
  return sig;
}

export class FramePrefilter {
  private previous: Float32Array | null = null;

  /**
   * Return true if `frame` differs enough from the previously seen
   * frame to be worth decoding. The first frame after construction
   * or `reset()` always returns true.
   */
  shouldDecode(frame: LuminanceSource): boolean {
    const sig = signatureOf(frame);
    if (this.previous === null) {
      this.previous = sig;
      return true;
    }
    let sum = 0;
    for (let i = 0; i < sig.length; i++) {
      sum += Math.abs(sig[i] - this.previous[i]);
    }
    // Compare against the immediate predecessor (not the last decoded
    // frame) so slow lighting drift cannot accumulate into a stall.
    this.previous = sig;
    return sum / sig.length >= CHANGE_EPSILON;
  }

  reset(): void {
    this.previous = null;
  }
}
