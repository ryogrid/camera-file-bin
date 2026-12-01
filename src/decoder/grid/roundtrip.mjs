// Headless round-trip test for the Grid carrier.
//
//   node src/decoder/grid/roundtrip.mjs
//
// What it does:
//   1. Checks the TS codec (gridCodec.ts) on its own: CRC-16 check
//      value, the §3.5.1 capacity figures (584 / 896 / 1272 B), and
//      a matrix-level encode→decode round trip.
//   2. Loads the Rust→WASM decoder (grid_decoder.wasm, built by
//      build.sh) through the same ABI the browser wrapper
//      (gridDecoder.ts) uses, rasterises encoded frames to luma
//      images, and asserts byte-exact recovery for the clean renders
//      at all three profile frame sizes (517 / 817 / 1217 B).
//   3. Applies synthetic degradations (perspective warp, rotation,
//      brightness/contrast shift, brightness gradient, Gaussian
//      noise, downscale blur, and a combined case) and reports
//      pass/fail per degradation. Degraded failures are reported,
//      not fatal — the clean cases and codec checks are the gate.
//
// Exit code is non-zero iff a gated check fails.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  crc16CcittFalse,
  decodeGridCells,
  encodeGridFrame,
  gridCapacityBytes,
} from '../../carrier/gridCodec.ts';

const here = dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------- RNG
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rng = mulberry32(0xcf17);
function randomBytes(len) {
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = Math.floor(rng() * 256);
  return out;
}
function gaussian() {
  // Box–Muller.
  let u = 0;
  let v = 0;
  while (u === 0) u = rng();
  while (v === 0) v = rng();
  return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
}

// ---------------------------------------------------------------- WASM
const wasmBytes = readFileSync(join(here, 'grid_decoder.wasm'));
const { instance } = await WebAssembly.instantiate(wasmBytes, {});
const wasm = instance.exports;

function wasmDecode(luma, width, height) {
  const ptr = wasm.grid_alloc(luma.length);
  try {
    new Uint8Array(wasm.memory.buffer, ptr, luma.length).set(luma);
    const rc = wasm.grid_decode(ptr, width, height, 0);
    if (rc === -1) return { status: 'none' };
    if (rc === -2) return { status: 'same' };
    const outPtr = wasm.grid_result_ptr();
    const outLen = wasm.grid_result_len();
    const payload = new Uint8Array(wasm.memory.buffer, outPtr, outLen).slice();
    return {
      status: 'ok',
      payload,
      sync: wasm.grid_result_sync(),
      size: wasm.grid_result_size(),
    };
  } finally {
    wasm.grid_dealloc(ptr, luma.length);
  }
}

// ---------------------------------------------------------------- images
// Rasterise a cell matrix: black cell = 0, white = 255, with the
// 1-cell white border the tile renders (not part of the format).
function rasterise(cells, n, pxPerCell) {
  const size = (n + 2) * pxPerCell;
  const px = new Uint8Array(size * size).fill(255);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (!cells[y * n + x]) continue;
      const gx = (x + 1) * pxPerCell;
      const gy = (y + 1) * pxPerCell;
      for (let dy = 0; dy < pxPerCell; dy++) {
        for (let dx = 0; dx < pxPerCell; dx++) {
          px[(gy + dy) * size + (gx + dx)] = 0;
        }
      }
    }
  }
  return { px, w: size, h: size };
}

function bilinear(img, x, y) {
  const cx = Math.min(Math.max(x, 0), img.w - 1);
  const cy = Math.min(Math.max(y, 0), img.h - 1);
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const x1 = Math.min(x0 + 1, img.w - 1);
  const y1 = Math.min(y0 + 1, img.h - 1);
  const fx = cx - x0;
  const fy = cy - y0;
  const a = img.px[y0 * img.w + x0];
  const b = img.px[y0 * img.w + x1];
  const c = img.px[y1 * img.w + x0];
  const d = img.px[y1 * img.w + x1];
  return a * (1 - fx) * (1 - fy) + b * fx * (1 - fy) + c * (1 - fx) * fy + d * fx * fy;
}

// Solve a homography mapping src points -> dst points (4 pairs), DLT.
function homography(src, dst) {
  const rows = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i];
    const [u, v] = dst[i];
    rows.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u]);
    rows.push([0, 0, 0, x, y, 1, -v * x, -v * y, v]);
  }
  // Gaussian elimination with partial pivoting (8x9).
  for (let col = 0; col < 8; col++) {
    let piv = col;
    for (let r = col + 1; r < 8; r++) {
      if (Math.abs(rows[r][col]) > Math.abs(rows[piv][col])) piv = r;
    }
    [rows[col], rows[piv]] = [rows[piv], rows[col]];
    const div = rows[col][col];
    for (let j = col; j < 9; j++) rows[col][j] /= div;
    for (let r = 0; r < 8; r++) {
      if (r === col) continue;
      const f = rows[r][col];
      if (f !== 0) for (let j = col; j < 9; j++) rows[r][j] -= f * rows[col][j];
    }
  }
  return rows.map((r) => r[8]);
}
function applyH(h, x, y) {
  const den = h[6] * x + h[7] * y + 1;
  return [(h[0] * x + h[1] * y + h[2]) / den, (h[3] * x + h[4] * y + h[5]) / den];
}

// Place the symbol image into a WxH frame on a gray background, with
// its corners mapped to `quad` ([TL, TR, BL, BR] in frame coords).
function placeInFrame(img, W, H, quad, background = 190) {
  const src = [
    [0, 0],
    [img.w, 0],
    [0, img.h],
    [img.w, img.h],
  ];
  const inv = homography(quad, src);
  const out = new Uint8Array(W * H).fill(background);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const [sx, sy] = applyH(inv, x, y);
      if (sx >= 0 && sx < img.w && sy >= 0 && sy < img.h) {
        out[y * W + x] = Math.round(bilinear(img, sx, sy));
      }
    }
  }
  return { px: out, w: W, h: H };
}

function mapPixels(img, fn) {
  const out = new Uint8Array(img.px.length);
  for (let i = 0; i < img.px.length; i++) out[i] = fn(img.px[i], i % img.w, Math.floor(i / img.w));
  return { px: out, w: img.w, h: img.h };
}
const clamp8 = (v) => Math.min(255, Math.max(0, Math.round(v)));

function boxDownscale(img, factor) {
  const nw = Math.max(1, Math.round(img.w * factor));
  const nh = Math.max(1, Math.round(img.h * factor));
  const out = new Uint8Array(nw * nh);
  const scale = img.w / nw;
  for (let y = 0; y < nh; y++) {
    for (let x = 0; x < nw; x++) {
      const x0 = Math.floor(x * scale);
      const x1 = Math.max(x0 + 1, Math.floor((x + 1) * scale));
      const y0 = Math.floor(y * scale);
      const y1 = Math.max(y0 + 1, Math.floor((y + 1) * scale));
      let sum = 0;
      let cnt = 0;
      for (let sy = y0; sy < y1 && sy < img.h; sy++) {
        for (let sx = x0; sx < x1 && sx < img.w; sx++) {
          sum += img.px[sy * img.w + sx];
          cnt++;
        }
      }
      out[y * nw + x] = Math.round(sum / cnt);
    }
  }
  return { px: out, w: nw, h: nh };
}

// ---------------------------------------------------------------- checks
let failures = 0;
function gate(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}
function report(name, ok, detail = '') {
  console.log(`${ok ? 'pass' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  return ok;
}

// 1. TS codec checks.
{
  const check = new TextEncoder().encode('123456789');
  gate('crc16 check value 0x29B1', crc16CcittFalse(check) === 0x29b1);
  gate(
    'capacities 584 / 896 / 1272',
    gridCapacityBytes(72) === 584 &&
      gridCapacityBytes(88) === 896 &&
      gridCapacityBytes(104) === 1272,
  );
  const payload = randomBytes(300);
  const enc = encodeGridFrame(payload, 7);
  const back = decodeGridCells(enc.cells, enc.n);
  gate(
    'TS matrix round trip (300 B)',
    back !== null && back.length === payload.length && back.every((b, i) => b === payload[i]),
  );
}

// 2. Clean WASM round trips at the three profile frame sizes.
const profiles = [
  { name: 'Reliable', bytes: 517, n: 72 },
  { name: 'Balanced', bytes: 817, n: 88 },
  { name: 'Fast', bytes: 1217, n: 104 },
];
const cleanImages = {};
for (const p of profiles) {
  const payload = randomBytes(p.bytes);
  const enc = encodeGridFrame(payload, 99);
  gate(`encode picks ${p.n}x${p.n} for ${p.bytes} B`, enc.n === p.n);
  const img = rasterise(enc.cells, enc.n, 8);
  cleanImages[p.name] = { img, payload };
  const res = wasmDecode(img.px, img.w, img.h);
  const ok =
    res.status === 'ok' &&
    res.payload.length === payload.length &&
    res.payload.every((b, i) => b === payload[i]) &&
    res.sync === 99 &&
    res.size === p.n;
  gate(`WASM clean round trip ${p.name} (${p.bytes} B)`, ok, `status=${res.status}`);
  // Re-photograph of the same showing must report "same" (-2).
  const again = wasmDecode(img.px, img.w, img.h);
  gate(`WASM re-photograph reports same (${p.name})`, again.status === 'same');
}

// 3. Degradations. Frame: 1280x960, symbol placed off-centre.
function framed(img, quad) {
  return placeInFrame(img, 1280, 960, quad);
}
const straightQuad = [
  [170, 110],
  [1110, 110],
  [170, 850],
  [1110, 850],
];
const yawPitchQuad = [
  [230, 150],
  [1090, 230],
  [150, 800],
  [1130, 720],
];
function rotatedQuad(deg) {
  const cx = 640;
  const cy = 480;
  const th = (deg * Math.PI) / 180;
  return straightQuad.map(([x, y]) => {
    const dx = x - cx;
    const dy = y - cy;
    return [
      cx + dx * Math.cos(th) - dy * Math.sin(th),
      cy + dx * Math.sin(th) + dy * Math.cos(th),
    ];
  });
}

const degradations = [
  ['perspective yaw/pitch (~20°/12°)', (img) => framed(img, yawPitchQuad)],
  ['rotation 8°', (img) => framed(img, rotatedQuad(8))],
  ['low contrast + bright (+45, ×0.55)', (img) => mapPixels(framed(img, straightQuad), (v) => clamp8((v - 128) * 0.55 + 128 + 45))],
  ['brightness gradient (glare, ×0.55→×1.2)', (img) => mapPixels(framed(img, straightQuad), (v, x) => clamp8(v * (0.55 + (0.65 * x) / 1280)))],
  ['gaussian noise σ=16', (img) => mapPixels(framed(img, straightQuad), (v) => clamp8(v + gaussian() * 16))],
  ['gaussian noise σ=28', (img) => mapPixels(framed(img, straightQuad), (v) => clamp8(v + gaussian() * 28))],
  ['downscale blur (0.5×, ~4 px/cell)', (img) => boxDownscale(framed(img, straightQuad), 0.5)],
  ['combined: perspective + noise σ=16 + contrast', (img) => mapPixels(framed(img, yawPitchQuad), (v) => clamp8((v - 128) * 0.7 + 128 + gaussian() * 16))],
];

console.log('\nDegradations (informational; failures reported, not gated):');
for (const p of profiles) {
  const { payload } = cleanImages[p.name];
  degradations.forEach(([dname, apply], di) => {
    // A fresh sync byte per case (a new showing), so the decoder's
    // re-photograph shortcut cannot mask the data read.
    const enc = encodeGridFrame(payload, 100 + di);
    const img = rasterise(enc.cells, enc.n, 8);
    const degraded = apply(img);
    const res = wasmDecode(degraded.px, degraded.w, degraded.h);
    const ok =
      res.status === 'ok' &&
      res.payload.length === payload.length &&
      res.payload.every((b, i) => b === payload[i]);
    report(`${p.name}: ${dname}`, ok, `status=${res.status}`);
  });
}

console.log(
  failures === 0
    ? '\nAll gated checks passed.'
    : `\n${failures} gated check(s) FAILED.`,
);
process.exit(failures === 0 ? 0 : 1);
