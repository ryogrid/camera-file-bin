/**
 * Frame-change prefilter and per-showing attempt management for the
 * receiver decode loop (03 §6.2).
 *
 * Most camera captures are near-identical to the previous one (the
 * sender holds each frame for 83–167 ms; the camera produces 30–60
 * fps). Decoding all of them wastes battery and CPU — but attempting
 * each *showing* only once wastes the channel's best error-correction
 * resource: a second, independent photograph of the same showing
 * (different blur, noise, and micro-angle) often decodes when the
 * first did not. The prefilter therefore manages **attempts per
 * showing**, not just change detection. Each capture is reduced to a
 * signature over a downscaled luminance thumbnail (48×27): per-cell
 * luminance; the distance between signatures is the mean absolute
 * difference.
 *
 * Bookkeeping (normative, 03 §6.2):
 *
 * - The signature store records the last **actually attempted**
 *   capture. `assess()` never updates it; only `noteAttempt()` does.
 *   A capture that is not attempted — because a decode is already in
 *   flight, or because it is judged a repeat — therefore does not
 *   consume its showing: when the loop comes back, the same showing
 *   is still attemptable.
 * - A capture whose distance from the last attempted signature is
 *   < ε is a **repeat** (the same photograph, re-read): skipped.
 * - Captures belong to a **showing** while their signatures stay
 *   within ε_show of the showing's first attempted signature. A
 *   capture of the same showing is attempted when the previous
 *   attempt on it failed and it differs materially from the last
 *   attempted one (distance ≥ ε — a different photograph).
 * - **At most 3 attempts per showing**; attempts stop as soon as one
 *   yields a valid frame (`noteSuccess()`); a new showing resets
 *   the budget.
 * - Gross motion — a whole-thumbnail jump of more than 2·ε_show
 *   between consecutive captures — is reported for the ROI reset of
 *   §6.3. It is measured against the previous *seen* capture (a
 *   separate reference from the attempt store, updated by every
 *   `assess()` call): the sender device moved, as opposed to the
 *   code changing in place.
 *
 * The prefilter never *accepts* anything; it only declines work. Its
 * failure mode is decoding a capture it could have skipped (wasted
 * ms), never missing a new frame — a changed sender frame changes
 * the thumbnail massively, because the code fills a large part of it.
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
 * ε — mean-absolute-luminance-difference threshold (luminance on a
 * 0–255 scale) below which a capture is the same photograph as the
 * last attempted one. Static-scene sensor noise moves the mean by
 * ≲ 1; any sender frame change moves it by tens. ε = 3 is
 * conservative: it can only ever cost a wasted decode, never a
 * missed frame.
 */
export const CHANGE_EPSILON = 3;

/**
 * ε_show — captures whose signatures stay within this distance of
 * the showing's first attempted signature belong to the same
 * showing. Re-photographs of one showing differ by single digits, a
 * different code by tens, so 12 (= 4·ε) separates the two regimes
 * with margin on both sides.
 */
export const SHOWING_EPSILON = 12;

/** Gross-motion threshold for the §6.3 ROI reset: 2·ε_show = 24. */
export const GROSS_MOTION_THRESHOLD = 2 * SHOWING_EPSILON;

/** Attempt budget: at most this many attempts per showing (§6.2). */
export const MAX_ATTEMPTS_PER_SHOWING = 3;

export interface AttemptDecision {
  /** Whether the loop should run the decode pipeline on this capture. */
  attempt: boolean;
  /** Whether this capture begins a new showing (budget reset on attempt). */
  newShowing: boolean;
  /**
   * Distance from the last attempted capture's signature, or null
   * when nothing has been attempted yet.
   */
  distance: number | null;
  /**
   * The whole-thumbnail jump from the previous seen capture exceeded
   * 2·ε_show: the sender device moved (§6.3 ROI reset trigger).
   */
  grossMotion: boolean;
}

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

function meanAbsDiff(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
}

export class FramePrefilter {
  /** Signature of the last actually attempted capture (§6.2 store). */
  private lastAttempted: Float32Array | null = null;
  /** First attempted signature of the current showing. */
  private showingAnchor: Float32Array | null = null;
  /** Previous seen capture's signature (gross-motion reference only). */
  private previousSeen: Float32Array | null = null;
  private attemptsUsed = 0;
  private showingDone = false;
  /** Signature/decision of the most recent `assess()`, for `noteAttempt()`. */
  private pendingSig: Float32Array | null = null;
  private pendingNewShowing = false;

  /**
   * Judge a capture. Does NOT touch the attempt store: a capture the
   * loop then declines to attempt (decode already in flight) leaves
   * its showing unconsumed.
   */
  assess(frame: LuminanceSource): AttemptDecision {
    const sig = signatureOf(frame);
    const grossMotion =
      this.previousSeen !== null &&
      meanAbsDiff(sig, this.previousSeen) > GROSS_MOTION_THRESHOLD;
    this.previousSeen = sig;
    this.pendingSig = sig;

    if (this.lastAttempted === null || this.showingAnchor === null) {
      this.pendingNewShowing = true;
      return { attempt: true, newShowing: true, distance: null, grossMotion };
    }
    const distance = meanAbsDiff(sig, this.lastAttempted);
    const anchorDistance = meanAbsDiff(sig, this.showingAnchor);
    if (anchorDistance >= SHOWING_EPSILON) {
      // A different code: a new showing, always attempted.
      this.pendingNewShowing = true;
      return { attempt: true, newShowing: true, distance, grossMotion };
    }
    // Same showing as the current one.
    this.pendingNewShowing = false;
    if (this.showingDone) {
      // A valid frame already came out of this showing; further
      // captures of it are the sender holding the same frame.
      return { attempt: false, newShowing: false, distance, grossMotion };
    }
    if (distance < CHANGE_EPSILON) {
      // The same photograph as the last attempt, re-read.
      return { attempt: false, newShowing: false, distance, grossMotion };
    }
    if (this.attemptsUsed >= MAX_ATTEMPTS_PER_SHOWING) {
      return { attempt: false, newShowing: false, distance, grossMotion };
    }
    // A materially different photograph of the same showing, with
    // budget left: another independent attempt.
    return { attempt: true, newShowing: false, distance, grossMotion };
  }

  /**
   * Record that the most recently assessed capture is actually being
   * attempted: it becomes the last-attempted signature, starts a new
   * showing (resetting the budget) when `assess()` said so, and
   * spends one attempt of the showing's budget.
   */
  noteAttempt(): void {
    const sig = this.pendingSig;
    if (sig === null) return;
    if (this.pendingNewShowing || this.showingAnchor === null) {
      this.showingAnchor = sig;
      this.attemptsUsed = 1;
      this.showingDone = false;
    } else {
      this.attemptsUsed++;
    }
    this.lastAttempted = sig;
    this.pendingSig = null;
  }

  /**
   * Spend one more attempt of the current showing's budget on the
   * same capture (e.g. the §6.3 full-frame retry after an ROI-crop
   * miss). Does not change the signature store.
   */
  noteRetry(): void {
    this.attemptsUsed++;
  }

  /** The current showing yielded a valid frame: stop attempting it. */
  noteSuccess(): void {
    this.showingDone = true;
  }

  /** Attempts spent on the current showing (diagnostics/tests). */
  get attemptsInShowing(): number {
    return this.attemptsUsed;
  }

  reset(): void {
    this.lastAttempted = null;
    this.showingAnchor = null;
    this.previousSeen = null;
    this.attemptsUsed = 0;
    this.showingDone = false;
    this.pendingSig = null;
    this.pendingNewShowing = false;
  }
}
