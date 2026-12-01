/**
 * Frame schedule — pure cycle construction for the sender (02 §4).
 *
 * Every cycle has the same length S and the same META positions; what
 * a cycle shows per block differs (01 §7):
 *
 *   1. META first (every cycle starts with a META showing), and META
 *      interleaved on a time rule: whenever at least 2 s of display
 *      time have elapsed since a META was last shown, the next frame
 *      shown is META. Expressed as a count, there are
 *      `metaEvery = 2·fps − 1` non-META showings between META showings,
 *      so the next META appears at most 2 s after the previous one
 *      under any reading of the interval.
 *   2. Blocks in ascending order. In cycle 1 a block shows its DATA
 *      frames (only the last block's K′ real chunks) then its M
 *      PARITY frames; in cycles ≥ 2 it shows no DATA, only
 *      K_b + M fresh PARITY frames whose indices continue from M,
 *      advancing per block modulo the index space (256 − K) — the
 *      advance wraps inside a batch when the space runs out, so the
 *      batch size, and hence S, never changes.
 *   3. Within a block, the cycle's showing order is a seeded
 *      permutation of that default order, drawn per (cycle, block)
 *      so the schedule stays a pure function (insurance against
 *      position-correlated loss, 01 §7). Block order and the META
 *      positions are never permuted.
 *
 * The schedule is a pure index→frame mapping, never a materialised
 * list: a 64 MiB file at the Reliable profile has ≈201 K showings per
 * cycle, so `entryAt` computes each showing arithmetically in O(1)
 * (plus a ≤ K + M ≤ 64-entry permutation, rebuilt per call).
 */

export interface BlockPlan {
  /** Total file size in bytes. */
  fileSize: number;
  /** Chunk payload size P (bytes per DATA frame). */
  chunkSize: number;
  /** DATA frames per full block. */
  k: number;
  /** PARITY frames per block (constant for every block, last included). */
  m: number;
  /** Total chunk count C = ceil(fileSize / P); 0 iff fileSize = 0. */
  chunkCount: number;
  /** Total block count B = ceil(C / K); 0 iff C = 0. */
  blockCount: number;
  /** F: total non-META showings in one cycle, Σ_b (K_b + M). */
  totalFrames: number;
  /** Non-META showings between two META showings (2·fps − 1, ≥ 1). */
  metaEvery: number;
}

export interface ScheduleEntry {
  kind: 'meta' | 'data' | 'parity';
  /** Block index; 0 for META showings. */
  block: number;
  /**
   * Frame index within the block: the DATA chunk index, or the PARITY
   * index (0..M−1 in cycle 1; any index ≤ 255 − K for the extended
   * parity of cycles ≥ 2); 0 for META.
   */
  frame: number;
}

/** Build the block plan for a file under one profile's parameters. */
export function buildBlockPlan(
  fileSize: number,
  chunkSize: number,
  k: number,
  m: number,
  fps: number,
): BlockPlan {
  const chunkCount = fileSize === 0 ? 0 : Math.ceil(fileSize / chunkSize);
  const blockCount = chunkCount === 0 ? 0 : Math.ceil(chunkCount / k);
  const lastBlockChunks = blockCount === 0 ? 0 : chunkCount - (blockCount - 1) * k;
  const totalFrames =
    blockCount === 0 ? 0 : (blockCount - 1) * (k + m) + lastBlockChunks + m;
  return {
    fileSize,
    chunkSize,
    k,
    m,
    chunkCount,
    blockCount,
    totalFrames,
    metaEvery: Math.max(1, 2 * fps - 1),
  };
}

/** Real data chunks in block `b`: K for full blocks, K′ for the last. */
export function chunksInBlock(plan: BlockPlan, block: number): number {
  if (block < plan.blockCount - 1) return plan.k;
  return plan.chunkCount - (plan.blockCount - 1) * plan.k;
}

/** Total showings (DATA + PARITY) contributed by block `b` to a cycle. */
export function framesInBlock(plan: BlockPlan, block: number): number {
  return chunksInBlock(plan, block) + plan.m;
}

/**
 * Cycle length S in showings, META showings included.
 *
 * For F ≥ 1: S = F + 1 + ⌊(F−1) / metaEvery⌋ — the leading META plus
 * one insertion per *completed* group of `metaEvery` non-META
 * showings. A group completing exactly at the cycle end gets no
 * insertion: the next cycle's leading META closes it, so META is
 * never doubled at a cycle boundary. For an empty file F = 0 and
 * S = 1 (META only, 01 §5.4).
 */
export function cycleLength(plan: BlockPlan): number {
  const f = plan.totalFrames;
  if (f === 0) return 1;
  return f + 1 + Math.floor((f - 1) / plan.metaEvery);
}

/**
 * The within-block showing order for one (cycle, block): a permutation
 * of the block's default order (02 §4.1), drawn from a PRNG seeded by
 * (cycle, block) only, so the schedule is reproducible — the same
 * (plan, cycle, index) always yields the same entry, in tests and in
 * the engine. `perm[t]` is the default-order position displayed at
 * showing position t within the block.
 */
function blockPermutation(cycle: number, block: number, size: number): number[] {
  const perm: number[] = Array.from({ length: size }, (_, i) => i);
  if (size < 2) return perm;
  // mulberry32 seeded by (cycle, block).
  let state =
    (Math.imul(cycle, 0x9e3779b1) ^ Math.imul(block + 1, 0x85ebca6b)) >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
  };
  for (let i = size - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    const tmp = perm[i];
    perm[i] = perm[j];
    perm[j] = tmp;
  }
  return perm;
}

/**
 * Map a (cycle, showing index) pair to the frame shown there. Cycles
 * are 1-based (cycle 1 is the first pass; values < 1 are treated as
 * 1); the showing index is 0-based and values outside [0, S) are
 * taken mod S.
 *
 * META showings sit at positions 0, metaEvery+1, 2·(metaEvery+1), …
 * of every cycle. Every other position is the next non-META frame in
 * block order, resolved within its block through the (cycle, block)
 * permutation: cycle 1 permutes the block's DATA-then-PARITY default
 * order; cycles ≥ 2 permute the block's extended-parity batch, whose
 * default order is increasing parity index starting from
 * (M + (cycle−2)·(K_b + M)) mod (256 − K), wrapping inside the batch.
 */
export function entryAt(
  plan: BlockPlan,
  cycle: number,
  index: number,
): ScheduleEntry {
  const s = cycleLength(plan);
  const idx = ((index % s) + s) % s;
  if (plan.totalFrames === 0) return { kind: 'meta', block: 0, frame: 0 };

  const period = plan.metaEvery + 1;
  if (idx % period === 0) return { kind: 'meta', block: 0, frame: 0 };

  // 0-based ordinal of this non-META frame within the cycle.
  const n = idx - 1 - Math.floor(idx / period);

  const fullBlockFrames = plan.k + plan.m;
  const fullBlocks = plan.blockCount - 1;
  let block: number;
  let within: number;
  if (n < fullBlocks * fullBlockFrames) {
    block = Math.floor(n / fullBlockFrames);
    within = n % fullBlockFrames;
  } else {
    block = fullBlocks;
    within = n - fullBlocks * fullBlockFrames;
  }

  const kb = chunksInBlock(plan, block);
  const batch = kb + plan.m;
  const c = Math.max(1, Math.floor(cycle));
  // The default-order position this showing displays (01 §7, 02 §4.1).
  const defPos = blockPermutation(c, block, batch)[within];

  if (c === 1) {
    if (defPos < kb) return { kind: 'data', block, frame: defPos };
    return { kind: 'parity', block, frame: defPos - kb };
  }

  // Cycles ≥ 2: extended parity only. The batch's indices are
  // (firstJ + t) mod (256 − K) for t = 0..batch−1 — increasing, with
  // the wrap to 0 inside the batch when the index space runs out.
  const space = 256 - plan.k;
  const firstJ = (plan.m + (c - 2) * batch) % space;
  const j = (firstJ + defPos) % space;
  return { kind: 'parity', block, frame: j };
}

/* ------------------------------------------------------------------ */
/* Tile grouping for multi-frame carriers (02 §4.1)                    */
/* ------------------------------------------------------------------ */

/**
 * One showing for a carrier with `framesPerShowing > 1`: either a
 * META showing (always a single-symbol tile of its own) or a tile
 * grouping `groupSize` consecutive non-META schedule entries.
 * Group tiles always list exactly `groupSize` entries: a short
 * group — possible only at cycle end — is padded by repeating the
 * pass's last non-META frame (its own last entry), a duplicate the
 * receiver dedups (01 §8.2).
 */
export type TileShowing =
  | { kind: 'meta' }
  | { kind: 'tile'; entries: ScheduleEntry[] };

/**
 * Showings per cycle when non-META entries are grouped `groupSize`
 * per tile: the cycle's META showings (unchanged, one tile each)
 * plus one tile per group. For an empty file the cycle is the
 * single META showing, as in `cycleLength`.
 */
export function tileCount(plan: BlockPlan, groupSize: number): number {
  if (plan.totalFrames === 0) return 1;
  const metaShowings = cycleLength(plan) - plan.totalFrames;
  return metaShowings + Math.ceil(plan.totalFrames / groupSize);
}

/** The schedule entry of the `ordinal`-th non-META frame of a cycle. */
function nonMetaEntryAt(
  plan: BlockPlan,
  cycle: number,
  ordinal: number,
): ScheduleEntry {
  // Invert entryAt's META accounting: META showings sit at schedule
  // positions 0, metaEvery+1, 2·(metaEvery+1), …, so the ordinal-th
  // non-META frame sits at position ordinal + 1 + ⌊ordinal/metaEvery⌋.
  const position = ordinal + 1 + Math.floor(ordinal / plan.metaEvery);
  return entryAt(plan, cycle, position);
}

/**
 * Tile index of the g-th non-META group (0-based) within a cycle's
 * tile sequence: the leading META, the g groups before it, and every
 * META showing that precedes it. A META entry preceded by j non-META
 * entries is shown immediately after the group containing the j-th
 * of them — grouping peeks across it (02 §4.1) — so the META entries
 * before group g are exactly those with j ≤ groupSize · g, and the
 * j values are metaEvery, 2·metaEvery, ….
 */
function groupTileIndex(
  plan: BlockPlan,
  groupSize: number,
  g: number,
): number {
  return 1 + g + Math.floor((groupSize * g) / plan.metaEvery);
}

/**
 * The tile shown at `tileIndex` of `cycle` (cycles 1-based as in
 * `entryAt`; the index is taken mod `tileCount`). Pure arithmetic,
 * like `entryAt`: the tile sequence interleaves META tiles with the
 * groups of the non-META sequence in schedule order.
 */
export function tileAt(
  plan: BlockPlan,
  cycle: number,
  tileIndex: number,
  groupSize: number,
): TileShowing {
  const count = tileCount(plan, groupSize);
  const t = ((tileIndex % count) + count) % count;
  if (plan.totalFrames === 0 || t === 0) return { kind: 'meta' };

  const groups = Math.ceil(plan.totalFrames / groupSize);
  // Largest group whose tile index is ≤ t (group tile indices are
  // strictly increasing in g).
  let lo = 0;
  let hi = groups - 1;
  let g = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (groupTileIndex(plan, groupSize, mid) <= t) {
      g = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (groupTileIndex(plan, groupSize, g) !== t) {
    // Not a group tile: tile indices are dense and at most one META
    // falls in each inter-group gap, so t is the META tile shown
    // immediately after group g.
    return { kind: 'meta' };
  }
  const first = g * groupSize;
  const last = Math.min(first + groupSize, plan.totalFrames);
  const entries: ScheduleEntry[] = [];
  for (let ordinal = first; ordinal < last; ordinal++) {
    entries.push(nonMetaEntryAt(plan, cycle, ordinal));
  }
  const pad = entries[entries.length - 1];
  while (entries.length < groupSize) entries.push(pad);
  return { kind: 'tile', entries };
}
