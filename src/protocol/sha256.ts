/**
 * SHA-256 (FIPS 180-4).
 *
 * Two forms, per `05-implementation-plan.md` §2.1:
 *
 * - `Sha256Stream` — a compact pure-TS incremental implementation. The
 *   sender hashes a streamed file, which WebCrypto cannot do:
 *   `crypto.subtle.digest` is one-shot with no incremental API, and a
 *   "streaming façade" over it could only buffer the entire input.
 * - `sha256Hex` — one-shot via WebCrypto where available (the receiver
 *   verifies the assembled file this way, per `03` §7.4), falling back
 *   to the pure-TS implementation where WebCrypto is absent.
 */

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n))
}

/** Incremental SHA-256. `digest*` finalises the instance. */
export class Sha256Stream {
  private state = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
    0x1f83d9ab, 0x5be0cd19,
  ])
  private buffer = new Uint8Array(64)
  private bufferLength = 0
  /** Total bytes fed so far (before padding). */
  private totalLength = 0
  private finalized = false
  private w = new Uint32Array(64)

  update(chunk: Uint8Array): void {
    if (this.finalized) {
      throw new Error('Sha256Stream: update() after digest()')
    }
    this.totalLength += chunk.length
    let offset = 0
    if (this.bufferLength > 0) {
      const take = Math.min(64 - this.bufferLength, chunk.length)
      this.buffer.set(chunk.subarray(0, take), this.bufferLength)
      this.bufferLength += take
      offset += take
      if (this.bufferLength === 64) {
        this.processBlock(this.buffer, 0)
        this.bufferLength = 0
      }
    }
    while (offset + 64 <= chunk.length) {
      this.processBlock(chunk, offset)
      offset += 64
    }
    if (offset < chunk.length) {
      this.buffer.set(chunk.subarray(offset), 0)
      this.bufferLength = chunk.length - offset
    }
  }

  private processBlock(block: Uint8Array, offset: number): void {
    const w = this.w
    for (let t = 0; t < 16; t++) {
      const i = offset + t * 4
      w[t] =
        ((block[i] << 24) | (block[i + 1] << 16) | (block[i + 2] << 8) |
          block[i + 3]) >>>
        0
    }
    for (let t = 16; t < 64; t++) {
      const s0 = rotr(w[t - 15], 7) ^ rotr(w[t - 15], 18) ^ (w[t - 15] >>> 3)
      const s1 = rotr(w[t - 2], 17) ^ rotr(w[t - 2], 19) ^ (w[t - 2] >>> 10)
      w[t] = (w[t - 16] + s0 + w[t - 7] + s1) >>> 0
    }
    let [a, b, c, d, e, f, g, h] = this.state
    for (let t = 0; t < 64; t++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + s1 + ch + K[t] + w[t]) >>> 0
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (s0 + maj) >>> 0
      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }
    const s = this.state
    s[0] = (s[0] + a) >>> 0
    s[1] = (s[1] + b) >>> 0
    s[2] = (s[2] + c) >>> 0
    s[3] = (s[3] + d) >>> 0
    s[4] = (s[4] + e) >>> 0
    s[5] = (s[5] + f) >>> 0
    s[6] = (s[6] + g) >>> 0
    s[7] = (s[7] + h) >>> 0
  }

  /** Finalise and return the 32-byte digest. */
  digest(): Uint8Array {
    if (this.finalized) {
      throw new Error('Sha256Stream: digest() called twice')
    }
    this.finalized = true
    const bitLength = this.totalLength * 8
    // Padding: 0x80, zeros, then the 64-bit big-endian bit length.
    const padLength = ((56 - ((this.totalLength + 1) % 64)) + 64) % 64 + 1
    const padding = new Uint8Array(padLength + 8)
    padding[0] = 0x80
    const view = new DataView(padding.buffer)
    view.setUint32(padLength, Math.floor(bitLength / 0x100000000))
    view.setUint32(padLength + 4, bitLength >>> 0)
    // Feed padding through the block machinery without touching totals.
    let offset = 0
    while (offset < padding.length) {
      const take = Math.min(64 - this.bufferLength, padding.length - offset)
      this.buffer.set(padding.subarray(offset, offset + take), this.bufferLength)
      this.bufferLength += take
      offset += take
      if (this.bufferLength === 64) {
        this.processBlock(this.buffer, 0)
        this.bufferLength = 0
      }
    }
    const out = new Uint8Array(32)
    const outView = new DataView(out.buffer)
    for (let i = 0; i < 8; i++) {
      outView.setUint32(i * 4, this.state[i])
    }
    return out
  }

  /** Finalise and return the digest as lowercase hex. */
  digestHex(): string {
    return bytesToHex(this.digest())
  }
}

export function bytesToHex(bytes: Uint8Array): string {
  let hex = ''
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0')
  }
  return hex
}

/** One-shot SHA-256 (pure TS) of `data` as raw bytes. */
export function sha256(data: Uint8Array): Uint8Array {
  const stream = new Sha256Stream()
  stream.update(data)
  return stream.digest()
}

/**
 * One-shot SHA-256 of `data` as lowercase hex, via WebCrypto where
 * available (receiver-side verification), else the pure-TS form.
 */
export async function sha256Hex(data: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle
  if (subtle) {
    // Copy so the buffer is a plain ArrayBuffer (BufferSource typing).
    const digest = await subtle.digest('SHA-256', new Uint8Array(data))
    return bytesToHex(new Uint8Array(digest))
  }
  const stream = new Sha256Stream()
  stream.update(data)
  return stream.digestHex()
}
