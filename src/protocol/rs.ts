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
 * - The Cauchy construction is MDS: *every* set of K distinct frames of
 *   a block (DATA and/or PARITY, plus the last block's virtual zero
 *   chunks) reconstructs the block. Decoding solves A · d = c over
 *   GF(2^8) by Gaussian elimination (§6.3); there is no singular-subset
 *   case.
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

const coefficientCache = new Map<string, Uint8Array[]>()

/**
 * The Cauchy coefficient rows for (k, m): row j is
 * [ (x_j ⊕ y_0)⁻¹, …, (x_j ⊕ y_{k-1})⁻¹ ] with y_i = i, x_j = k + j.
 * Coefficients depend only on (k, m), so they are computed once and
 * cached (01 §6.2: once per session).
 */
export function rsCoefficients(k: number, m: number): Uint8Array[] {
  const key = `${k},${m}`
  const cached = coefficientCache.get(key)
  if (cached) return cached
  const rows: Uint8Array[] = []
  for (let j = 0; j < m; j++) {
    const row = new Uint8Array(k)
    const xj = k + j
    for (let i = 0; i < k; i++) {
      row[i] = gfInv(xj ^ i)
    }
    rows.push(row)
  }
  coefficientCache.set(key, rows)
  return rows
}

function checkParams(k: number, m: number): void {
  if (!Number.isInteger(k) || k < 1 || k > 32) {
    throw new RangeError(`rs: k must be in 1..32, got ${k}`)
  }
  if (!Number.isInteger(m) || m < 0 || m > 32) {
    throw new RangeError(`rs: m must be in 0..32, got ${m}`)
  }
}

// ------------------------------------------------------------------ Encoding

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
  let p = codingLength ?? 0
  if (codingLength === undefined) {
    for (const chunk of data) p = Math.max(p, chunk.length)
  }
  for (const chunk of data) {
    if (chunk.length > p) {
      throw new RangeError('rsEncodeBlock: chunk longer than coding length')
    }
  }
  const coefficients = rsCoefficients(k, m)
  const parity: Uint8Array[] = []
  for (let j = 0; j < m; j++) {
    const out = new Uint8Array(p)
    const coef = coefficients[j]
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
    parity.push(out)
  }
  return parity
}

// ------------------------------------------------------------------ Decoding

/**
 * Reconstruct a block's k data chunks (each exactly the coding length,
 * zero-padded form of 01 §5.3) from the frames received for it.
 *
 * `shards` has one slot per frame of the block: indices 0..k−1 are DATA
 * frames, indices k..k+m−1 are PARITY frames; a slot is the frame's
 * payload, or null if the frame was not received. The last block's
 * virtual chunks are passed as explicit all-zero payloads of the coding
 * length at their DATA indices (01 §5.3) — they count as received.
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
  checkParams(k, m)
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
  // guarantees a pivot exists at every step.
  const coefficients = rsCoefficients(k, m)
  const a: Uint8Array[] = []
  const inv: Uint8Array[] = []
  for (let r = 0; r < k; r++) {
    const frameIndex = selected[r]
    const row = new Uint8Array(k)
    if (frameIndex < k) {
      row[frameIndex] = 1
    } else {
      row.set(coefficients[frameIndex - k])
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
