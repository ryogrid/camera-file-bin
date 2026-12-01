// Grid carrier — pure codec (no DOM, no WASM).
//
// Implements the layout of `enhanche-design/06-carrier-evaluation.md`
// §3.5.1 exactly: an N×N grid of 1-bit cells carrying one protocol
// frame. The Rust decoder (`src/decoder/grid/`) mirrors the cell
// classification in this file cell-for-cell; the two implementations
// are cross-checked by `src/decoder/grid/roundtrip.mjs`.
//
// Coordinates: (x, y) = (column, row), origin at the top-left cell.
// A cell value of 1 is black, 0 is white.
//
// Layout summary (see §3.5.1 for the normative text):
// - Finder patterns: 7×7 blocks in the four corners (concentric
//   squares: black ring, white ring, 3×3 core). The bottom-right
//   finder is the variant with a checkerboard core, which resolves
//   rotation. Finder centres: (3,3), (N−4,3), (3,N−4), (N−4,N−4).
// - Timing strips: the lanes through the finder centres, between the
//   finder blocks — row y=3 and y=N−4 for x in 7..N−8, column x=3 and
//   x=N−4 for y in 7..N−8 (4 × (N−14) cells). Alternating black/white
//   in fixed phase: a horizontal-strip cell is black iff its column
//   is even, a vertical-strip cell black iff its row is even (this
//   continues the alternation of the adjacent finder ring cell).
// - Data area: every remaining cell, enumerated row-major. The first
//   80 cells are the header; the rest carry the frame bytes,
//   MSB-first, tail zero-padded.

/** Header magic "CG". */
export const GRID_MAGIC_0 = 0x43;
export const GRID_MAGIC_1 = 0x47;
/** Header format version (value pinned by §3.5.1). */
export const GRID_FORMAT_VERSION = 1;
/** Header length: 10 bytes = 80 cells. */
export const GRID_HEADER_BYTES = 10;
export const GRID_HEADER_BITS = GRID_HEADER_BYTES * 8;

/** The three grid sizes, smallest first. */
export const GRID_SIZES = [72, 88, 104] as const;
export type GridSize = (typeof GRID_SIZES)[number];

/** Grid-size code carried in the header: 0 → 72, 1 → 88, 2 → 104. */
export function sizeCodeFor(n: number): number {
  const code = (GRID_SIZES as readonly number[]).indexOf(n);
  if (code < 0) throw new Error(`unsupported grid size ${n}`);
  return code;
}

export function sizeForCode(code: number): GridSize | null {
  return code >= 0 && code < GRID_SIZES.length ? GRID_SIZES[code] : null;
}

/**
 * Usable payload capacity in bytes: ⌊(N² − 4N − 220) / 8⌋.
 * Overhead = 4 finders (196) + timing (4N − 56) + header (80)
 * = 4N + 220 cells. Yields 584 / 896 / 1272 for N = 72 / 88 / 104.
 */
export function gridCapacityBytes(n: number): number {
  return Math.floor((n * n - 4 * n - 220) / 8);
}

/** Number of data-area cells (header + payload cells). */
export function gridDataCellCount(n: number): number {
  return n * n - 4 * n - 140;
}

export type CellKind = 'finder' | 'timing' | 'data';

function inFinder(n: number, x: number, y: number): boolean {
  return (x < 7 || x >= n - 7) && (y < 7 || y >= n - 7);
}

function isTiming(n: number, x: number, y: number): boolean {
  return (
    ((y === 3 || y === n - 4) && x >= 7 && x <= n - 8) ||
    ((x === 3 || x === n - 4) && y >= 7 && y <= n - 8)
  );
}

export function cellKind(n: number, x: number, y: number): CellKind {
  if (inFinder(n, x, y)) return 'finder';
  if (isTiming(n, x, y)) return 'timing';
  return 'data';
}

/** Expected value (1 = black) of a finder cell. */
export function finderCellBlack(n: number, x: number, y: number): boolean {
  const left = x < 7;
  const top = y < 7;
  const lx = left ? x : x - (n - 7);
  const ly = top ? y : y - (n - 7);
  if (lx === 0 || lx === 6 || ly === 0 || ly === 6) return true; // outer ring
  if (lx === 1 || lx === 5 || ly === 1 || ly === 5) return false; // white ring
  // 3×3 core: solid black, except the bottom-right variant, whose
  // core is a checkerboard (black on the even-parity cells).
  if (!left && !top) return (lx + ly) % 2 === 0;
  return true;
}

/** Expected value (1 = black) of a timing-strip cell. */
export function timingCellBlack(n: number, x: number, y: number): boolean {
  // Horizontal strips (constant y) alternate with the column;
  // vertical strips alternate with the row. Fixed phase: even = black.
  if (y === 3 || y === n - 4) return x % 2 === 0;
  return y % 2 === 0;
}

const positionsCache = new Map<number, Uint32Array>();

/** Data-area cell indices (y*N + x) in row-major order. */
export function dataCellPositions(n: number): Uint32Array {
  let positions = positionsCache.get(n);
  if (!positions) {
    const list: number[] = [];
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        if (cellKind(n, x, y) === 'data') list.push(y * n + x);
      }
    }
    positions = Uint32Array.from(list);
    positionsCache.set(n, positions);
  }
  return positions;
}

/**
 * CRC-16/CCITT-FALSE: polynomial 0x1021, initial value 0xFFFF,
 * refin/refout false, xorout 0x0000. Check: CRC("123456789") = 0x29B1.
 */
export function crc16CcittFalse(data: Uint8Array): number {
  let crc = 0xffff;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i] << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

/**
 * Build the 10-byte header (§3.5.1): magic "CG" · version (1) ·
 * grid-size code · payload length (2 B, little-endian) · sync byte ·
 * reserved (0) · CRC-16/CCITT-FALSE over the preceding 8 bytes,
 * stored most-significant byte first.
 */
export function buildGridHeader(
  payloadLength: number,
  sizeCode: number,
  sync: number,
): Uint8Array {
  const header = new Uint8Array(GRID_HEADER_BYTES);
  header[0] = GRID_MAGIC_0;
  header[1] = GRID_MAGIC_1;
  header[2] = GRID_FORMAT_VERSION;
  header[3] = sizeCode;
  header[4] = payloadLength & 0xff;
  header[5] = (payloadLength >> 8) & 0xff;
  header[6] = sync & 0xff;
  header[7] = 0;
  const crc = crc16CcittFalse(header.subarray(0, 8));
  header[8] = (crc >> 8) & 0xff;
  header[9] = crc & 0xff;
  return header;
}

export interface GridHeader {
  sizeCode: number;
  payloadLength: number;
  sync: number;
}

/** Parse and validate a 10-byte header; null on any mismatch. */
export function parseGridHeader(header: Uint8Array): GridHeader | null {
  if (header.length < GRID_HEADER_BYTES) return null;
  if (header[0] !== GRID_MAGIC_0 || header[1] !== GRID_MAGIC_1) return null;
  if (header[2] !== GRID_FORMAT_VERSION) return null;
  const stored = (header[8] << 8) | header[9];
  if (crc16CcittFalse(header.subarray(0, 8)) !== stored) return null;
  return {
    sizeCode: header[3],
    payloadLength: header[4] | (header[5] << 8),
    sync: header[6],
  };
}

export interface EncodedGrid {
  n: GridSize;
  sizeCode: number;
  sync: number;
  /** N×N cell matrix, row-major; 1 = black, 0 = white. */
  cells: Uint8Array;
}

/** Smallest grid size whose capacity holds `payloadLength` bytes. */
export function gridSizeForPayload(payloadLength: number): GridSize | null {
  for (const n of GRID_SIZES) {
    if (payloadLength <= gridCapacityBytes(n)) return n;
  }
  return null;
}

/**
 * Encode one protocol frame into a grid cell matrix.
 *
 * `sync` is the carrier-local sync byte (§3.5.1): the caller (the
 * carrier encoder) owns the counter. If `n` is omitted, the smallest
 * grid that holds the payload is chosen. Throws if the payload
 * exceeds the capacity of the (chosen or largest) grid.
 */
export function encodeGridFrame(
  payload: Uint8Array,
  sync: number,
  n?: GridSize,
): EncodedGrid {
  const size = n ?? gridSizeForPayload(payload.length);
  if (size === null) {
    throw new Error(
      `grid carrier capacity exceeded: ${payload.length} bytes > ` +
        `${gridCapacityBytes(GRID_SIZES[GRID_SIZES.length - 1])} bytes`,
    );
  }
  if (payload.length > gridCapacityBytes(size)) {
    throw new Error(
      `payload of ${payload.length} bytes does not fit a ${size}x${size} grid ` +
        `(capacity ${gridCapacityBytes(size)} bytes)`,
    );
  }
  const sizeCode = sizeCodeFor(size);
  const cells = new Uint8Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const kind = cellKind(size, x, y);
      if (kind === 'finder') cells[y * size + x] = finderCellBlack(size, x, y) ? 1 : 0;
      else if (kind === 'timing') cells[y * size + x] = timingCellBlack(size, x, y) ? 1 : 0;
    }
  }
  const header = buildGridHeader(payload.length, sizeCode, sync);
  const positions = dataCellPositions(size);
  const totalBits = GRID_HEADER_BITS + payload.length * 8;
  for (let i = 0; i < positions.length; i++) {
    let bit = 0;
    if (i < totalBits) {
      const byte = i < GRID_HEADER_BITS ? header[i >> 3] : payload[(i - GRID_HEADER_BITS) >> 3];
      bit = (byte >> (7 - (i & 7))) & 1; // MSB-first
    }
    cells[positions[i]] = bit;
  }
  return { n: size, sizeCode, sync: sync & 0xff, cells };
}

/**
 * Reference decode from a perfect cell matrix (the inverse of
 * `encodeGridFrame`). Used by tests to validate the encoder without
 * the WASM decoder; the production decode path is the Rust module.
 */
export function decodeGridCells(cells: Uint8Array, n: number): Uint8Array | null {
  const positions = dataCellPositions(n);
  if (positions.length < GRID_HEADER_BITS) return null;
  const header = new Uint8Array(GRID_HEADER_BYTES);
  for (let i = 0; i < GRID_HEADER_BITS; i++) {
    if (cells[positions[i]]) header[i >> 3] |= 1 << (7 - (i & 7));
  }
  const parsed = parseGridHeader(header);
  if (parsed === null) return null;
  if (sizeForCode(parsed.sizeCode) !== n) return null;
  if (parsed.payloadLength > gridCapacityBytes(n)) return null;
  const payload = new Uint8Array(parsed.payloadLength);
  for (let i = 0; i < parsed.payloadLength * 8; i++) {
    if (cells[positions[GRID_HEADER_BITS + i]]) {
      payload[i >> 3] |= 1 << (7 - (i & 7));
    }
  }
  return payload;
}
