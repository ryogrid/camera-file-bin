/**
 * SenderEngine smoke test: the full state machine headlessly —
 * loadFile → ready (META preview) → sending (clock advances, frames
 * paint through the real QR carrier) → pause (position frozen) →
 * resume → stop (META preview again) → removeFile. Also pins the
 * intake rules of 02 §6: loadFile rejects mid-run, and an oversize
 * file fails into state, not a throw.
 */

import { describe, expect, it, vi } from 'vitest'
import {
  FrameType,
  MAX_FILE_SIZE,
  decodeFrame,
  isFrameError,
  type MetaFrame,
} from '../protocol/format'
import { SenderEngine } from './senderEngine'

/** Decode the engine's current META preview frame. */
function currentMeta(engine: SenderEngine): MetaFrame {
  const bytes = engine.getCurrentFrame()?.bytes
  expect(bytes).toBeTruthy()
  const frame = decodeFrame(bytes!)
  expect(isFrameError(frame)).toBe(false)
  expect(frame.type).toBe(FrameType.Meta)
  return frame as MetaFrame
}

function makeFile(size: number, name = 'smoke.bin'): File {
  const bytes = new Uint8Array(size)
  for (let i = 0; i < size; i++) bytes[i] = (i * 31) & 0xff
  return new File([bytes], name, { type: 'application/octet-stream' })
}

describe('SenderEngine', () => {
  it('runs the state machine and paints frames', async () => {
    const engine = new SenderEngine()
    await engine.loadFile(makeFile(5_000))
    let state = engine.getState()
    expect(state.state).toBe('ready')
    expect(state.fileName).toBe('smoke.bin')
    expect(state.cycleLength).toBeGreaterThan(1)
    expect(state.blockCount).toBe(1)

    // Profile change in ready re-plans (02 §6): Fast has a larger
    // payload, so the cycle gets shorter.
    const balancedCycle = state.cycleLength
    engine.setProfile('fast')
    state = engine.getState()
    expect(state.profileId).toBe('fast')
    expect(state.cycleLength).toBeLessThan(balancedCycle)

    engine.start()
    expect(engine.getState().state).toBe('sending')

    // META preview/first showing paints through the real QR carrier.
    await vi.waitFor(
      () => expect(engine.getCurrentFrame()?.renderable ?? null).not.toBeNull(),
      { timeout: 5000, interval: 10 },
    )
    expect(engine.getCurrentFrame()?.entry.kind).toBe('meta')

    // The clock advances: at 12 fps a new showing lands within ~83 ms.
    await vi.waitFor(
      () => expect(engine.getState().positionInCycle).toBeGreaterThan(0),
      { timeout: 5000, interval: 10 },
    )
    state = engine.getState()
    expect(state.measuredFps).toBeGreaterThan(0)
    // Honesty rule: no delivery percentage anywhere in the snapshot.
    expect(JSON.stringify(state)).not.toContain('percent')

    // Intake is closed mid-run.
    await expect(engine.loadFile(makeFile(10))).rejects.toThrow()

    engine.pause()
    expect(engine.getState().state).toBe('paused')
    const frozen = engine.getState().positionInCycle
    await new Promise((r) => setTimeout(r, 250))
    expect(engine.getState().positionInCycle).toBe(frozen)

    engine.resume()
    expect(engine.getState().state).toBe('sending')
    engine.stop()
    state = engine.getState()
    expect(state.state).toBe('stopped')
    // Stage returns to the META preview.
    expect(engine.getCurrentFrame()?.entry.kind).toBe('meta')

    engine.removeFile()
    expect(engine.getState().state).toBe('idle')
    expect(engine.getCurrentFrame()).toBeNull()
    engine.dispose()
  })

  it('rejects an oversize file into state, not a throw', async () => {
    const engine = new SenderEngine()
    const big = new File([], 'big.bin')
    Object.defineProperty(big, 'size', { value: MAX_FILE_SIZE + 1 })
    await engine.loadFile(big)
    const state = engine.getState()
    expect(state.state).toBe('idle')
    expect(state.error?.kind).toBe('file-too-large')
    engine.dispose()
  })

  it('replan takes a fresh session ID (01 §3.5, §4.1)', async () => {
    const engine = new SenderEngine()
    await engine.loadFile(makeFile(5_000))
    const before = currentMeta(engine)
    expect(before.meta.chunkPayloadSize).toBe(800) // Balanced
    expect(before.meta.k).toBe(32)
    expect(before.meta.m).toBe(8)

    // The reported flow: run, stop, then change the profile. The new
    // META content (Fast P/K/M) must not go out under the old ID —
    // the receiver's first-META-wins rule would pin the stale META
    // and drop every new frame forever.
    engine.start()
    engine.stop()
    engine.setProfile('fast')
    const afterProfile = currentMeta(engine)
    expect(afterProfile.sessionId).not.toBe(before.sessionId)
    expect(afterProfile.meta.chunkPayloadSize).toBe(1200)
    expect(afterProfile.meta.k).toBe(32)
    expect(afterProfile.meta.m).toBe(4)
    // Same file, same hash — only the plan (and the ID) changed.
    expect(afterProfile.meta.fileSize).toBe(before.meta.fileSize)
    expect(afterProfile.meta.sha256).toEqual(before.meta.sha256)

    // A carrier change replans too: fresh ID again, same META fields.
    engine.setCarrier('aztec')
    const afterCarrier = currentMeta(engine)
    expect(afterCarrier.sessionId).not.toBe(afterProfile.sessionId)
    expect(afterCarrier.meta.chunkPayloadSize).toBe(1200)
    expect(afterCarrier.meta.k).toBe(32)
    expect(afterCarrier.meta.m).toBe(4)
    engine.dispose()
  })

  it('prepares an empty file as a META-only transfer', async () => {
    const engine = new SenderEngine()
    await engine.loadFile(makeFile(0, 'empty.txt'))
    const state = engine.getState()
    expect(state.state).toBe('ready')
    expect(state.cycleLength).toBe(1)
    expect(state.blockCount).toBe(0)
    engine.dispose()
  })
})
