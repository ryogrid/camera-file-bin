/**
 * The wire format of `01-transfer-format.md`: frame envelope (§3),
 * META / DATA / PARITY / STATUS bodies (§4), segmentation (§5), and the
 * speed-profile table (§9.1) as the single source of truth shared by
 * the engines and the UI.
 *
 * `decodeFrame` never throws: any byte string that fails validation is
 * reported as a `FrameError` and MUST be treated as an erasure (§3.4).
 * The `encode*` functions validate their inputs and throw RangeError on
 * programmer error.
 */

import { crc32 } from './crc32'

// ------------------------------------------------------------------ Profiles

export type ProfileId = 'reliable' | 'balanced' | 'fast'

export interface Profile {
  id: ProfileId
  /** Chunk payload size P: payload bytes per DATA frame. */
  payloadSize: number
  /** DATA frames per block. */
  k: number
  /** PARITY frames per block. */
  m: number
  /** Sender frame rate. */
  fps: number
  /** Error-correction level of the QR carrier for this profile (§9.1). */
  qrEcLevel: 'L' | 'M' | 'Q' | 'H'
}

/** Speed profiles, `01-transfer-format.md` §9.1. */
export const PROFILES: Record<ProfileId, Profile> = {
  reliable: { id: 'reliable', payloadSize: 500, k: 16, m: 8, fps: 6, qrEcLevel: 'Q' },
  balanced: { id: 'balanced', payloadSize: 800, k: 32, m: 8, fps: 8, qrEcLevel: 'M' },
  fast: { id: 'fast', payloadSize: 1200, k: 32, m: 4, fps: 12, qrEcLevel: 'L' },
}

export const DEFAULT_PROFILE_ID: ProfileId = 'balanced'

/**
 * In-memory file-size hard cap: 64 MiB (owned by `02-sender-design.md`
 * §2.3; enforced by the sender at intake). An implementation limit, not
 * a format limit — META's fileSize field is uint64.
 */
export const MAX_FILE_SIZE = 64 * 1024 * 1024

// ------------------------------------------------------------------ Envelope

/** Frame format version (byte 2, high nibble). */
export const FRAME_VERSION = 1

/** Magic bytes 0x43 0x46 ("CF") at frame offsets 0–1. */
export const MAGIC_0 = 0x43
export const MAGIC_1 = 0x46

/** Common prefix length: magic (2) + version|type (1) + session ID (4). */
export const PREFIX_LENGTH = 7
/** CRC-32 trailer length. */
export const CRC_LENGTH = 4
/** DATA/PARITY body header length: block index (4) + frame index (2). */
export const BLOCK_HEADER_LENGTH = 6
/** Total overhead of a DATA or PARITY frame: 7 + 6 + 4 = 17 (§4.2). */
export const FRAME_OVERHEAD = PREFIX_LENGTH + BLOCK_HEADER_LENGTH + CRC_LENGTH

export const FrameType = {
  Meta: 1,
  Data: 2,
  Parity: 3,
  Status: 4,
} as const

// --------------------------------------------------------------------- Types

/** META body content (§4.1), without the envelope. */
export interface MetaInfo {
  /** Total size of the file in bytes. */
  fileSize: number
  /** Payload bytes per DATA frame (P). */
  chunkPayloadSize: number
  /** DATA frames per block, 1..32. */
  k: number
  /** PARITY frames per block, 0..32. */
  m: number
  /** Number of blocks (B); must equal the value derived in §5. */
  blockCount: number
  /** SHA-256 of the entire file, raw 32 bytes. */
  sha256: Uint8Array
  /** File name (display string; path components are stripped). */
  fileName: string
  /** MIME type (display string; may be empty). */
  mimeType: string
}

export interface MetaFrame {
  type: typeof FrameType.Meta
  sessionId: number
  meta: MetaInfo
}

export interface DataFrame {
  type: typeof FrameType.Data
  sessionId: number
  blockIndex: number
  frameIndex: number
  payload: Uint8Array
}

export interface ParityFrame {
  type: typeof FrameType.Parity
  sessionId: number
  blockIndex: number
  parityIndex: number
  payload: Uint8Array
}

export interface StatusFrame {
  type: typeof FrameType.Status
  sessionId: number
  /** Block count of the reported session; must equal its B (§4.4). */
  blockCount: number
  /** ceil(blockCount / 8) bytes, LSB-first per byte. */
  blockBitmap: Uint8Array
}

/** A frame with a reserved type nibble: valid envelope, to be ignored (§3.2). */
export interface ReservedFrame {
  type: 'reserved'
  typeNibble: number
  sessionId: number
  body: Uint8Array
}

export type Frame = MetaFrame | DataFrame | ParityFrame | StatusFrame | ReservedFrame

/** A byte string that failed validation; treat as an erasure (§3.4). */
export interface FrameError {
  type: 'error'
  reason:
    | 'too-short'
    | 'bad-magic'
    | 'crc-mismatch'
    | 'unsupported-version'
    | 'malformed-body'
    | 'invalid-meta'
  message: string
}

export type DecodeResult = Frame | FrameError

export function isFrameError(result: DecodeResult): result is FrameError {
  return result.type === 'error'
}

function frameError(reason: FrameError['reason'], message: string): FrameError {
  return { type: 'error', reason, message }
}

// --------------------------------------------------------------- Segmentation

/** Number of chunks C = ceil(fileSize / P); C = 0 iff fileSize = 0 (§5.1). */
export function chunkCountFor(fileSize: number, payloadSize: number): number {
  if (fileSize <= 0) return 0
  return Math.ceil(fileSize / payloadSize)
}

/** Number of blocks B = ceil(C / K); B = 0 iff C = 0 (§5.2). */
export function blockCountFor(fileSize: number, payloadSize: number, k: number): number {
  const c = chunkCountFor(fileSize, payloadSize)
  if (c === 0) return 0
  return Math.ceil(c / k)
}

/**
 * K′: the number of real chunks in the last block,
 * C − (B−1)·K, with 1 ≤ K′ ≤ K. 0 when the file is empty (§5.2).
 */
export function lastBlockChunkCount(
  fileSize: number,
  payloadSize: number,
  k: number,
): number {
  const c = chunkCountFor(fileSize, payloadSize)
  if (c === 0) return 0
  const b = Math.ceil(c / k)
  return c - (b - 1) * k
}

/** Length of the file's last chunk, in 1..P; 0 for an empty file (§5.1). */
export function lastChunkLength(fileSize: number, payloadSize: number): number {
  if (fileSize <= 0) return 0
  const rest = fileSize % payloadSize
  return rest === 0 ? payloadSize : rest
}

/** True (unpadded) length of global chunk `chunkIndex` (§5.1). */
export function chunkLength(
  fileSize: number,
  payloadSize: number,
  chunkIndex: number,
): number {
  const start = chunkIndex * payloadSize
  if (start >= fileSize) return 0
  return Math.min(payloadSize, fileSize - start)
}

/**
 * Expected DATA payload length for (blockIndex, frameIndex) under a
 * META: P for every chunk except the file's last chunk, whose payload
 * is its true shorter length (§5.3). 0 when the position does not exist.
 */
export function dataPayloadLength(
  meta: MetaInfo,
  blockIndex: number,
  frameIndex: number,
): number {
  return chunkLength(meta.fileSize, meta.chunkPayloadSize, blockIndex * meta.k + frameIndex)
}

/** All §5 quantities derived from (fileSize, P, K). */
export interface Segmentation {
  chunkCount: number
  blockCount: number
  /** K′: real chunks in the last block (0 for an empty file). */
  lastBlockChunks: number
  /** True length of the file's last chunk (0 for an empty file). */
  lastChunkLength: number
}

export function segmentFile(fileSize: number, payloadSize: number, k: number): Segmentation {
  return {
    chunkCount: chunkCountFor(fileSize, payloadSize),
    blockCount: blockCountFor(fileSize, payloadSize, k),
    lastBlockChunks: lastBlockChunkCount(fileSize, payloadSize, k),
    lastChunkLength: lastChunkLength(fileSize, payloadSize),
  }
}

/**
 * Body-level validation of a DATA/PARITY frame against a known META
 * (§8.2): block and index ranges and the exact payload length of §5.3.
 * Returns null when the frame is acceptable, else a reason string.
 * META, STATUS, and reserved frames are not checked here.
 *
 * PARITY indices are **not** bounded by META's M (amended §8.2): M
 * describes cycle 1 only, and from cycle 2 the sender emits extended
 * parity with indices continuing past M (§7). A PARITY frame is
 * valid iff blockIndex < B, its payload is exactly P bytes, and
 * parityIndex ≤ 255 − K — the full Cauchy index space of §6.2.
 */
export function checkFrameAgainstMeta(meta: MetaInfo, frame: Frame): string | null {
  if (frame.type === FrameType.Data) {
    if (frame.blockIndex >= meta.blockCount) return 'block index out of range'
    if (frame.frameIndex >= meta.k) return 'frame index out of range'
    if (frame.payload.length !== dataPayloadLength(meta, frame.blockIndex, frame.frameIndex)) {
      return 'data payload length mismatch'
    }
    return null
  }
  if (frame.type === FrameType.Parity) {
    if (frame.blockIndex >= meta.blockCount) return 'block index out of range'
    if (frame.parityIndex > 255 - meta.k) return 'parity index out of range'
    if (frame.payload.length !== meta.chunkPayloadSize) {
      return 'parity payload length mismatch'
    }
    return null
  }
  return null
}

// ------------------------------------------------------------------ Encoding

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

function checkSessionId(sessionId: number): void {
  if (!Number.isInteger(sessionId) || sessionId < 0 || sessionId > 0xffffffff) {
    throw new RangeError(`sessionId must be a uint32, got ${sessionId}`)
  }
}

function checkUint32(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`${name} must be a uint32, got ${value}`)
  }
}

function checkUint16(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
    throw new RangeError(`${name} must be a uint16, got ${value}`)
  }
}

/** Wrap a body in the §3 envelope: prefix, body, CRC-32 trailer. */
function wrapFrame(sessionId: number, typeNibble: number, body: Uint8Array): Uint8Array {
  const frame = new Uint8Array(PREFIX_LENGTH + body.length + CRC_LENGTH)
  frame[0] = MAGIC_0
  frame[1] = MAGIC_1
  frame[2] = (FRAME_VERSION << 4) | typeNibble
  const view = new DataView(frame.buffer)
  view.setUint32(3, sessionId, true)
  frame.set(body, PREFIX_LENGTH)
  const crc = crc32(frame.subarray(0, PREFIX_LENGTH + body.length))
  view.setUint32(PREFIX_LENGTH + body.length, crc, true)
  return frame
}

/**
 * Truncate a string so its UTF-8 encoding is at most `maxBytes` long,
 * cutting only at a UTF-8 character boundary (§4.1).
 */
export function truncateUtf8(value: string, maxBytes: number): string {
  const bytes = textEncoder.encode(value)
  if (bytes.length <= maxBytes) return value
  let end = maxBytes
  // Back off until `end` is a character boundary: a cut is valid iff the
  // byte at `end` is not a UTF-8 continuation byte (0b10xxxxxx).
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--
  return textDecoder.decode(bytes.subarray(0, end))
}

/** Strip any path components from a file name (§4.1). */
export function stripPath(name: string): string {
  const cut = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'))
  return cut === -1 ? name : name.slice(cut + 1)
}

/** Encode a META frame (§4.1). Name and MIME are truncated per §4.1. */
export function encodeMeta(sessionId: number, meta: MetaInfo): Uint8Array {
  checkSessionId(sessionId)
  if (!Number.isSafeInteger(meta.fileSize) || meta.fileSize < 0) {
    throw new RangeError(`fileSize must be a non-negative safe integer, got ${meta.fileSize}`)
  }
  checkUint16('chunkPayloadSize', meta.chunkPayloadSize)
  if (meta.chunkPayloadSize < 1) {
    throw new RangeError('chunkPayloadSize must be ≥ 1')
  }
  if (!Number.isInteger(meta.k) || meta.k < 1 || meta.k > 32) {
    throw new RangeError(`k must be in 1..32, got ${meta.k}`)
  }
  if (!Number.isInteger(meta.m) || meta.m < 0 || meta.m > 32) {
    throw new RangeError(`m must be in 0..32, got ${meta.m}`)
  }
  const derivedBlockCount = blockCountFor(meta.fileSize, meta.chunkPayloadSize, meta.k)
  if (meta.blockCount !== derivedBlockCount) {
    throw new RangeError(
      `blockCount ${meta.blockCount} does not equal the §5 value ${derivedBlockCount}`,
    )
  }
  if (meta.sha256.length !== 32) {
    throw new RangeError(`sha256 must be 32 bytes, got ${meta.sha256.length}`)
  }
  const nameBytes = textEncoder.encode(truncateUtf8(stripPath(meta.fileName), 255))
  const mimeBytes = textEncoder.encode(truncateUtf8(meta.mimeType, 255))
  const body = new Uint8Array(50 + nameBytes.length + mimeBytes.length)
  const view = new DataView(body.buffer)
  view.setBigUint64(0, BigInt(meta.fileSize), true)
  view.setUint16(8, meta.chunkPayloadSize, true)
  body[10] = meta.k
  body[11] = meta.m
  view.setUint32(12, meta.blockCount, true)
  body.set(meta.sha256, 16)
  body[48] = nameBytes.length
  body.set(nameBytes, 49)
  body[49 + nameBytes.length] = mimeBytes.length
  body.set(mimeBytes, 50 + nameBytes.length)
  return wrapFrame(sessionId, FrameType.Meta, body)
}

/** Encode a DATA frame (§4.2). The payload is sent unpadded (§5.3). */
export function encodeData(
  sessionId: number,
  blockIndex: number,
  frameIndex: number,
  payload: Uint8Array,
): Uint8Array {
  checkSessionId(sessionId)
  checkUint32('blockIndex', blockIndex)
  checkUint16('frameIndex', frameIndex)
  const body = new Uint8Array(BLOCK_HEADER_LENGTH + payload.length)
  const view = new DataView(body.buffer)
  view.setUint32(0, blockIndex, true)
  view.setUint16(4, frameIndex, true)
  body.set(payload, BLOCK_HEADER_LENGTH)
  return wrapFrame(sessionId, FrameType.Data, body)
}

/** Encode a PARITY frame (§4.3). The payload is always exactly P bytes. */
export function encodeParity(
  sessionId: number,
  blockIndex: number,
  parityIndex: number,
  payload: Uint8Array,
): Uint8Array {
  checkSessionId(sessionId)
  checkUint32('blockIndex', blockIndex)
  checkUint16('parityIndex', parityIndex)
  const body = new Uint8Array(BLOCK_HEADER_LENGTH + payload.length)
  const view = new DataView(body.buffer)
  view.setUint32(0, blockIndex, true)
  view.setUint16(4, parityIndex, true)
  body.set(payload, BLOCK_HEADER_LENGTH)
  return wrapFrame(sessionId, FrameType.Parity, body)
}

/** Encode a STATUS frame (§4.4, optional back-channel). */
export function encodeStatus(
  sessionId: number,
  blockCount: number,
  blockBitmap: Uint8Array,
): Uint8Array {
  checkSessionId(sessionId)
  checkUint32('blockCount', blockCount)
  const expected = Math.ceil(blockCount / 8)
  if (blockBitmap.length !== expected) {
    throw new RangeError(
      `blockBitmap must be ceil(${blockCount}/8) = ${expected} bytes, got ${blockBitmap.length}`,
    )
  }
  const body = new Uint8Array(4 + blockBitmap.length)
  const view = new DataView(body.buffer)
  view.setUint32(0, blockCount, true)
  body.set(blockBitmap, 4)
  return wrapFrame(sessionId, FrameType.Status, body)
}

// ------------------------------------------------------------------ Decoding

/**
 * Decode and validate one captured byte string (§3.4 plus the body
 * rules of §4). Never throws: every failure is a `FrameError`, and the
 * byte string MUST then be treated as an erasure.
 *
 * Checks, in order: minimum length, magic, CRC-32 (checked for every
 * version, so future versions remain detectable as well-formed
 * envelopes — §11), version nibble, then per-type body validation
 * (including the META consistency rules of §4.1).
 */
export function decodeFrame(bytes: Uint8Array): DecodeResult {
  try {
    return decodeFrameInner(bytes)
  } catch {
    return frameError('malformed-body', 'undecodable frame')
  }
}

function decodeFrameInner(bytes: Uint8Array): DecodeResult {
  if (bytes.length < PREFIX_LENGTH + CRC_LENGTH) {
    return frameError('too-short', `frame length ${bytes.length} < 11`)
  }
  if (bytes[0] !== MAGIC_0 || bytes[1] !== MAGIC_1) {
    return frameError('bad-magic', 'magic bytes are not "CF"')
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const storedCrc = view.getUint32(bytes.length - CRC_LENGTH, true)
  const computedCrc = crc32(bytes.subarray(0, bytes.length - CRC_LENGTH))
  if (storedCrc !== computedCrc) {
    return frameError('crc-mismatch', 'CRC-32 check failed')
  }
  const version = bytes[2] >> 4
  if (version !== FRAME_VERSION) {
    return frameError('unsupported-version', `format version ${version}`)
  }
  const typeNibble = bytes[2] & 0x0f
  const sessionId = view.getUint32(3, true)
  const body = bytes.subarray(PREFIX_LENGTH, bytes.length - CRC_LENGTH)

  switch (typeNibble) {
    case FrameType.Meta:
      return decodeMeta(sessionId, body)
    case FrameType.Data:
    case FrameType.Parity: {
      if (body.length < BLOCK_HEADER_LENGTH) {
        return frameError('malformed-body', 'DATA/PARITY body shorter than 6 bytes')
      }
      const bodyView = new DataView(body.buffer, body.byteOffset, body.byteLength)
      const blockIndex = bodyView.getUint32(0, true)
      const index = bodyView.getUint16(4, true)
      const payload = body.slice(BLOCK_HEADER_LENGTH)
      return typeNibble === FrameType.Data
        ? { type: FrameType.Data, sessionId, blockIndex, frameIndex: index, payload }
        : { type: FrameType.Parity, sessionId, blockIndex, parityIndex: index, payload }
    }
    case FrameType.Status: {
      if (body.length < 4) {
        return frameError('malformed-body', 'STATUS body shorter than 4 bytes')
      }
      const bodyView = new DataView(body.buffer, body.byteOffset, body.byteLength)
      const blockCount = bodyView.getUint32(0, true)
      if (body.length !== 4 + Math.ceil(blockCount / 8)) {
        return frameError('malformed-body', 'STATUS bitmap length mismatch')
      }
      return { type: FrameType.Status, sessionId, blockCount, blockBitmap: body.slice(4) }
    }
    default:
      // Reserved type: valid envelope, ignored by receivers (§3.2, §3.4).
      return { type: 'reserved', typeNibble, sessionId, body: body.slice() }
  }
}

function decodeMeta(sessionId: number, body: Uint8Array): DecodeResult {
  if (body.length < 50) {
    return frameError('malformed-body', 'META body shorter than 50 bytes')
  }
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength)
  const fileSizeBig = view.getBigUint64(0, true)
  if (fileSizeBig > BigInt(Number.MAX_SAFE_INTEGER)) {
    return frameError('invalid-meta', 'fileSize exceeds the safe integer range')
  }
  const fileSize = Number(fileSizeBig)
  const chunkPayloadSize = view.getUint16(8, true)
  const k = body[10]
  const m = body[11]
  const blockCount = view.getUint32(12, true)
  const sha256 = body.slice(16, 48)
  const nameLength = body[48]
  if (body.length < 50 + nameLength) {
    return frameError('malformed-body', 'META name overruns the body')
  }
  const mimeLength = body[49 + nameLength]
  if (body.length !== 50 + nameLength + mimeLength) {
    return frameError('malformed-body', 'META body length does not match N + T')
  }
  const fileName = textDecoder.decode(body.subarray(49, 49 + nameLength))
  const mimeType = textDecoder.decode(body.subarray(50 + nameLength, 50 + nameLength + mimeLength))
  // §4.1: a receiver MUST ignore a META failing any of these.
  if (k === 0 || k > 32) return frameError('invalid-meta', `K out of range: ${k}`)
  if (m > 32) return frameError('invalid-meta', `M out of range: ${m}`)
  if (chunkPayloadSize === 0) return frameError('invalid-meta', 'chunk payload size is 0')
  const derived = blockCountFor(fileSize, chunkPayloadSize, k)
  if (blockCount !== derived) {
    return frameError(
      'invalid-meta',
      `block count ${blockCount} does not equal the §5 value ${derived}`,
    )
  }
  return {
    type: FrameType.Meta,
    sessionId,
    meta: { fileSize, chunkPayloadSize, k, m, blockCount, sha256, fileName, mimeType },
  }
}
