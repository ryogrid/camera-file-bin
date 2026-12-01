import { describe, expect, it } from 'vitest'
import {
  FrameType,
  PROFILES,
  blockCountFor,
  checkFrameAgainstMeta,
  decodeFrame,
  encodeData,
  encodeMeta,
  encodeParity,
  encodeStatus,
  isFrameError,
  segmentFile,
  truncateUtf8,
  type FrameError,
  type MetaInfo,
} from './format'
import { crc32 } from './crc32'
import { sha256 } from './sha256'
import { mulberry32, randomBytes } from './testUtils'

const SESSION = 0xdeadbeef

function makeMeta(overrides: Partial<MetaInfo> = {}): MetaInfo {
  const fileSize = overrides.fileSize ?? 10_000
  const p = overrides.chunkPayloadSize ?? PROFILES.balanced.payloadSize
  const k = overrides.k ?? PROFILES.balanced.k
  return {
    fileSize,
    chunkPayloadSize: p,
    k,
    m: overrides.m ?? PROFILES.balanced.m,
    blockCount: overrides.blockCount ?? blockCountFor(fileSize, p, k),
    sha256: overrides.sha256 ?? sha256(new Uint8Array(fileSize)),
    fileName: overrides.fileName ?? 'photo.jpg',
    mimeType: overrides.mimeType ?? 'image/jpeg',
  }
}

function mustFrame(bytes: Uint8Array) {
  const decoded = decodeFrame(bytes)
  if (isFrameError(decoded)) throw new Error(`expected a frame, got ${decoded.reason}`)
  return decoded
}

function expectError(bytes: Uint8Array): FrameError {
  const result = decodeFrame(bytes)
  expect(isFrameError(result)).toBe(true)
  return result as FrameError
}

/** Recompute and re-attach the CRC after mutating a frame's bytes. */
function refixCrc(frame: Uint8Array): Uint8Array {
  const out = frame.slice()
  const crc = crc32(out.subarray(0, out.length - 4))
  new DataView(out.buffer).setUint32(out.length - 4, crc, true)
  return out
}

describe('META frames', () => {
  it('round-trips with full field fidelity', () => {
    const meta = makeMeta()
    const frame = encodeMeta(SESSION, meta)
    expect(frame.length).toBe(61 + 9 + 10) // 61 + len("photo.jpg") + len("image/jpeg")
    const decoded = decodeFrame(frame)
    expect(isFrameError(decoded)).toBe(false)
    if (isFrameError(decoded) || decoded.type !== FrameType.Meta) throw new Error('unreachable')
    expect(decoded.sessionId).toBe(SESSION)
    expect(decoded.meta.fileSize).toBe(meta.fileSize)
    expect(decoded.meta.chunkPayloadSize).toBe(meta.chunkPayloadSize)
    expect(decoded.meta.k).toBe(meta.k)
    expect(decoded.meta.m).toBe(meta.m)
    expect(decoded.meta.blockCount).toBe(meta.blockCount)
    expect(decoded.meta.sha256).toEqual(meta.sha256)
    expect(decoded.meta.fileName).toBe('photo.jpg')
    expect(decoded.meta.mimeType).toBe('image/jpeg')
  })

  it('round-trips an empty file (B = 0) and an empty MIME type', () => {
    const meta = makeMeta({ fileSize: 0, mimeType: '', fileName: 'a' })
    expect(meta.blockCount).toBe(0)
    const decoded = decodeFrame(encodeMeta(SESSION, meta))
    if (isFrameError(decoded) || decoded.type !== FrameType.Meta) throw new Error('unreachable')
    expect(decoded.meta.fileSize).toBe(0)
    expect(decoded.meta.mimeType).toBe('')
  })

  it('strips path components from the file name', () => {
    const decoded = decodeFrame(
      encodeMeta(SESSION, makeMeta({ fileName: '/home/user/dir/pic.png' })),
    )
    if (isFrameError(decoded) || decoded.type !== FrameType.Meta) throw new Error('unreachable')
    expect(decoded.meta.fileName).toBe('pic.png')
    const decoded2 = decodeFrame(
      encodeMeta(SESSION, makeMeta({ fileName: 'C:\\Users\\x\\pic.png' })),
    )
    if (isFrameError(decoded2) || decoded2.type !== FrameType.Meta) throw new Error('unreachable')
    expect(decoded2.meta.fileName).toBe('pic.png')
  })

  it('truncates names over 255 UTF-8 bytes at a character boundary', () => {
    const longName = 'a'.repeat(300) + '.txt'
    const decoded = decodeFrame(encodeMeta(SESSION, makeMeta({ fileName: longName })))
    if (isFrameError(decoded) || decoded.type !== FrameType.Meta) throw new Error('unreachable')
    expect(new TextEncoder().encode(decoded.meta.fileName).length).toBe(255)
    expect(decoded.meta.fileName).toBe('a'.repeat(255))

    // A multibyte character straddling the boundary is dropped whole.
    const straddle = 'a'.repeat(254) + 'é' + 'b'.repeat(10) // é is 2 bytes
    const decoded2 = decodeFrame(encodeMeta(SESSION, makeMeta({ fileName: straddle })))
    if (isFrameError(decoded2) || decoded2.type !== FrameType.Meta) throw new Error('unreachable')
    expect(decoded2.meta.fileName).toBe('a'.repeat(254))
  })

  it('truncateUtf8 never splits a multibyte character', () => {
    expect(truncateUtf8('ééé', 3)).toBe('é')
    expect(truncateUtf8('ééé', 4)).toBe('éé')
    expect(truncateUtf8('abc', 10)).toBe('abc')
    expect(truncateUtf8('a€b', 3)).toBe('a') // € is 3 bytes; only 'a' fits whole
  })

  it('encode rejects a blockCount that disagrees with §5', () => {
    expect(() => encodeMeta(SESSION, makeMeta({ blockCount: 99 }))).toThrow(RangeError)
  })

  it('decode rejects a META whose block count disagrees with §5', () => {
    const frame = encodeMeta(SESSION, makeMeta())
    const tampered = frame.slice()
    new DataView(tampered.buffer).setUint32(7 + 12, 7, true) // blockCount field
    const result = expectError(refixCrc(tampered))
    expect(result.reason).toBe('invalid-meta')
  })

  it('decode rejects a META with K = 0', () => {
    const frame = encodeMeta(SESSION, makeMeta())
    const tampered = frame.slice()
    tampered[7 + 10] = 0 // K field
    const result = expectError(refixCrc(tampered))
    expect(result.reason).toBe('invalid-meta')
  })
})

describe('DATA and PARITY frames', () => {
  it('round-trips at boundary payload sizes 0, 1, and the profile maxima', () => {
    const rand = mulberry32(1234)
    for (const size of [0, 1, 500, 800, 1200]) {
      const payload = randomBytes(rand, size)
      const dataFrame = decodeFrame(encodeData(SESSION, 3, 17, payload))
      if (isFrameError(dataFrame) || dataFrame.type !== FrameType.Data) {
        throw new Error('unreachable')
      }
      expect(dataFrame.sessionId).toBe(SESSION)
      expect(dataFrame.blockIndex).toBe(3)
      expect(dataFrame.frameIndex).toBe(17)
      expect(dataFrame.payload).toEqual(payload)

      const parityFrame = decodeFrame(encodeParity(SESSION, 9, 5, payload))
      if (isFrameError(parityFrame) || parityFrame.type !== FrameType.Parity) {
        throw new Error('unreachable')
      }
      expect(parityFrame.blockIndex).toBe(9)
      expect(parityFrame.parityIndex).toBe(5)
      expect(parityFrame.payload).toEqual(payload)
    }
  })

  it('frame length is 17 + payload (§4.2)', () => {
    expect(encodeData(SESSION, 0, 0, new Uint8Array(800)).length).toBe(817)
    expect(encodeParity(SESSION, 0, 0, new Uint8Array(1200)).length).toBe(1217)
  })

  it('decoded payloads are copies, not views of the input buffer', () => {
    const payload = new Uint8Array([1, 2, 3])
    const frame = encodeData(SESSION, 0, 0, payload)
    const decoded = decodeFrame(frame)
    if (isFrameError(decoded) || decoded.type !== FrameType.Data) throw new Error('unreachable')
    frame[13] = 99
    expect(decoded.payload).toEqual(payload)
  })

  it('checkFrameAgainstMeta enforces §5.3 payload lengths and ranges', () => {
    const meta = makeMeta() // 10,000 B, P=800, K=32 → 13 chunks, 1 block, last chunk 400 B
    const good = mustFrame(encodeData(SESSION, 0, 0, new Uint8Array(800)))
    const goodLast = mustFrame(encodeData(SESSION, 0, 12, new Uint8Array(400)))
    const badLength = mustFrame(encodeData(SESSION, 0, 12, new Uint8Array(800)))
    const badBlock = mustFrame(encodeData(SESSION, 1, 0, new Uint8Array(800)))
    const goodParity = mustFrame(encodeParity(SESSION, 0, 7, new Uint8Array(800)))
    expect(checkFrameAgainstMeta(meta, good)).toBeNull()
    expect(checkFrameAgainstMeta(meta, goodLast)).toBeNull()
    expect(checkFrameAgainstMeta(meta, badLength)).toMatch(/length/)
    expect(checkFrameAgainstMeta(meta, badBlock)).toMatch(/block/)
    expect(checkFrameAgainstMeta(meta, goodParity)).toBeNull()
  })

  it('checkFrameAgainstMeta bounds PARITY by 255 − K, not by M (amended §8.2)', () => {
    const meta = makeMeta() // K = 32, M = 8 → index space 0..223
    // Index == M is extended parity (cycles ≥ 2), not an error.
    const extended = mustFrame(encodeParity(SESSION, 0, 8, new Uint8Array(800)))
    expect(checkFrameAgainstMeta(meta, extended)).toBeNull()
    // The top of the Cauchy index space is valid.
    const maxIndex = mustFrame(encodeParity(SESSION, 0, 255 - 32, new Uint8Array(800)))
    expect(checkFrameAgainstMeta(meta, maxIndex)).toBeNull()
    // One past it is out of range.
    const badParity = mustFrame(encodeParity(SESSION, 0, 256 - 32, new Uint8Array(800)))
    expect(checkFrameAgainstMeta(meta, badParity)).toMatch(/parity/)
    // The bound follows K, not the profile: K = 16 → space 0..239.
    const meta16 = makeMeta({ k: PROFILES.reliable.k, m: PROFILES.reliable.m })
    const at239 = mustFrame(encodeParity(SESSION, 0, 239, new Uint8Array(800)))
    const at240 = mustFrame(encodeParity(SESSION, 0, 240, new Uint8Array(800)))
    expect(checkFrameAgainstMeta(meta16, at239)).toBeNull()
    expect(checkFrameAgainstMeta(meta16, at240)).toMatch(/parity/)
  })
})

describe('STATUS frames', () => {
  it('round-trips the block bitmap', () => {
    const bitmap = new Uint8Array([0b101, 0b10000001])
    const decoded = decodeFrame(encodeStatus(SESSION, 13, bitmap))
    if (isFrameError(decoded) || decoded.type !== FrameType.Status) {
      throw new Error('unreachable')
    }
    expect(decoded.blockCount).toBe(13)
    expect(decoded.blockBitmap).toEqual(bitmap)
  })

  it('encode rejects a bitmap of the wrong length', () => {
    expect(() => encodeStatus(SESSION, 13, new Uint8Array(1))).toThrow(RangeError)
  })
})

describe('decodeFrame rejection paths (never throws)', () => {
  it('rejects a truncated frame', () => {
    const frame = encodeData(SESSION, 0, 0, new Uint8Array([1, 2, 3]))
    expect(expectError(frame.subarray(0, 10)).reason).toBe('too-short')
    expect(expectError(frame.subarray(0, 14)).reason).toBe('crc-mismatch')
    expect(expectError(new Uint8Array(0)).reason).toBe('too-short')
  })

  it('rejects bad magic', () => {
    const frame = encodeData(SESSION, 0, 0, new Uint8Array([1]))
    const tampered = frame.slice()
    tampered[0] = 0x00
    expect(expectError(tampered).reason).toBe('bad-magic')
  })

  it('rejects a bad version nibble', () => {
    const frame = encodeData(SESSION, 0, 0, new Uint8Array([1]))
    const tampered = frame.slice()
    tampered[2] = 0x22 // version 2, type DATA
    expect(expectError(refixCrc(tampered)).reason).toBe('unsupported-version')
  })

  it('rejects a CRC mismatch — a same-length corrupted payload dies here', () => {
    const rand = mulberry32(77)
    const frame = encodeData(SESSION, 2, 3, randomBytes(rand, 800))
    const corrupted = frame.slice()
    corrupted[20] ^= 0xff // flip a payload byte, keep the length
    expect(expectError(corrupted).reason).toBe('crc-mismatch')
  })

  it('ignores reserved frame types (valid envelope, §3.4 rule 4)', () => {
    const frame = encodeData(SESSION, 0, 0, new Uint8Array([9, 9]))
    const reserved = frame.slice()
    reserved[2] = 0x17 // version 1, type 7 (reserved)
    const decoded = decodeFrame(refixCrc(reserved))
    if (isFrameError(decoded) || decoded.type !== 'reserved') throw new Error('unreachable')
    expect(decoded.typeNibble).toBe(7)
    expect(decoded.sessionId).toBe(SESSION)
  })

  it('never throws on arbitrary garbage', () => {
    const rand = mulberry32(0x6a7ba6e)
    for (let i = 0; i < 200; i++) {
      const junk = randomBytes(rand, Math.floor(rand() * 64))
      expect(() => decodeFrame(junk)).not.toThrow()
      expect(isFrameError(decodeFrame(junk))).toBe(true)
    }
  })
})

describe('segmentation helpers (§5)', () => {
  it('matches the §10 worked example', () => {
    // 10,000-byte file, Balanced (P=800, K=32): C=13, B=1, K′=13, last chunk 400.
    const seg = segmentFile(10_000, 800, 32)
    expect(seg).toEqual({
      chunkCount: 13,
      blockCount: 1,
      lastBlockChunks: 13,
      lastChunkLength: 400,
    })
  })

  it('handles exact multiples and empty files', () => {
    expect(segmentFile(25_600, 800, 32)).toEqual({
      chunkCount: 32,
      blockCount: 1,
      lastBlockChunks: 32,
      lastChunkLength: 800,
    })
    expect(segmentFile(0, 800, 32)).toEqual({
      chunkCount: 0,
      blockCount: 0,
      lastBlockChunks: 0,
      lastChunkLength: 0,
    })
    expect(segmentFile(1, 500, 16)).toEqual({
      chunkCount: 1,
      blockCount: 1,
      lastBlockChunks: 1,
      lastChunkLength: 1,
    })
  })
})
