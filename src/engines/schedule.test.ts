/**
 * Frame schedule tests (05 §5.2): for representative file sizes and
 * each profile, one enumerated cycle must contain META at the
 * specified cadence, exactly K_b DATA + M PARITY per block in cycle 1
 * (as a per-block permutation of the default order — the schedule
 * permutes within each block per (cycle, block), 01 §7), indices in
 * range, and the cycle length must match `cycleLength` (the figure
 * the summary card shows). Later cycles show extended parity only,
 * with indices continuing modulo the index space (256 − K).
 */

import { describe, expect, it } from 'vitest'
import { PROFILES, type ProfileId } from '../protocol/format'
import {
  buildBlockPlan,
  chunksInBlock,
  cycleLength,
  entryAt,
  tileAt,
  tileCount,
  type BlockPlan,
  type ScheduleEntry,
  type TileShowing,
} from './schedule'

function enumerateCycle(plan: BlockPlan, cycle: number): ScheduleEntry[] {
  const entries: ScheduleEntry[] = []
  const s = cycleLength(plan)
  for (let i = 0; i < s; i++) entries.push(entryAt(plan, cycle, i))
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

/** The non-META entries of one block, in showing order. */
function blockEntries(entries: ScheduleEntry[], block: number): ScheduleEntry[] {
  return entries.filter((e) => e.kind !== 'meta' && e.block === block)
}

function sortedEntries(entries: ScheduleEntry[]): ScheduleEntry[] {
  return [...entries].sort(
    (a, b) =>
      a.block - b.block ||
      (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0) ||
      a.frame - b.frame,
  )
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
        const entries = enumerateCycle(plan, 1)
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

        // The non-META showings are, per block, a permutation of the
        // default order (K_b DATA then M PARITY, indices in range),
        // with blocks still in ascending order.
        const nonMeta = entries.filter((e) => e.kind !== 'meta')
        expect(nonMeta.length).toBe(plan.totalFrames)
        const expected = expectedNonMeta(plan)
        for (let b = 0; b < plan.blockCount; b++) {
          expect(sortedEntries(blockEntries(nonMeta, b))).toEqual(
            sortedEntries(blockEntries(expected, b)),
          )
        }
        const blockSequence = nonMeta.map((e) => e.block)
        expect(blockSequence).toEqual([...blockSequence].sort((x, y) => x - y))
      })
    }
  }

  it('empty file: every cycle is a single META showing', () => {
    const plan = buildBlockPlan(0, 800, 32, 8, 8)
    expect(cycleLength(plan)).toBe(1)
    expect(entryAt(plan, 1, 0)).toEqual({ kind: 'meta', block: 0, frame: 0 })
    expect(entryAt(plan, 3, 5)).toEqual({ kind: 'meta', block: 0, frame: 0 })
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
    const entries = enumerateCycle(plan, 2)
    expect(entries.filter((e) => e.kind === 'meta')).toHaveLength(1)
    expect(entries[0].kind).toBe('meta')
  })

  it('entryAt wraps indices mod cycle length', () => {
    const plan = buildBlockPlan(10_000, 800, 32, 8, 8)
    const s = cycleLength(plan)
    expect(entryAt(plan, 2, s)).toEqual(entryAt(plan, 2, 0))
    expect(entryAt(plan, 2, s + 3)).toEqual(entryAt(plan, 2, 3))
    expect(entryAt(plan, 2, -1)).toEqual(entryAt(plan, 2, s - 1))
  })
})

describe('extended parity and shuffle (01 §7, 02 §4.1)', () => {
  // A small, fully enumerable plan: P=100, K=8, M=2, fps=8;
  // 1,300 B → C=13 chunks → two blocks, of 8 and 5 chunks.
  const plan = buildBlockPlan(1_300, 100, 8, 2, 8)
  const space = 256 - plan.k

  function expectedBatch(cycle: number, block: number): ScheduleEntry[] {
    const kb = chunksInBlock(plan, block)
    const batch = kb + plan.m
    if (cycle === 1) {
      const out: ScheduleEntry[] = []
      for (let i = 0; i < kb; i++) out.push({ kind: 'data', block, frame: i })
      for (let j = 0; j < plan.m; j++) {
        out.push({ kind: 'parity', block, frame: j })
      }
      return out
    }
    const firstJ = (plan.m + (cycle - 2) * batch) % space
    const out: ScheduleEntry[] = []
    for (let t = 0; t < batch; t++) {
      out.push({ kind: 'parity', block, frame: (firstJ + t) % space })
    }
    return out
  }

  it('each (cycle, block) order is a permutation of the default order', () => {
    for (let cycle = 1; cycle <= 4; cycle++) {
      const entries = enumerateCycle(plan, cycle)
      for (let b = 0; b < plan.blockCount; b++) {
        expect(sortedEntries(blockEntries(entries, b))).toEqual(
          sortedEntries(expectedBatch(cycle, b)),
        )
      }
    }
  })

  it('cycle length S and META positions are identical across cycles 1..4', () => {
    const s = cycleLength(plan)
    const metaPositions = (entries: ScheduleEntry[]) =>
      entries.flatMap((e, i) => (e.kind === 'meta' ? [i] : []))
    const reference = enumerateCycle(plan, 1)
    expect(reference.length).toBe(s)
    for (let cycle = 2; cycle <= 4; cycle++) {
      const entries = enumerateCycle(plan, cycle)
      expect(entries.length).toBe(s)
      expect(metaPositions(entries)).toEqual(metaPositions(reference))
    }
  })

  it('cycles ≥ 2 contain no DATA; indices never exceed 255 − K', () => {
    for (let cycle = 2; cycle <= 6; cycle++) {
      const entries = enumerateCycle(plan, cycle)
      for (const entry of entries) {
        if (entry.kind === 'meta') continue
        expect(entry.kind).toBe('parity')
        expect(entry.frame).toBeGreaterThanOrEqual(0)
        expect(entry.frame).toBeLessThanOrEqual(255 - plan.k)
      }
    }
  })

  it('the first extended index in cycle 2 is M, advancing per block', () => {
    for (let b = 0; b < plan.blockCount; b++) {
      const kb = chunksInBlock(plan, b)
      const batch = kb + plan.m
      const cycle2 = new Set(
        blockEntries(enumerateCycle(plan, 2), b).map((e) => e.frame),
      )
      const expected2 = new Set(
        Array.from({ length: batch }, (_, t) => plan.m + t),
      )
      expect(cycle2).toEqual(expected2)
      // Cycle 3 continues where cycle 2 stopped.
      const cycle3 = new Set(
        blockEntries(enumerateCycle(plan, 3), b).map((e) => e.frame),
      )
      const expected3 = new Set(
        Array.from({ length: batch }, (_, t) => plan.m + batch + t),
      )
      expect(cycle3).toEqual(expected3)
    }
  })

  it('the permutation differs across cycles (seeded per (cycle, block))', () => {
    // Map each cycle's block-0 parity showings back to default-order
    // positions; the position sequences must not all be identical.
    const b = 0
    const kb = chunksInBlock(plan, b)
    const batch = kb + plan.m
    const orders = new Set<string>()
    for (let cycle = 2; cycle <= 6; cycle++) {
      const firstJ = (plan.m + (cycle - 2) * batch) % space
      const defPosOrder = blockEntries(enumerateCycle(plan, cycle), b).map(
        (e) => (e.frame - firstJ + space) % space,
      )
      orders.add(JSON.stringify(defPosOrder))
    }
    expect(orders.size).toBeGreaterThan(1)
  })

  it('the index advance wraps inside a batch; S is unchanged', () => {
    // K=16, M=8, one full block: batch 24, index space 240. Cycle 11
    // starts at (8 + 9·24) mod 240 = 224, so its batch runs
    // 224..239, 0..7 — the wrap lands inside the batch.
    const wrapPlan = buildBlockPlan(16 * 100, 100, 16, 8, 8)
    const wrapSpace = 256 - 16
    const entries = enumerateCycle(wrapPlan, 11)
    expect(entries.length).toBe(cycleLength(wrapPlan))
    const block0 = blockEntries(entries, 0)
    expect(block0).toHaveLength(24)
    for (const e of block0) {
      expect(e.kind).toBe('parity')
      expect(e.frame).toBeLessThanOrEqual(255 - 16)
    }
    // Reconstruct the default order from the permuted showings: the
    // batch must be exactly (224 + t) mod 240 for t = 0..23.
    const firstJ = 224
    const byDefaultPosition = [...block0].sort(
      (a, b2) =>
        ((a.frame - firstJ + wrapSpace) % wrapSpace) -
        ((b2.frame - firstJ + wrapSpace) % wrapSpace),
    )
    byDefaultPosition.forEach((e, t) => {
      expect(e.frame).toBe((firstJ + t) % wrapSpace)
    })
    // And the following cycle starts where the wrapped batch ended.
    const next = new Set(
      blockEntries(enumerateCycle(wrapPlan, 12), 0).map((e) => e.frame),
    )
    const expectedNext = new Set(
      Array.from({ length: 24 }, (_, t) => (firstJ + 24 + t) % wrapSpace),
    )
    expect(next).toEqual(expectedNext)
  })
})

describe('tile grouping for multi-frame carriers (02 §4.1)', () => {
  const GROUP = 3

  /**
   * Brute-force reference: walk one enumerated cycle, group the
   * non-META entries in schedule order, and interleave the META
   * tiles where the walk meets them — a META preceded by j non-META
   * entries is shown right after the group containing the j-th of
   * them (grouping peeks across it, never flushes for it). The last
   * group is padded by repeating the pass's last non-META entry.
   */
  function expectedTiles(plan: BlockPlan, cycle: number): TileShowing[] {
    const entries = enumerateCycle(plan, cycle)
    const seq = entries.filter((e) => e.kind !== 'meta')
    if (seq.length === 0) return [{ kind: 'meta' }]
    const metaAfterGroup = new Map<number, number>()
    let seen = 0
    for (const e of entries) {
      if (e.kind === 'meta') {
        if (seen > 0) {
          const g = Math.ceil(seen / GROUP) - 1
          metaAfterGroup.set(g, (metaAfterGroup.get(g) ?? 0) + 1)
        }
      } else {
        seen++
      }
    }
    const tiles: TileShowing[] = [{ kind: 'meta' }]
    const groups = Math.ceil(seq.length / GROUP)
    for (let g = 0; g < groups; g++) {
      const slice = seq.slice(g * GROUP, (g + 1) * GROUP)
      while (slice.length < GROUP) slice.push(seq[seq.length - 1])
      tiles.push({ kind: 'tile', entries: slice })
      for (let i = 0; i < (metaAfterGroup.get(g) ?? 0); i++) {
        tiles.push({ kind: 'meta' })
      }
    }
    return tiles
  }

  const tileCases: { name: string; fileSize: number }[] = [
    { name: 'empty file', fileSize: 0 },
    { name: 'one byte', fileSize: 1 },
    { name: 'exactly one block', fileSize: -2 },
    { name: 'two blocks and a bit', fileSize: -4 },
    { name: 'many blocks', fileSize: -5 },
  ]

  for (const profileId of Object.keys(PROFILES) as ProfileId[]) {
    const profile = PROFILES[profileId]
    for (const c of tileCases) {
      const fileSize =
        c.fileSize === -2
          ? profile.k * profile.payloadSize
          : c.fileSize === -4
            ? (2 * profile.k + 3) * profile.payloadSize
            : c.fileSize === -5
              ? 40 * profile.k * profile.payloadSize + 12345
              : c.fileSize
      it(`${profileId}: ${c.name} (${fileSize} B), cycles 1–3`, () => {
        const plan = buildBlockPlan(
          fileSize,
          profile.payloadSize,
          profile.k,
          profile.m,
          profile.fps,
        )
        for (let cycle = 1; cycle <= 3; cycle++) {
          const expected = expectedTiles(plan, cycle)
          expect(tileCount(plan, GROUP)).toBe(expected.length)
          for (let t = 0; t < expected.length; t++) {
            expect(tileAt(plan, cycle, t, GROUP)).toEqual(expected[t])
          }
          // Indices wrap mod the tile count.
          expect(tileAt(plan, cycle, expected.length, GROUP)).toEqual(expected[0])
        }
      })
    }
  }

  it('a group peeks across a META interleave; padding repeats the last non-META frame', () => {
    // fps 6 → metaEvery 11: schedule is META, 11 non-META, META, 2
    // non-META (F = 13). Tiles: META, G0, G1, G2, G3, META, G4 —
    // G3 holds ordinals 9..11, the last of which sits *after* the
    // META in schedule order (peeked across), and G4 is the single
    // ordinal 12 repeated three times.
    const plan = buildBlockPlan(1000, 100, 16, 3, 6)
    expect(plan.totalFrames).toBe(13)
    expect(plan.metaEvery).toBe(11)
    expect(tileCount(plan, GROUP)).toBe(7)
    const tiles = Array.from({ length: 7 }, (_, t) => tileAt(plan, 1, t, GROUP))
    expect(tiles.map((t) => t.kind)).toEqual([
      'meta',
      'tile',
      'tile',
      'tile',
      'tile',
      'meta',
      'tile',
    ])
    const seq = enumerateCycle(plan, 1).filter((e) => e.kind !== 'meta')
    expect(seq).toHaveLength(13)
    const g3 = tiles[4]
    if (g3.kind !== 'tile') throw new Error('unreachable')
    expect(g3.entries).toEqual(seq.slice(9, 12))
    // Ordinal 11 is schedule position 13 — after the META at 12.
    expect(entryAt(plan, 1, 12).kind).toBe('meta')
    expect(entryAt(plan, 1, 13)).toEqual(seq[11])
    const g4 = tiles[6]
    if (g4.kind !== 'tile') throw new Error('unreachable')
    expect(g4.entries).toEqual([seq[12], seq[12], seq[12]])
  })

  it('an empty file is a single META tile', () => {
    const plan = buildBlockPlan(0, 800, 32, 8, 8)
    expect(tileCount(plan, GROUP)).toBe(1)
    expect(tileAt(plan, 1, 0, GROUP)).toEqual({ kind: 'meta' })
    expect(tileAt(plan, 2, 0, GROUP)).toEqual({ kind: 'meta' })
  })
})
