/**
 * Prefilter bookkeeping tests (05 §5.2, speed-up A; rules in
 * 03 §6.2). Synthetic uniform-luminance frames: with a 48×27 source
 * each thumbnail cell is exactly one pixel, so the signature of a
 * uniform frame of value v is v in every cell and the distance
 * between two uniform frames is exactly |v1 − v2| — distances can
 * be placed precisely against ε = 3 and ε_show = 12.
 */

import { describe, expect, it } from 'vitest'
import {
  CHANGE_EPSILON,
  FramePrefilter,
  SHOWING_EPSILON,
  type LuminanceSource,
} from './prefilter'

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

describe('FramePrefilter per-showing attempts (03 §6.2)', () => {
  it('attempts the first capture, then treats an identical capture as a repeat', () => {
    const p = new FramePrefilter()
    const first = p.assess(uniform(100))
    expect(first.attempt).toBe(true)
    expect(first.newShowing).toBe(true)
    p.noteAttempt()
    const again = p.assess(uniform(100))
    expect(again.attempt).toBe(false)
    expect(again.distance).toBeLessThan(CHANGE_EPSILON)
  })

  it('a capture skipped because a decode is in flight does not consume its showing', () => {
    const p = new FramePrefilter()
    // The loop assesses, sees a decode in flight, and never calls
    // noteAttempt: the signature store must be unchanged, so the
    // showing is still fully attemptable afterwards.
    expect(p.assess(uniform(100)).attempt).toBe(true)
    const second = p.assess(uniform(100))
    expect(second.attempt).toBe(true)
    expect(second.newShowing).toBe(true)
    expect(second.distance).toBeNull() // nothing attempted yet
    const third = p.assess(uniform(140))
    expect(third.attempt).toBe(true)
    expect(third.distance).toBeNull()
    // When the decode finishes, the showing is attempted for real.
    p.noteAttempt()
    expect(p.attemptsInShowing).toBe(1)
    expect(p.assess(uniform(140)).attempt).toBe(false)
  })

  it('re-attempts a materially different photograph of the same showing, up to 3 attempts', () => {
    const p = new FramePrefilter()
    expect(p.assess(uniform(100)).attempt).toBe(true)
    p.noteAttempt()
    // Distance 6 from the last attempt: ≥ ε (a different photograph)
    // but < ε_show from the anchor (the same showing).
    const second = p.assess(uniform(106))
    expect(second.attempt).toBe(true)
    expect(second.newShowing).toBe(false)
    p.noteAttempt()
    const third = p.assess(uniform(100))
    expect(third.attempt).toBe(true)
    expect(third.newShowing).toBe(false)
    p.noteAttempt()
    expect(p.attemptsInShowing).toBe(3)
    // Budget exhausted: even a fresh photograph of this showing is
    // skipped.
    expect(p.assess(uniform(106)).attempt).toBe(false)
    // A different code starts a new showing with a fresh budget.
    const next = p.assess(uniform(140))
    expect(next.attempt).toBe(true)
    expect(next.newShowing).toBe(true)
    p.noteAttempt()
    expect(p.attemptsInShowing).toBe(1)
  })

  it('stops attempting a showing once an attempt succeeds', () => {
    const p = new FramePrefilter()
    expect(p.assess(uniform(100)).attempt).toBe(true)
    p.noteAttempt()
    p.noteSuccess()
    expect(p.assess(uniform(106)).attempt).toBe(false)
    expect(p.assess(uniform(100)).attempt).toBe(false)
    // The next showing is unaffected.
    expect(p.assess(uniform(140)).attempt).toBe(true)
  })

  it('slow drift cannot stall the loop: distance is measured from the last attempted capture', () => {
    const p = new FramePrefilter()
    expect(p.assess(uniform(100)).attempt).toBe(true)
    p.noteAttempt()
    // Lighting drifts by 1–2 per capture: repeats while the total
    // drift from the attempted capture stays below ε…
    expect(p.assess(uniform(101)).attempt).toBe(false)
    expect(p.assess(uniform(102)).attempt).toBe(false)
    // …and an attempt once the accumulated drift reaches ε, still
    // well inside the same showing (drift < ε_show from the anchor).
    const drifted = p.assess(uniform(104))
    expect(drifted.attempt).toBe(true)
    expect(drifted.newShowing).toBe(false)
    expect(drifted.distance).toBeGreaterThanOrEqual(CHANGE_EPSILON)
    expect(drifted.distance).toBeLessThan(SHOWING_EPSILON)
  })

  it('reports gross motion on a whole-thumbnail jump over 2·ε_show', () => {
    const p = new FramePrefilter()
    expect(p.assess(uniform(100)).grossMotion).toBe(false)
    expect(p.assess(uniform(140)).grossMotion).toBe(true) // jump of 40
    expect(p.assess(uniform(145)).grossMotion).toBe(false) // jump of 5
    expect(p.assess(uniform(150)).grossMotion).toBe(false)
  })

  it('noteRetry spends budget without touching the signature store', () => {
    const p = new FramePrefilter()
    expect(p.assess(uniform(100)).attempt).toBe(true)
    p.noteAttempt()
    p.noteRetry() // e.g. the §6.3 full-frame retry of the same capture
    expect(p.attemptsInShowing).toBe(2)
    // The store still holds the attempted capture: an identical
    // capture remains a repeat, and one more attempt fits the budget.
    expect(p.assess(uniform(100)).attempt).toBe(false)
    expect(p.assess(uniform(106)).attempt).toBe(true)
    p.noteAttempt()
    expect(p.attemptsInShowing).toBe(3)
    expect(p.assess(uniform(100)).attempt).toBe(false)
  })
})
