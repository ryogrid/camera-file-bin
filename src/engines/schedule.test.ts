/**
 * Frame schedule tests (05 §5.2): for representative file sizes and
 * each profile, one enumerated cycle must contain META at the
 * specified cadence, exactly K_b DATA + M PARITY per block, indices
 * in range, and the cycle length must match `cycleLength` (the
 * figure the summary card shows).
 */

import { describe, expect, it } from 'vitest'
import { PROFILES, type ProfileId } from '../protocol/format'
import {
  buildBlockPlan,
  chunksInBlock,
  cycleLength,
  entryAt,
  type BlockPlan,
  type ScheduleEntry,
} from './schedule'

function enumerateCycle(plan: BlockPlan): ScheduleEntry[] {
  const entries: ScheduleEntry[] = []
  const s = cycleLength(plan)
  for (let i = 0; i < s; i++) entries.push(entryAt(plan, i))
  return entries
}

/** The non-META sequence a cycle must produce, in block order. */
function expectedNonMeta(plan: BlockPlan): ScheduleEntry[] {
  const out: ScheduleEntry[] = []
  for (let b = 0; b < plan.blockCount; b++) {
    const kb = chunksInBlock(plan, b)
    for (let i = 0; i < kb; i++) out.push({ kind: 'data', block: b, frame: i })
    for (let j = 0; j < plan.m; j++) out.push({ kind: 'parity', block: b, frame: j })
  }
  return out
}

const cases: { name: string; fileSize: number }[] = [
  { name: 'empty file', fileSize: 0 },
  { name: 'one byte', fileSize: 1 },
  { name: 'exactly one chunk', fileSize: -1 }, // filled per profile below
  { name: 'exactly one block', fileSize: -2 },
  { name: 'one block minus one byte', fileSize: -3 },
  { name: 'one block plus one byte', fileSize: -4 },
  { name: 'multi-block', fileSize: -5 },
]

describe('frame schedule', () => {
  for (const profileId of Object.keys(PROFILES) as ProfileId[]) {
    const profile = PROFILES[profileId]
    for (const c of cases) {
      const fileSize =
        c.fileSize === -1
          ? profile.payloadSize
          : c.fileSize === -2
            ? profile.payloadSize * profile.k
            : c.fileSize === -3
              ? profile.payloadSize * profile.k - 1
              : c.fileSize === -4
                ? profile.payloadSize * profile.k + 1
                : c.fileSize === -5
                  ? profile.payloadSize * profile.k * 3 + 123
                  : c.fileSize
      it(`${profileId}: ${c.name} (${fileSize} B)`, () => {
        const plan = buildBlockPlan(
          fileSize,
          profile.payloadSize,
          profile.k,
          profile.m,
          profile.fps,
        )
        const entries = enumerateCycle(plan)
        expect(entries.length).toBe(cycleLength(plan))

        // META at position 0 and exactly at multiples of metaEvery+1.
        const period = plan.metaEvery + 1
        entries.forEach((entry, i) => {
          if (i % period === 0) {
            expect(entry.kind).toBe('meta')
          } else {
            expect(entry.kind).not.toBe('meta')
          }
        })

        // The non-META showings are exactly the block-order sequence:
        // K_b DATA then M PARITY per block, indices in range.
        const nonMeta = entries.filter((e) => e.kind !== 'meta')
        expect(nonMeta).toEqual(expectedNonMeta(plan))
        expect(nonMeta.length).toBe(plan.totalFrames)
      })
    }
  }

  it('empty file: cycle is a single META showing', () => {
    const plan = buildBlockPlan(0, 800, 32, 8, 8)
    expect(cycleLength(plan)).toBe(1)
    expect(entryAt(plan, 0)).toEqual({ kind: 'meta', block: 0, frame: 0 })
    expect(entryAt(plan, 5)).toEqual({ kind: 'meta', block: 0, frame: 0 })
  })

  it('META is never doubled at a cycle boundary', () => {
    // F exactly a multiple of metaEvery: the group completes at the
    // cycle end and is closed by the *next* cycle's leading META.
    const profile = PROFILES.balanced // metaEvery = 15
    const plan = buildBlockPlan(
      profile.payloadSize * 7, // 7 chunks → F = 7 + 8 = 15 = metaEvery
      profile.payloadSize,
      profile.k,
      profile.m,
      profile.fps,
    )
    expect(plan.totalFrames).toBe(plan.metaEvery)
    const entries = enumerateCycle(plan)
    expect(entries.filter((e) => e.kind === 'meta')).toHaveLength(1)
    expect(entries[0].kind).toBe('meta')
  })

  it('entryAt wraps indices mod cycle length', () => {
    const plan = buildBlockPlan(10_000, 800, 32, 8, 8)
    const s = cycleLength(plan)
    expect(entryAt(plan, s)).toEqual(entryAt(plan, 0))
    expect(entryAt(plan, s + 3)).toEqual(entryAt(plan, 3))
    expect(entryAt(plan, -1)).toEqual(entryAt(plan, s - 1))
  })
})
