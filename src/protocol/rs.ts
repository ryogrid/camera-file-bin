/**
 * Reed–Solomon erasure coding over GF(2^8), exactly as specified in
 * `01-transfer-format.md` §6:
 *
 * - Field: GF(2^8) with irreducible polynomial 0x11D, generator α = 2,
 *   log/exp table arithmetic.
 * - Encoding is systematic: DATA frame i carries chunk d_i unchanged;
 *   PARITY frame j carries p_j[t] = Σ_i coef[j][i] · d_i[t] where the
 *   coefficients form a **Cauchy matrix**,
 *   coef[j][i] = (x_j ⊕ y_i)⁻¹ with y_i = i and x_j = K + j.
 * - The coefficient rule is defined for every j with K + j ≤ 255:
 *   cycle 1 uses j < M, and later cycles use the extended indices
 *   j ≥ M (§7) via `rsParityForIndex`. A block has at most 256 − K
 *   parity frames in total (indices 0 … 255 − K).
 * - The Cauchy construction is MDS: *every* set of K distinct frames of
 *   a block (DATA and/or PARITY at any valid index, plus the last
 *   block's virtual zero chunks) reconstructs the block. Decoding
 *   solves A · d = c over GF(2^8) by Gaussian elimination (§6.3);
 *   there is no singular-subset case.
 */

// ---------------------------------------------------------------- GF(2^8)

const EXP = new Uint8Array(512)
const LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i++) {
    EXP[i] = x
    LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) {
    EXP[i] = EXP[i - 255]
  }
}

export function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return EXP[LOG[a] + LOG[b]]
}

export function gfInv(a: number): number {
  if (a === 0) throw new RangeError('gfInv(0)')
  return EXP[255 - LOG[a]]
}

export function gfDiv(a: number, b: number): number {
  if (b === 0) throw new RangeError('gfDiv: division by zero')
  if (a === 0) return 0
  return EXP[LOG[a] - LOG[b] + 255]
}

// ------------------------------------------------------- Cauchy coefficients

const coefficientRowCache = new Map<string, Uint8Array>()

/**
 * The Cauchy coefficient row for parity index j at block size k:
 * [ (x_j ⊕ y_0)⁻¹, …, (x_j ⊕ y_{k-1})⁻¹ ] with y_i = i, x_j = k + j.
 * Defined for every j with k + j ≤ 255 (01 §6.2) — cycle 1 uses
 * j < M, extended parity (§7) uses the rest of the range. The row
 * depends only on (k, j), so it is computed once and cached (01 §6.2:
 * once per session for each j used).
 */
export function rsCoefficientRow(k: number, j: number): Uint8Array {
  checkK(k)
  if (!Number.isInteger(j) || j < 0 || k + j > 255) {
    throw new RangeError(
      `rs: parity index j must satisfy 0 <= j and k + j <= 255, got j=${j} for k=${k}`,
    )
  }
  const key = `${k},${j}`
  const cached = coefficientRowCache.get(key)
  if (cached) return cached
  const row = new Uint8Array(k)
  const xj = k + j
  for (let i = 0; i < k; i++) {
    row[i] = gfInv(xj ^ i)
  }
  coefficientRowCache.set(key, row)
  return row
}

/**
 * The first m Cauchy coefficient rows for block size k: row j is
 * `rsCoefficientRow(k, j)`. (Cycle-1 parity uses j < m ≤ 32.)
 */
export function rsCoefficients(k: number, m: number): Uint8Array[] {
  const rows: Uint8Array[] = []
  for (let j = 0; j < m; j++) {
    rows.push(rsCoefficientRow(k, j))
  }
  return rows
}

function checkK(k: number): void {
  if (!Number.isInteger(k) || k < 1 || k > 32) {
    throw new RangeError(`rs: k must be in 1..32, got ${k}`)
  }
}

function checkParams(k: number, m: number): void {
  checkK(k)
  if (!Number.isInteger(m) || m < 0 || m > 32) {
    throw new RangeError(`rs: m must be in 0..32, got ${m}`)
  }
}

// ------------------------------------------------------------------ Encoding

/**
 * The coding length for a block's chunks: the explicit `codingLength`
 * when given, else the longest chunk present. Throws when a chunk is
 * longer than the coding length. Shared by both encode entry points so
 * cycle-1 and extended parity pad identically (01 §5.3).
 */
function resolveCodingLength(
  data: Uint8Array[],
  codingLength: number | undefined,
  who: string,
): number {
  let p = codingLength ?? 0
  if (codingLength === undefined) {
    for (const chunk of data) p = Math.max(p, chunk.length)
  }
  for (const chunk of data) {
    if (chunk.length > p) {
      throw new RangeError(`${who}: chunk longer than coding length`)
    }
  }
  return p
}

/** One parity payload: Σ_i coef[i] · d_i, byte-wise over GF(2^8). */
function parityWithRow(
  data: Uint8Array[],
  coef: Uint8Array,
  p: number,
): Uint8Array {
  const out = new Uint8Array(p)
  for (let i = 0; i < data.length; i++) {
    const c = coef[i]
    if (c === 0) continue
    const chunk = data[i]
    if (c === 1) {
      for (let t = 0; t < chunk.length; t++) out[t] ^= chunk[t]
    } else {
      for (let t = 0; t < chunk.length; t++) {
        if (chunk[t] !== 0) out[t] ^= EXP[LOG[c] + LOG[chunk[t]]]
      }
    }
  }
  return out
}

/**
 * Encode one block: given the block's data chunks, return the m parity
 * chunks (each exactly `codingLength` bytes).
 *
 * `data` holds the real chunks in index order; it may hold fewer than k
 * chunks (the last block), in which case the missing trailing positions
 * are the virtual all-zero chunks of 01 §5.3. Chunks shorter than the
 * coding length are zero-padded on the right for coding purposes only
 * (§5.3). The coding length defaults to the longest chunk present; pass
 * `codingLength` explicitly when the block's true coding length (the
 * profile's P) exceeds every chunk present (possible when the last
 * block holds a single short chunk).
 */
export function rsEncodeBlock(
  data: Uint8Array[],
  k: number,
  m: number,
  codingLength?: number,
): Uint8Array[] {
  checkParams(k, m)
  if (data.length > k) {
    throw new RangeError(`rsEncodeBlock: ${data.length} chunks for k=${k}`)
  }
  const p = resolveCodingLength(data, codingLength, 'rsEncodeBlock')
  const parity: Uint8Array[] = []
  for (let j = 0; j < m; j++) {
    parity.push(parityWithRow(data, rsCoefficientRow(k, j), p))
  }
  return parity
}

/**
 * The single parity payload for an arbitrary parity index j — the
 * streaming encoder for extended parity (01 §7): cycles ≥ 2 generate
 * fresh parity one frame at a time instead of re-encoding a block set.
 *
 * `j` may be any index with 0 ≤ j and k + j ≤ 255 (01 §6.2); for
 * j < m the result is identical to `rsEncodeBlock(data, k, m)[j]`.
 * `data` and `codingLength` follow the same rules as `rsEncodeBlock`
 * (fewer than k chunks = the last block's virtual zeros; short chunks
 * zero-padded for coding only). The output is a pure function of
 * (data, k, j): the same index over the same block always regenerates
 * the byte-identical frame, which is what the index-space wrap of
 * 01 §7 relies on. Cost is k·P multiply-adds (01 §6.4).
 */
export function rsParityForIndex(
  data: Uint8Array[],
  k: number,
  j: number,
  codingLength?: number,
): Uint8Array {
  checkK(k)
  if (data.length > k) {
    throw new RangeError(`rsParityForIndex: ${data.length} chunks for k=${k}`)
  }
  const p = resolveCodingLength(data, codingLength, 'rsParityForIndex')
  return parityWithRow(data, rsCoefficientRow(k, j), p)
}

// ------------------------------------------------------------------ Decoding

/**
 * Reconstruct a block's k data chunks (each exactly the coding length,
 * zero-padded form of 01 §5.3) from the frames received for it.
 *
 * `shards` is indexed by frame identity, not by arrival order: slots
 * 0..k−1 are DATA frames by chunk index, and slot k + j is the PARITY
 * frame with parity index j — for *any* j, cycle-1 (j < M) or extended
 * (j ≥ M, up to 255 − k; 01 §§6.2, 7). A slot is the frame's payload,
 * or null if the frame was not received. `m` is the number of parity
 * slots the array provides (one past the largest parity index the
 * caller may supply); it is a slot count, not META's M, and may range
 * up to 256 − k. The last block's virtual chunks are passed as
 * explicit all-zero payloads of the coding length at their DATA
 * indices (01 §5.3) — they count as received.
 *
 * Returns the k data chunks, or null when fewer than k distinct frames
 * are present or the payloads are length-inconsistent. Never throws on
 * erasure patterns; throws RangeError only on invalid (k, m) or a
 * shards array longer than k + m.
 */
export function rsReconstruct(
  shards: (Uint8Array | null)[],
  k: number,
  m: number,
): Uint8Array[] | null {
  checkK(k)
  if (!Number.isInteger(m) || m < 0 || m > 256 - k) {
    throw new RangeError(
      `rsReconstruct: parity slot count must be in 0..${256 - k} for k=${k}, got ${m}`,
    )
  }
  if (shards.length > k + m) {
    throw new RangeError(
      `rsReconstruct: ${shards.length} shard slots for k+m=${k + m}`,
    )
  }
  const slots: (Uint8Array | null)[] = shards.slice()
  while (slots.length < k + m) slots.push(null)

  // Coding length: parity payloads are always exactly P (01 §4.3); if
  // no parity frame is present, P is the longest DATA payload present.
  let p = -1
  for (let j = 0; j < m; j++) {
    const shard = slots[k + j]
    if (shard) {
      if (p === -1) p = shard.length
      else if (shard.length !== p) return null
    }
  }
  if (p === -1) {
    p = 0
    for (let i = 0; i < k; i++) {
      const shard = slots[i]
      if (shard) p = Math.max(p, shard.length)
    }
  }
  for (let i = 0; i < k; i++) {
    const shard = slots[i]
    if (shard && shard.length > p) return null
  }

  // Select k distinct frames, DATA preferred (01 §6.3 step 1).
  const selected: number[] = []
  for (let i = 0; i < k && selected.length < k; i++) {
    if (slots[i]) selected.push(i)
  }
  for (let j = 0; j < m && selected.length < k; j++) {
    if (slots[k + j]) selected.push(k + j)
  }
  if (selected.length < k) return null

  // Build A (rows of G for the selected frames) and invert it over
  // GF(2^8) by Gauss–Jordan elimination. The MDS property (§6.2)
  // guarantees a pivot exists at every step. A PARITY slot's row is
  // the Cauchy row of its index (slot k + j ↔ parity index j), at any
  // valid index — cycle-1 and extended parity are the same algebra.
  const a: Uint8Array[] = []
  const inv: Uint8Array[] = []
  for (let r = 0; r < k; r++) {
    const frameIndex = selected[r]
    const row = new Uint8Array(k)
    if (frameIndex < k) {
      row[frameIndex] = 1
    } else {
      row.set(rsCoefficientRow(k, frameIndex - k))
    }
    a.push(row)
    const invRow = new Uint8Array(k)
    invRow[r] = 1
    inv.push(invRow)
  }
  for (let col = 0; col < k; col++) {
    let pivot = -1
    for (let r = col; r < k; r++) {
      if (a[r][col] !== 0) {
        pivot = r
        break
      }
    }
    if (pivot === -1) return null // unreachable for distinct valid frames
    if (pivot !== col) {
      const tmpA = a[col]
      a[col] = a[pivot]
      a[pivot] = tmpA
      const tmpI = inv[col]
      inv[col] = inv[pivot]
      inv[pivot] = tmpI
    }
    const pivotValue = a[col][col]
    if (pivotValue !== 1) {
      const scale = gfInv(pivotValue)
      for (let c = 0; c < k; c++) {
        a[col][c] = gfMul(a[col][c], scale)
        inv[col][c] = gfMul(inv[col][c], scale)
      }
    }
    for (let r = 0; r < k; r++) {
      if (r === col) continue
      const factor = a[r][col]
      if (factor === 0) continue
      for (let c = 0; c < k; c++) {
        a[r][c] ^= gfMul(factor, a[col][c])
        inv[r][c] ^= gfMul(factor, inv[col][c])
      }
    }
  }

  // Apply A⁻¹: data chunk i = Σ_row inv[i][row] · payload_row.
  const result: Uint8Array[] = []
  for (let i = 0; i < k; i++) {
    const present = slots[i]
    if (present && present.length === p) {
      // Already-held DATA chunk: identical by construction (§6.3).
      result.push(present.slice())
      continue
    }
    const out = new Uint8Array(p)
    for (let r = 0; r < k; r++) {
      const c = inv[i][r]
      if (c === 0) continue
      const payload = slots[selected[r]] as Uint8Array
      if (c === 1) {
        for (let t = 0; t < payload.length; t++) out[t] ^= payload[t]
      } else {
        for (let t = 0; t < payload.length; t++) {
          if (payload[t] !== 0) out[t] ^= EXP[LOG[c] + LOG[payload[t]]]
        }
      }
    }
    result.push(out)
  }
  return result
}
