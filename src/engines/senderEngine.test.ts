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
  PROFILES,
  decodeFrame,
  isFrameError,
  type MetaFrame,
} from '../protocol/format'
import {
  buildBlockPlan,
  cycleLength,
  entryAt,
  tileCount,
  type ScheduleEntry,
} from './schedule'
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

    // The first showing painted after start is META, rendered
    // through the real QR carrier. Paints are recorded through the
    // subscription — emit() fires synchronously inside paint — rather
    // than by polling getCurrentFrame(): under CPU contention a poll
    // can miss slot 0 entirely and observe a later showing instead.
    const firstEntries: ScheduleEntry[] = []
    const unsubscribe = engine.subscribe(() => {
      if (firstEntries.length > 0) return
      const frame = engine.getCurrentFrame()
      if (frame?.renderable) firstEntries.push(frame.entry)
    })
    engine.start()
    expect(engine.getState().state).toBe('sending')
    await vi.waitFor(() => expect(firstEntries.length).toBeGreaterThan(0), {
      timeout: 5000,
      interval: 10,
    })
    expect(firstEntries[0]?.kind).toBe('meta')
    unsubscribe()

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

  it('grid-color: showings are tiles of three frames (02 §4.1)', async () => {
    const engine = new SenderEngine()
    await engine.loadFile(makeFile(5_000))
    engine.setCarrier('grid-color')
    let state = engine.getState()
    expect(state.carrierId).toBe('grid-color')
    // Balanced plan: F = 15 non-META showings, S = 16 with META —
    // but a showing is one tile for Grid Color: 1 META tile +
    // ceil(15/3) group tiles = 6 showings per cycle.
    const profile = PROFILES.balanced
    const plan = buildBlockPlan(
      5_000,
      profile.payloadSize,
      profile.k,
      profile.m,
      profile.fps,
    )
    expect(cycleLength(plan)).toBe(16)
    expect(tileCount(plan, 3)).toBe(6)
    expect(state.cycleLength).toBe(6)

    const painted: {
      position: number
      kind: string
      carrier: string | null
      modules: number | null
    }[] = []
    const unsubscribe = engine.subscribe((s) => {
      if (s.state !== 'sending') return
      const frame = engine.getCurrentFrame()
      if (!frame?.renderable) return
      const last = painted[painted.length - 1]
      if (last && last.position === s.positionInCycle) return
      painted.push({
        position: s.positionInCycle,
        kind: frame.entry.kind,
        carrier: frame.renderable.carrierId,
        modules: frame.renderable.modules,
      })
    })
    engine.start()
    await vi.waitFor(
      () => expect(painted.some((p) => p.position >= 2)).toBe(true),
      { timeout: 5000, interval: 10 },
    )
    engine.stop()
    unsubscribe()
    state = engine.getState()
    expect(state.state).toBe('stopped')
    // First showing is the META tile: a monochrome grid symbol
    // (N = 72 for a META frame) under the colour carrier's id.
    expect(painted[0].position).toBe(0)
    expect(painted[0].kind).toBe('meta')
    expect(painted[0].carrier).toBe('grid-color')
    expect(painted[0].modules).toBe(72 + 2)
    // Positions count tiles, never schedule entries.
    expect(painted.every((p) => p.position < 6)).toBe(true)
    // A group tile paints through encodeTile at the Balanced grid
    // size (N = 88 for 817-byte frames).
    const tilePaint = painted.find((p) => p.position >= 1)
    expect(tilePaint?.carrier).toBe('grid-color')
    expect(tilePaint?.modules).toBe(88 + 2)
    engine.dispose()
  })

  it('grid-color and Fast exclude each other (04 §4.3.1)', async () => {
    const engine = new SenderEngine()
    await engine.loadFile(makeFile(5_000))
    engine.setCarrier('grid-color')
    expect(engine.getState().carrierId).toBe('grid-color')
    // Fast is refused while Grid Color is active; the plan (and the
    // profile) are untouched and the deck's reason is the notice.
    engine.setProfile('fast')
    let state = engine.getState()
    expect(state.profileId).toBe('balanced')
    expect(state.notice).toMatch(/Grid Color/)
    // A compatible change still goes through and clears the notice.
    engine.setProfile('reliable')
    state = engine.getState()
    expect(state.profileId).toBe('reliable')
    expect(state.notice).toBeNull()
    engine.dispose()

    const engine2 = new SenderEngine()
    await engine2.loadFile(makeFile(5_000))
    engine2.setProfile('fast')
    expect(engine2.getState().profileId).toBe('fast')
    // Grid Color is refused while Fast is active.
    engine2.setCarrier('grid-color')
    state = engine2.getState()
    expect(state.carrierId).toBe('qr')
    expect(state.notice).toMatch(/Fast profile/)
    engine2.dispose()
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

  it(
    'emits exactly the schedule sequence over 3 cycles (01 §7)',
    async () => {
      // Fast profile, 5,000 B → C = 5 chunks, one block (K′ = 5),
      // F = 5 + 4 = 9 non-META showings, S = 10 with META positions.
      const engine = new SenderEngine()
      await engine.loadFile(makeFile(5_000))
      engine.setProfile('fast')
      const profile = PROFILES.fast
      const plan = buildBlockPlan(
        5_000,
        profile.payloadSize,
        profile.k,
        profile.m,
        profile.fps,
      )
      const s = cycleLength(plan)
      expect(s).toBe(10)

      // Record every painted showing (state.cycle counts completed
      // cycles, i.e. it is the 0-based index of the current cycle).
      const seen: { cycle: number; position: number; entry: ScheduleEntry }[] = []
      const unsubscribe = engine.subscribe((state) => {
        if (state.state !== 'sending') return
        const frame = engine.getCurrentFrame()
        if (!frame) return
        const last = seen[seen.length - 1]
        if (
          last &&
          last.cycle === state.cycle &&
          last.position === state.positionInCycle
        ) {
          return
        }
        seen.push({
          cycle: state.cycle,
          position: state.positionInCycle,
          entry: frame.entry,
        })
      })
      engine.start()
      // Wait until the run has painted to the end of cycle 3
      // (state.cycle is the 0-based cycle index, so the last cycle's
      // absolute slot is 3·s − 1; allow the final few slots to be
      // lost to contention, as the assertions below do).
      await vi.waitFor(
        () =>
          expect(
            seen.length > 0 &&
              seen[seen.length - 1].cycle * s + seen[seen.length - 1].position >=
                3 * s - 3,
          ).toBe(true),
        { timeout: 20000, interval: 25 },
      )
      engine.stop()
      unsubscribe()

      // Every painted showing must be exactly the schedule's entry
      // for its (cycle, position) — indices, kinds, META positions —
      // and the paints must follow the schedule order. (A showing
      // whose encoding misses its slot under CPU contention is held
      // or skipped by design, 02 §5.3, so the recorded paints are a
      // subsequence of the full 3-cycle enumeration, not necessarily
      // all of it; the schedule itself is pinned exhaustively in
      // schedule.test.ts.)
      const expected: { cycle: number; position: number; entry: ScheduleEntry }[] = []
      for (let cycle = 0; cycle < 3; cycle++) {
        for (let i = 0; i < s; i++) {
          expected.push({ cycle, position: i, entry: entryAt(plan, cycle + 1, i) })
        }
      }
      let cursor = 0
      for (const record of seen) {
        while (
          cursor < expected.length &&
          (expected[cursor].cycle !== record.cycle ||
            expected[cursor].position !== record.position)
        ) {
          cursor++
        }
        expect(cursor).toBeLessThan(expected.length)
        expect(record.entry).toEqual(expected[cursor].entry)
        cursor++
      }
      // At most a few showings may be lost to contention.
      expect(seen.length).toBeGreaterThanOrEqual(3 * s - 3)
      // Cycles ≥ 2 emitted no DATA at all, and every parity index
      // shown in cycle 2 is an extended one, in [M, M + K′ + M).
      const later = seen.filter((r) => r.cycle >= 1)
      expect(later.length).toBeGreaterThan(0)
      expect(later.every((r) => r.entry.kind !== 'data')).toBe(true)
      for (const r of seen.filter((r) => r.cycle === 1 && r.entry.kind === 'parity')) {
        expect(r.entry.frame).toBeGreaterThanOrEqual(profile.m)
        expect(r.entry.frame).toBeLessThan(profile.m + 9)
      }
      engine.dispose()
    },
    30_000,
  )
})
