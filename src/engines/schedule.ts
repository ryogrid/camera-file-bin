/**
 * Frame schedule — pure cycle construction for the sender (02 §4).
 *
 * One cycle is the complete ordered sequence of frame showings after
 * which every frame of every block has been displayed once:
 *
 *   1. META first (every cycle starts with a META showing).
 *   2. Blocks in ascending order; within a block, DATA frames first
 *      (only the last block's K′ real chunks), then PARITY frames.
 *   3. META interleaved on a time rule (01 §7): whenever at least 2 s
 *      of display time have elapsed since a META was last shown, the
 *      next frame shown is META. Expressed as a count, there are
 *      `metaEvery = 2·fps − 1` non-META showings between META showings,
 *      so the next META appears at most 2 s after the previous one
 *      under any reading of the interval.
 *
 * The schedule is a pure index→frame mapping, never a materialised
 * list: a 64 MiB file at the Reliable profile has ≈201 K showings per
 * cycle, so `entryAt` computes each showing arithmetically in O(1).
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
  /** Frame index within the block (DATA chunk index or PARITY index); 0 for META. */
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
 * Map a showing index within a cycle (0-based; values outside
 * [0, S) are taken mod S) to the frame shown there.
 *
 * META showings sit at positions 0, metaEvery+1, 2·(metaEvery+1), …
 * of the cycle. Every other position is the next non-META frame in
 * block order.
 */
export function entryAt(plan: BlockPlan, index: number): ScheduleEntry {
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
  if (within < kb) return { kind: 'data', block, frame: within };
  return { kind: 'parity', block, frame: within - kb };
}
