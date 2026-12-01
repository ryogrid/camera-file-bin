//! Grid carrier decoder — implements the pipeline of
//! `enhanche-design/06-carrier-evaluation.md` §3.5.3 over a luma
//! (grayscale) buffer, for the layout of §3.5.1.
//!
//! The cell classification in this file mirrors
//! `src/carrier/gridCodec.ts` cell-for-cell (finder / timing / data,
//! header format, CRC-16/CCITT-FALSE); the two implementations are
//! cross-checked by `src/decoder/grid/roundtrip.mjs`.
//!
//! ## ABI (hand-written glue; no wasm-bindgen)
//!
//! - `grid_alloc(len) -> ptr` — allocate `len` bytes in WASM memory.
//! - `grid_dealloc(ptr, len)` — free a buffer from `grid_alloc`.
//! - `grid_decode(ptr, width, height, size_hint) -> i32` — decode the
//!   luma image at `ptr` (`width * height` bytes, row-major, one byte
//!   per pixel). `size_hint` is a grid size (72 / 88 / 104) to try
//!   first, or 0 for no hint. Returns:
//!   - `>= 0`: payload length; the payload bytes are in the result
//!     buffer (see `grid_result_ptr`), and `grid_result_sync` /
//!     `grid_result_size` describe the frame.
//!   - `-1`: no frame (an erasure — never a wrong payload).
//!   - `-2`: same showing as the previously returned frame (equal
//!     sync byte and payload length, §3.5.3 step 6); the result
//!     buffer is unchanged, so the caller may reuse the last payload.
//! - `grid_result_ptr() -> ptr`, `grid_result_len() -> u32`,
//!   `grid_result_sync() -> u32` (0..=255, or `u32::MAX` if none),
//!   `grid_result_size() -> u32` (grid N of the last returned frame,
//!   or 0).

use std::cell::RefCell;

// ---------------------------------------------------------------------------
// Layout (mirrors src/carrier/gridCodec.ts)
// ---------------------------------------------------------------------------

const SIZES: [usize; 3] = [72, 88, 104];
const HEADER_BITS: usize = 80;

fn in_finder(n: usize, x: usize, y: usize) -> bool {
    (x < 7 || x >= n - 7) && (y < 7 || y >= n - 7)
}

fn is_timing(n: usize, x: usize, y: usize) -> bool {
    ((y == 3 || y == n - 4) && x >= 7 && x <= n - 8)
        || ((x == 3 || x == n - 4) && y >= 7 && y <= n - 8)
}

fn is_data(n: usize, x: usize, y: usize) -> bool {
    !in_finder(n, x, y) && !is_timing(n, x, y)
}

/// Expected black-ness of a finder cell (bottom-right core is the
/// checkerboard variant).
fn finder_black(n: usize, x: usize, y: usize) -> bool {
    let left = x < 7;
    let top = y < 7;
    let lx = if left { x } else { x - (n - 7) };
    let ly = if top { y } else { y - (n - 7) };
    if lx == 0 || lx == 6 || ly == 0 || ly == 6 {
        return true;
    }
    if lx == 1 || lx == 5 || ly == 1 || ly == 5 {
        return false;
    }
    if !left && !top {
        (lx + ly) % 2 == 0
    } else {
        true
    }
}

fn timing_black(n: usize, x: usize, y: usize) -> bool {
    if y == 3 || y == n - 4 {
        x % 2 == 0
    } else {
        y % 2 == 0
    }
}

fn capacity(n: usize) -> usize {
    (n * n - 4 * n - 220) / 8
}

fn size_for_code(code: u8) -> Option<usize> {
    SIZES.get(code as usize).copied()
}

fn data_positions(n: usize) -> Vec<(usize, usize)> {
    let mut v = Vec::with_capacity(n * n - 4 * n - 140);
    for y in 0..n {
        for x in 0..n {
            if is_data(n, x, y) {
                v.push((x, y));
            }
        }
    }
    v
}

/// CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF, no reflection,
/// xorout 0). Check: CRC("123456789") = 0x29B1.
fn crc16(data: &[u8]) -> u16 {
    let mut crc: u16 = 0xFFFF;
    for &b in data {
        crc ^= (b as u16) << 8;
        for _ in 0..8 {
            crc = if crc & 0x8000 != 0 {
                (crc << 1) ^ 0x1021
            } else {
                crc << 1
            };
        }
    }
    crc
}

struct Header {
    payload_len: usize,
    sync: u8,
}

fn parse_header(bytes: &[u8], n: usize) -> Option<Header> {
    if bytes.len() < 10 {
        return None;
    }
    if bytes[0] != 0x43 || bytes[1] != 0x47 {
        return None; // magic "CG"
    }
    if bytes[2] != 1 {
        return None; // format version
    }
    if size_for_code(bytes[3]) != Some(n) {
        return None; // size code must match the hypothesised grid
    }
    let stored = ((bytes[8] as u16) << 8) | bytes[9] as u16;
    if crc16(&bytes[..8]) != stored {
        return None;
    }
    let payload_len = bytes[4] as usize | ((bytes[5] as usize) << 8);
    if payload_len > capacity(n) {
        return None;
    }
    Some(Header {
        payload_len,
        sync: bytes[6],
    })
}

// ---------------------------------------------------------------------------
// Image helpers
// ---------------------------------------------------------------------------

struct Img {
    w: usize,
    h: usize,
    px: Vec<u8>,
}

impl Img {
    fn at(&self, x: usize, y: usize) -> u8 {
        self.px[y * self.w + x]
    }

    /// Bilinear sample at fractional coordinates (clamped to edges).
    fn sample(&self, x: f64, y: f64) -> f64 {
        let x = x.clamp(0.0, (self.w - 1) as f64);
        let y = y.clamp(0.0, (self.h - 1) as f64);
        let x0 = x.floor() as usize;
        let y0 = y.floor() as usize;
        let x1 = (x0 + 1).min(self.w - 1);
        let y1 = (y0 + 1).min(self.h - 1);
        let fx = x - x0 as f64;
        let fy = y - y0 as f64;
        let a = self.at(x0, y0) as f64;
        let b = self.at(x1, y0) as f64;
        let c = self.at(x0, y1) as f64;
        let d = self.at(x1, y1) as f64;
        a * (1.0 - fx) * (1.0 - fy) + b * fx * (1.0 - fy) + c * (1.0 - fx) * fy + d * fx * fy
    }

    /// Mean luma over a small square patch of half-side `r` px.
    fn patch_mean(&self, cx: f64, cy: f64, r: f64) -> f64 {
        let mut sum = 0.0;
        let mut count = 0.0;
        for i in -2..=2 {
            for j in -2..=2 {
                sum += self.sample(cx + r * i as f64 / 2.0, cy + r * j as f64 / 2.0);
                count += 1.0;
            }
        }
        sum / count
    }
}

/// Box-downscale so the long edge is at most `max_long` (§3.5.3 step 1).
fn fit_long_edge(img: &Img, max_long: usize) -> Img {
    let long = img.w.max(img.h);
    if long <= max_long {
        return Img {
            w: img.w,
            h: img.h,
            px: img.px.clone(),
        };
    }
    let scale = long as f64 / max_long as f64;
    let nw = ((img.w as f64 / scale).round() as usize).max(1);
    let nh = ((img.h as f64 / scale).round() as usize).max(1);
    let mut px = vec![0u8; nw * nh];
    for oy in 0..nh {
        let y0 = (oy as f64 * scale) as usize;
        let y1 = (((oy + 1) as f64 * scale) as usize).min(img.h).max(y0 + 1);
        for ox in 0..nw {
            let x0 = (ox as f64 * scale) as usize;
            let x1 = (((ox + 1) as f64 * scale) as usize).min(img.w).max(x0 + 1);
            let mut sum = 0u32;
            let mut cnt = 0u32;
            for y in y0..y1 {
                for x in x0..x1 {
                    sum += img.at(x, y) as u32;
                    cnt += 1;
                }
            }
            px[oy * nw + ox] = (sum / cnt.max(1)) as u8;
        }
    }
    Img { w: nw, h: nh, px }
}

/// 2×2 box downscale (finder-search copy, §3.5.3 step 2).
fn half(img: &Img) -> Img {
    let nw = (img.w / 2).max(1);
    let nh = (img.h / 2).max(1);
    let mut px = vec![0u8; nw * nh];
    for y in 0..nh {
        for x in 0..nw {
            let mut sum = 0u32;
            let mut cnt = 0u32;
            for dy in 0..2 {
                for dx in 0..2 {
                    let sx = x * 2 + dx;
                    let sy = y * 2 + dy;
                    if sx < img.w && sy < img.h {
                        sum += img.at(sx, sy) as u32;
                        cnt += 1;
                    }
                }
            }
            px[y * nw + x] = (sum / cnt.max(1)) as u8;
        }
    }
    Img { w: nw, h: nh, px }
}

fn otsu(px: &[u8]) -> u8 {
    let mut hist = [0u64; 256];
    for &p in px {
        hist[p as usize] += 1;
    }
    let total = px.len() as f64;
    let sum: f64 = hist
        .iter()
        .enumerate()
        .map(|(i, &c)| i as f64 * c as f64)
        .sum();
    let mut w_b = 0.0f64;
    let mut sum_b = 0.0f64;
    let mut best = 0.0f64;
    let mut thr = 127u8;
    for i in 0..256 {
        w_b += hist[i] as f64;
        if w_b == 0.0 {
            continue;
        }
        let w_f = total - w_b;
        if w_f == 0.0 {
            break;
        }
        sum_b += i as f64 * hist[i] as f64;
        let m_b = sum_b / w_b;
        let m_f = (sum - sum_b) / w_f;
        let between = w_b * w_f * (m_b - m_f) * (m_b - m_f);
        if between > best {
            best = between;
            thr = i as u8;
        }
    }
    thr
}


/// Locally adaptive binarisation via a summed-area table: a pixel is
/// black iff it is at least `delta` darker than the mean of its
/// surrounding window. Global Otsu mis-splits frames whose background
/// sits between the symbol's black and white levels (e.g. a bright
/// room behind a low-contrast screen); the local test only asks
/// "darker than your neighbourhood", which is what a finder is.
fn binarize_adaptive(img: &Img, half_window: usize, delta: f64) -> Vec<bool> {
    let (w, h) = (img.w, img.h);
    // Integral image with a 1px border.
    let iw = w + 1;
    let mut integral = vec![0u64; iw * (h + 1)];
    for y in 0..h {
        let mut row_sum = 0u64;
        for x in 0..w {
            row_sum += img.at(x, y) as u64;
            integral[(y + 1) * iw + (x + 1)] = integral[y * iw + (x + 1)] + row_sum;
        }
    }
    let window_sum = |x0: usize, y0: usize, x1: usize, y1: usize| -> u64 {
        integral[y1 * iw + x1] + integral[y0 * iw + x0]
            - integral[y0 * iw + x1]
            - integral[y1 * iw + x0]
    };
    let mut out = vec![false; w * h];
    for y in 0..h {
        let y0 = y.saturating_sub(half_window);
        let y1 = (y + half_window + 1).min(h);
        for x in 0..w {
            let x0 = x.saturating_sub(half_window);
            let x1 = (x + half_window + 1).min(w);
            let count = ((x1 - x0) * (y1 - y0)) as f64;
            let mean = window_sum(x0, y0, x1, y1) as f64 / count;
            out[y * w + x] = (img.at(x, y) as f64) < mean - delta;
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Homography
// ---------------------------------------------------------------------------

/// [a b c d e f g h]: u = (a x + b y + c)/(g x + h y + 1),
/// v = (d x + e y + f)/(g x + h y + 1).
type H = [f64; 8];

fn homography(src: [(f64, f64); 4], dst: [(f64, f64); 4]) -> Option<H> {
    // 8x8 linear system, Gaussian elimination with partial pivoting.
    let mut m = [[0.0f64; 9]; 8];
    for i in 0..4 {
        let (x, y) = src[i];
        let (u, v) = dst[i];
        m[2 * i] = [x, y, 1.0, 0.0, 0.0, 0.0, -u * x, -u * y, u];
        m[2 * i + 1] = [0.0, 0.0, 0.0, x, y, 1.0, -v * x, -v * y, v];
    }
    for col in 0..8 {
        let mut pivot = col;
        for r in col + 1..8 {
            if m[r][col].abs() > m[pivot][col].abs() {
                pivot = r;
            }
        }
        if m[pivot][col].abs() < 1e-12 {
            return None;
        }
        m.swap(col, pivot);
        let div = m[col][col];
        for j in col..9 {
            m[col][j] /= div;
        }
        for r in 0..8 {
            if r != col {
                let f = m[r][col];
                if f != 0.0 {
                    for j in col..9 {
                        m[r][j] -= f * m[col][j];
                    }
                }
            }
        }
    }
    Some([
        m[0][8], m[1][8], m[2][8], m[3][8], m[4][8], m[5][8], m[6][8], m[7][8],
    ])
}

fn project(h: &H, x: f64, y: f64) -> (f64, f64) {
    let den = h[6] * x + h[7] * y + 1.0;
    (
        (h[0] * x + h[1] * y + h[2]) / den,
        (h[3] * x + h[4] * y + h[5]) / den,
    )
}

/// Grid-coordinate anchor points of the four finder centres (§3.5.1),
/// in TL, TR, BL, BR order.
fn anchors(n: usize) -> [(f64, f64); 4] {
    let lo = 3.0;
    let hi = (n - 4) as f64;
    [(lo, lo), (hi, lo), (lo, hi), (hi, hi)]
}

fn grid_homography(n: usize, centres: [(f64, f64); 4]) -> Option<H> {
    homography(anchors(n), centres)
}

/// Local cell pitch (image px per cell) at a grid position.
fn local_pitch(img_h: &H, x: f64, y: f64) -> f64 {
    let (ax, ay) = project(img_h, x, y);
    let (bx, by) = project(img_h, x + 1.0, y);
    let (cx, cy) = project(img_h, x, y + 1.0);
    let d1 = ((bx - ax).powi(2) + (by - ay).powi(2)).sqrt();
    let d2 = ((cx - ax).powi(2) + (cy - ay).powi(2)).sqrt();
    (d1 + d2) / 2.0
}

/// Sample the cell with index (x, y) — patch radius 0.25 × projected
/// cell pitch (§3.5.3 step 5). Grid coordinates are cell-centre
/// coordinates: cell (x, y) is centred at (x, y), which is why the
/// finder centres sit at (3,3), (N−4,3), … (§3.5.1).
fn cell_mean(img: &Img, h: &H, x: usize, y: usize) -> f64 {
    let (cx, cy) = project(h, x as f64, y as f64);
    let r = 0.25 * local_pitch(h, x as f64, y as f64);
    img.patch_mean(cx, cy, r)
}

// ---------------------------------------------------------------------------
// Finder search (§3.5.3 step 2)
// ---------------------------------------------------------------------------

struct Cand {
    x: f64,
    y: f64,
    m: f64, // module (cell) size estimate, px
    count: u32,
}

/// Check five consecutive runs (black, white, black, white, black)
/// against the 1:1:3:1:1 finder signature. Returns the pattern centre
/// offset from the window start and the unit size, if it matches.
///
/// Unlike QR, the grid has no white separator around its finders, so
/// the two OUTER black runs (the finder ring) may merge with adjacent
/// black cells outside the finder and measure long. The three INNER
/// runs (white ring, core, white ring) are bounded by the finder
/// itself and are exact, so the unit is derived from them and the
/// outer runs get only a lower bound. The centre is still exact:
/// it is the middle of the core run, located from the window start
/// through the (exact) first two runs regardless of how far the
/// first run extends outward.
fn check_runs(counts: &[usize; 5]) -> Option<(f64, f64)> {
    let inner = counts[1] + counts[2] + counts[3];
    if counts[2] < 3 || inner < 10 {
        return None;
    }
    let unit = inner as f64 / 5.0;
    if (counts[1] as f64 - unit).abs() > unit * 0.65 {
        return None;
    }
    if (counts[3] as f64 - unit).abs() > unit * 0.65 {
        return None;
    }
    if (counts[2] as f64 - 3.0 * unit).abs() > unit * 1.2 {
        return None;
    }
    if (counts[0] as f64) < unit * 0.4 || (counts[4] as f64) < unit * 0.4 {
        return None;
    }
    let centre = counts[0] as f64 + counts[1] as f64 + counts[2] as f64 / 2.0;
    Some((centre, unit))
}

/// Runs of a binarised line: (is_black, start, length).
fn line_runs(line: &[bool]) -> Vec<(bool, usize, usize)> {
    let mut runs = Vec::new();
    if line.is_empty() {
        return runs;
    }
    let mut start = 0usize;
    for i in 1..line.len() {
        if line[i] != line[start] {
            runs.push((line[start], start, i - start));
            start = i;
        }
    }
    runs.push((line[start], start, line.len() - start));
    runs
}

/// Column cross-check: scan the column through (cx, y) for the
/// 1:1:3:1:1 signature in the vertical direction; returns the
/// centre y and unit if a window containing y matches.
fn column_cross_check(bin: &[bool], w: usize, h: usize, cx: usize, y: usize) -> Option<(f64, f64)> {
    if cx >= w {
        return None;
    }
    let mut col = vec![false; h];
    for r in 0..h {
        col[r] = bin[r * w + cx];
    }
    let runs = line_runs(&col);
    for i in 0..runs.len().saturating_sub(4) {
        if !runs[i].0 {
            continue; // window must start with black
        }
        let counts = [
            runs[i].2,
            runs[i + 1].2,
            runs[i + 2].2,
            runs[i + 3].2,
            runs[i + 4].2,
        ];
        if let Some((centre, unit)) = check_runs(&counts) {
            let start = runs[i].1 as f64;
            // The row that triggered this check passes through the
            // finder's core, so y must lie within the window's CORE
            // run — not merely within its span. (A window spanning
            // timing-strip cells plus the finder's top edge also
            // matches the run signature; its span contains the core
            // rows but its core run does not.)
            let core_start = start + counts[0] as f64 + counts[1] as f64;
            let core_end = core_start + counts[2] as f64;
            if (y as f64) >= core_start && (y as f64) < core_end {
                return Some((start + centre, unit));
            }
        }
    }
    None
}

fn find_finders(img: &Img) -> Vec<Cand> {
    let bin = binarize_adaptive(img, 12, 10.0);
    let (w, h) = (img.w, img.h);
    let mut cands: Vec<Cand> = Vec::new();
    for y in 0..h {
        let row = &bin[y * w..(y + 1) * w];
        let runs = line_runs(row);
        if runs.len() < 5 {
            continue;
        }
        for i in 0..runs.len() - 4 {
            if !runs[i].0 {
                continue;
            }
            let counts = [
                runs[i].2,
                runs[i + 1].2,
                runs[i + 2].2,
                runs[i + 3].2,
                runs[i + 4].2,
            ];
            if let Some((centre, unit)) = check_runs(&counts) {
                let cx = runs[i].1 as f64 + centre;
                let cxi = cx.round() as usize;
                if let Some((cy, unit_y)) = column_cross_check(&bin, w, h, cxi, y) {
                    let m = (unit + unit_y) / 2.0;
                    merge_candidate(&mut cands, cx, cy, m);
                }
            }
        }
    }
    cands
}

fn merge_candidate(cands: &mut Vec<Cand>, x: f64, y: f64, m: f64) {
    for c in cands.iter_mut() {
        let dx = c.x - x;
        let dy = c.y - y;
        if (dx * dx + dy * dy).sqrt() < m.max(c.m) * 1.2 {
            let w_old = c.count as f64;
            let w_new = w_old + 1.0;
            c.x = (c.x * w_old + x) / w_new;
            c.y = (c.y * w_old + y) / w_new;
            c.m = (c.m * w_old + m) / w_new;
            c.count += 1;
            return;
        }
    }
    cands.push(Cand { x, y, m, count: 1 });
}

/// Check seven consecutive runs against the variant finder's
/// core-row signature: rows through local ly = 2 or 4 of the
/// checkerboard core read 1:1:1:1:1:1:1. Outer runs may merge
/// outward (lower bound only), as in `check_runs`. Returns the
/// centre (middle of the 4th run) and the unit.
fn check_runs7(counts: &[usize; 7]) -> Option<(f64, f64)> {
    let total: usize = counts.iter().sum();
    if total < 14 {
        return None;
    }
    let unit = total as f64 / 7.0;
    for i in 1..6 {
        if (counts[i] as f64 - unit).abs() > unit * 0.65 {
            return None;
        }
    }
    if (counts[0] as f64) < unit * 0.4 || (counts[6] as f64) < unit * 0.4 {
        return None;
    }
    let centre = counts[0] as f64 + counts[1] as f64 + counts[2] as f64 + counts[3] as f64 / 2.0;
    Some((centre, unit))
}

/// Check five consecutive runs against the variant's other
/// signature, 1:2:1:2:1 — rows (or the centre column) through local
/// index 3 of the checkerboard core, where the white cells are the
/// double-width runs. Returns the centre (middle of the 3rd run)
/// and the unit.
fn check_runs_variant5(counts: &[usize; 5]) -> Option<(f64, f64)> {
    let total: usize = counts.iter().sum();
    if total < 14 {
        return None;
    }
    let unit = total as f64 / 7.0;
    let expected = [unit, 2.0 * unit, unit, 2.0 * unit, unit];
    for i in 1..4 {
        if (counts[i] as f64 - expected[i]).abs() > unit * 0.65 {
            return None;
        }
    }
    if (counts[0] as f64) < unit * 0.4 || (counts[4] as f64) < unit * 0.4 {
        return None;
    }
    let centre = counts[0] as f64 + counts[1] as f64 + counts[2] as f64 / 2.0;
    Some((centre, unit))
}

/// Column cross-check for the variant finder: the column through
/// the candidate centre shows either 1:1:1:1:1:1:1 (lx = 2 or 4) or
/// 1:2:1:2:1 (lx = 3). As in `column_cross_check`, y must lie within
/// the window's middle run.
fn variant_column_check(
    bin: &[bool],
    w: usize,
    h: usize,
    cx: usize,
    y: usize,
) -> Option<(f64, f64)> {
    if cx >= w {
        return None;
    }
    let mut col = vec![false; h];
    for r in 0..h {
        col[r] = bin[r * w + cx];
    }
    let runs = line_runs(&col);
    for i in 0..runs.len().saturating_sub(6) {
        if !runs[i].0 {
            continue;
        }
        let counts = [
            runs[i].2,
            runs[i + 1].2,
            runs[i + 2].2,
            runs[i + 3].2,
            runs[i + 4].2,
            runs[i + 5].2,
            runs[i + 6].2,
        ];
        if let Some((centre, unit)) = check_runs7(&counts) {
            let core_start = runs[i].1 as f64
                + counts[0] as f64
                + counts[1] as f64
                + counts[2] as f64;
            if (y as f64) >= core_start && (y as f64) < core_start + counts[3] as f64 {
                return Some((runs[i].1 as f64 + centre, unit));
            }
        }
    }
    for i in 0..runs.len().saturating_sub(4) {
        if !runs[i].0 {
            continue;
        }
        let counts = [
            runs[i].2,
            runs[i + 1].2,
            runs[i + 2].2,
            runs[i + 3].2,
            runs[i + 4].2,
        ];
        if let Some((centre, unit)) = check_runs_variant5(&counts) {
            let core_start = runs[i].1 as f64 + counts[0] as f64 + counts[1] as f64;
            if (y as f64) >= core_start && (y as f64) < core_start + counts[2] as f64 {
                return Some((runs[i].1 as f64 + centre, unit));
            }
        }
    }
    None
}

/// Search for the bottom-right variant finder (checkerboard core).
/// Mirrors `find_finders`, with the variant's row signatures.
fn find_variant_finders(img: &Img) -> Vec<Cand> {
    let bin = binarize_adaptive(img, 12, 10.0);
    let (w, h) = (img.w, img.h);
    let mut cands: Vec<Cand> = Vec::new();
    for y in 0..h {
        let row = &bin[y * w..(y + 1) * w];
        let runs = line_runs(row);
        if runs.len() < 5 {
            continue;
        }
        for i in 0..runs.len() - 4 {
            if !runs[i].0 {
                continue;
            }
            let counts5 = [
                runs[i].2,
                runs[i + 1].2,
                runs[i + 2].2,
                runs[i + 3].2,
                runs[i + 4].2,
            ];
            let hit = check_runs_variant5(&counts5).map(|c| (c, runs[i].1));
            let hit = hit.or_else(|| {
                if i + 6 < runs.len() {
                    let counts7 = [
                        runs[i].2,
                        runs[i + 1].2,
                        runs[i + 2].2,
                        runs[i + 3].2,
                        runs[i + 4].2,
                        runs[i + 5].2,
                        runs[i + 6].2,
                    ];
                    check_runs7(&counts7).map(|c| (c, runs[i].1))
                } else {
                    None
                }
            });
            if let Some(((centre, unit), start)) = hit {
                let cx = start as f64 + centre;
                let cxi = cx.round() as usize;
                if let Some((cy, unit_y)) = variant_column_check(&bin, w, h, cxi, y) {
                    let m = (unit + unit_y) / 2.0;
                    merge_candidate(&mut cands, cx, cy, m);
                }
            }
        }
    }
    cands
}

/// Refine a standard finder's centre on the full working image:
/// rescan the row and column through the estimate for the run
/// pattern and take the middle of the centre run (§3.5.3 step 3).
fn refine_centre(bin: &[bool], w: usize, h: usize, x0: f64, y0: f64, m: f64) -> (f64, f64) {
    let mut cx = x0;
    let mut cy = y0;
    for _ in 0..2 {
        // Row scan at cy.
        let ry = (cy.round() as isize).clamp(0, h as isize - 1) as usize;
        let row = &bin[ry * w..(ry + 1) * w];
        let runs = line_runs(row);
        let mut best: Option<f64> = None;
        for i in 0..runs.len().saturating_sub(4) {
            if !runs[i].0 {
                continue;
            }
            let counts = [
                runs[i].2,
                runs[i + 1].2,
                runs[i + 2].2,
                runs[i + 3].2,
                runs[i + 4].2,
            ];
            if let Some((centre, _)) = check_runs(&counts) {
                let c = runs[i].1 as f64 + centre;
                if (c - cx).abs() < m * 2.0
                    && best.map_or(true, |b| (c - cx).abs() < (b - cx).abs())
                {
                    best = Some(c);
                }
            }
        }
        if let Some(c) = best {
            cx = c;
        }
        // Column scan at cx.
        if let Some((c, _)) = column_cross_check(bin, w, h, (cx.round() as usize).min(w - 1), cy.round() as usize) {
            if (c - cy).abs() < m * 2.0 {
                cy = c;
            }
        }
    }
    (cx, cy)
}

// ---------------------------------------------------------------------------
// Timing check and symbol sampling (§3.5.3 steps 4–7)
// ---------------------------------------------------------------------------

/// Sample the four timing strips; each must match the alternating
/// pattern in ≥90% of its cells (§3.5.3 step 4).
fn timing_ok(img: &Img, h: &H, n: usize) -> bool {
    let mut strips: Vec<Vec<(usize, usize)>> = Vec::with_capacity(4);
    let mut top = Vec::new();
    let mut bottom = Vec::new();
    let mut left = Vec::new();
    let mut right = Vec::new();
    for x in 7..=n - 8 {
        top.push((x, 3));
        bottom.push((x, n - 4));
    }
    for y in 7..=n - 8 {
        left.push((3, y));
        right.push((n - 4, y));
    }
    strips.push(top);
    strips.push(bottom);
    strips.push(left);
    strips.push(right);
    for strip in &strips {
        let means: Vec<f64> = strip.iter().map(|&(x, y)| cell_mean(img, h, x, y)).collect();
        let min = means.iter().cloned().fold(f64::INFINITY, f64::min);
        let max = means.iter().cloned().fold(f64::NEG_INFINITY, f64::max);
        if max - min < 20.0 {
            return false;
        }
        let thr = (min + max) / 2.0;
        let mut matches = 0usize;
        for (i, &(x, y)) in strip.iter().enumerate() {
            let black = means[i] < thr;
            if black == timing_black(n, x, y) {
                matches += 1;
            }
        }
        if matches * 10 < strip.len() * 9 {
            return false;
        }
    }
    true
}

/// Per-cell black/white decision thresholds: local reference levels
/// estimated from the finder cells of each corner, bilinearly
/// interpolated across the symbol (§3.5.3 step 5); a global Otsu
/// threshold over the data-cell samples is the fallback.
struct Sampler {
    corners: Option<[(f64, f64); 4]>, // (black level, white level) TL TR BL BR
    otsu_thr: Option<f64>,
}

impl Sampler {
    fn new(img: &Img, h: &H, n: usize) -> Sampler {
        let corner_blocks: [(usize, usize); 4] = [(0, 0), (n - 7, 0), (0, n - 7), (n - 7, n - 7)];
        let mut corners = [(0.0, 0.0); 4];
        let mut ok = true;
        for (ci, &(ox, oy)) in corner_blocks.iter().enumerate() {
            let mut b_sum = 0.0;
            let mut b_cnt = 0.0;
            let mut w_sum = 0.0;
            let mut w_cnt = 0.0;
            for ly in 0..7 {
                for lx in 0..7 {
                    let (x, y) = (ox + lx, oy + ly);
                    let mean = cell_mean(img, h, x, y);
                    if finder_black(n, x, y) {
                        b_sum += mean;
                        b_cnt += 1.0;
                    } else {
                        w_sum += mean;
                        w_cnt += 1.0;
                    }
                }
            }
            let b = b_sum / b_cnt;
            let w = w_sum / w_cnt;
            if w - b < 24.0 {
                ok = false;
            }
            corners[ci] = (b, w);
        }
        if ok {
            Sampler {
                corners: Some(corners),
                otsu_thr: None,
            }
        } else {
            Sampler {
                corners: None,
                otsu_thr: None,
            }
        }
    }

    fn threshold(&mut self, img: &Img, h: &H, n: usize, x: usize, y: usize) -> f64 {
        if let Some(c) = self.corners {
            let fx = ((x as f64 - 3.0) / (n - 7) as f64).clamp(0.0, 1.0);
            let fy = ((y as f64 - 3.0) / (n - 7) as f64).clamp(0.0, 1.0);
            let interp = |vals: [f64; 4]| {
                (vals[0] * (1.0 - fx) + vals[1] * fx) * (1.0 - fy)
                    + (vals[2] * (1.0 - fx) + vals[3] * fx) * fy
            };
            let black = interp([c[0].0, c[1].0, c[2].0, c[3].0]);
            let white = interp([c[0].1, c[1].1, c[2].1, c[3].1]);
            (black + white) / 2.0
        } else {
            if self.otsu_thr.is_none() {
                let positions = data_positions(n);
                let mut samples = Vec::with_capacity(positions.len());
                for &(x, y) in &positions {
                    samples.push(cell_mean(img, h, x, y).round().clamp(0.0, 255.0) as u8);
                }
                self.otsu_thr = Some(otsu(&samples) as f64);
            }
            self.otsu_thr.unwrap()
        }
    }

    fn bit(&mut self, img: &Img, h: &H, n: usize, x: usize, y: usize) -> bool {
        cell_mean(img, h, x, y) < self.threshold(img, h, n, x, y)
    }
}

/// Verify the geometry against the four finder blocks themselves:
/// sample all 196 finder cells and require near-total agreement
/// with the expected patterns. This is the guard that keeps a
/// slightly-wrong homography from being accepted: the header sits
/// at the top of the symbol, so a bad bottom-right centre would
/// otherwise pass the header CRC while silently corrupting the
/// data cells near that corner — and the checkerboard core, which
/// alternates every cell, is exquisitely sensitive to misalignment.
fn finders_ok(img: &Img, h: &H, n: usize, sampler: &mut Sampler) -> bool {
    let blocks = [(0usize, 0usize), (n - 7, 0), (0, n - 7), (n - 7, n - 7)];
    let mut total_match = 0usize;
    for &(ox, oy) in &blocks {
        let mut block_match = 0usize;
        for ly in 0..7 {
            for lx in 0..7 {
                let (x, y) = (ox + lx, oy + ly);
                if sampler.bit(img, h, n, x, y) == finder_black(n, x, y) {
                    block_match += 1;
                }
            }
        }
        if block_match < 44 {
            return false; // per-block ≥ ~90%
        }
        total_match += block_match;
    }
    total_match >= 188 // overall ≥ ~96%
}

/// Read the header (first 80 data cells). Returns the parsed header.
fn read_header(img: &Img, h: &H, n: usize, sampler: &mut Sampler) -> Option<Header> {
    let positions = data_positions(n);
    let mut bytes = [0u8; 10];
    for i in 0..HEADER_BITS {
        let (x, y) = positions[i];
        if sampler.bit(img, h, n, x, y) {
            bytes[i >> 3] |= 1 << (7 - (i & 7));
        }
    }
    parse_header(&bytes, n)
}

/// Sample the whole symbol: header first (step 6), then the data
/// area row-major, MSB-first, truncated to the payload length
/// (step 7).
fn sample_symbol(img: &Img, h: &H, n: usize) -> Option<(Vec<u8>, u8)> {
    let mut sampler = Sampler::new(img, h, n);
    let header = read_header(img, h, n, &mut sampler)?;
    let positions = data_positions(n);
    let mut payload = vec![0u8; header.payload_len];
    for i in 0..header.payload_len * 8 {
        let (x, y) = positions[HEADER_BITS + i];
        if sampler.bit(img, h, n, x, y) {
            payload[i >> 3] |= 1 << (7 - (i & 7));
        }
    }
    Some((payload, header.sync))
}

// ---------------------------------------------------------------------------
// Decode flow (§3.5.3 steps 2–7)
// ---------------------------------------------------------------------------

enum Outcome {
    /// Payload, sync byte, grid size, and the finder centres (in
    /// working-image coordinates) that produced the lock.
    Found(Vec<u8>, u8, usize, [(f64, f64); 4]),
    Same,
    None,
}

/// Attempt a full decode from four finder centres at grid size `n`:
/// timing check (step 4), then sampling (steps 5–7). When
/// `allow_same` is set (the locked-homography path), a header whose
/// sync byte and payload length equal the last returned frame's
/// short-circuits to `Outcome::Same` (step 6).
fn attempt(
    img: &Img,
    centres: [(f64, f64); 4],
    n: usize,
    allow_same: bool,
    last: Option<(u8, usize)>,
) -> Outcome {
    let h = match grid_homography(n, centres) {
        Some(h) => h,
        None => return Outcome::None,
    };
    if !timing_ok(img, &h, n) {
        return Outcome::None;
    }
    {
        let mut sampler = Sampler::new(img, &h, n);
        if !finders_ok(img, &h, n, &mut sampler) {
            return Outcome::None;
        }
    }
    if allow_same {
        if let Some((last_sync, last_len)) = last {
            let mut sampler = Sampler::new(img, &h, n);
            if let Some(header) = read_header(img, &h, n, &mut sampler) {
                if header.sync == last_sync && header.payload_len == last_len {
                    return Outcome::Same;
                }
            }
        }
    }
    match sample_symbol(img, &h, n) {
        Some((payload, sync)) => Outcome::Found(payload, sync, n, centres),
        None => Outcome::None,
    }
}

/// Score how well the bottom-right 7×7 block matches the variant
/// finder pattern under homography `h`, against FIXED black/white
/// reference levels (estimated from the three trusted finder
/// blocks). Per-cell contributions are clamped to [0, 1]: a correct
/// alignment scores ≈1 at any contrast, a wrong one ≈0.5. (Scoring
/// against the block's own group means is not usable — it rewards
/// wrong alignments whose groups happen to separate.)
fn br_score(img: &Img, h: &H, n: usize, black_ref: f64, white_ref: f64) -> f64 {
    let range = white_ref - black_ref;
    if range < 24.0 {
        return 0.0;
    }
    let mut score = 0.0;
    for ly in 0..7 {
        for lx in 0..7 {
            let (x, y) = (n - 7 + lx, n - 7 + ly);
            let mean = cell_mean(img, h, x, y);
            let v = if finder_black(n, x, y) {
                (white_ref - mean) / range
            } else {
                (mean - black_ref) / range
            };
            score += v.clamp(0.0, 1.0);
        }
    }
    score / 49.0
}

/// Refine the predicted bottom-right centre by template matching:
/// shift the BR anchor over a small window and keep the shift whose
/// projected 7×7 block best matches the checkerboard-core variant.
/// Returns the refined centre if the best score is convincing.
fn refine_br(
    img: &Img,
    base: [(f64, f64); 4],
    n: usize,
    pitch: f64,
) -> Option<(f64, f64)> {
    // Reference levels from the three standard finder blocks, whose
    // geometry is already trusted, under the unshifted homography.
    let h0 = grid_homography(n, base)?;
    let (mut b_sum, mut b_cnt, mut w_sum, mut w_cnt) = (0.0, 0.0, 0.0, 0.0);
    for &(ox, oy) in &[(0usize, 0usize), (n - 7, 0), (0, n - 7)] {
        for ly in 0..7 {
            for lx in 0..7 {
                let (x, y) = (ox + lx, oy + ly);
                let mean = cell_mean(img, &h0, x, y);
                if finder_black(n, x, y) {
                    b_sum += mean;
                    b_cnt += 1.0;
                } else {
                    w_sum += mean;
                    w_cnt += 1.0;
                }
            }
        }
    }
    let black_ref = b_sum / b_cnt;
    let white_ref = w_sum / w_cnt;
    let mut best: Option<(f64, (f64, f64))> = None;
    for di in -3..=3 {
        for dj in -3..=3 {
            let shifted = (
                base[3].0 + di as f64 * 0.2 * pitch,
                base[3].1 + dj as f64 * 0.2 * pitch,
            );
            let mut centres = base;
            centres[3] = shifted;
            if let Some(h) = grid_homography(n, centres) {
                let s = br_score(img, &h, n, black_ref, white_ref);
                if best.map_or(true, |(bs, _)| s > bs) {
                    best = Some((s, shifted));
                }
            }
        }
    }
    match best {
        Some((s, c)) if s >= 0.78 => Some(c),
        _ => None,
    }
}

fn dist(a: (f64, f64), b: (f64, f64)) -> f64 {
    ((a.0 - b.0).powi(2) + (a.1 - b.1).powi(2)).sqrt()
}

fn size_order(hint: usize, last_n: usize) -> Vec<usize> {
    let mut order: Vec<usize> = Vec::with_capacity(3);
    for cand in [hint, last_n, 72, 88, 104] {
        if SIZES.contains(&cand) && !order.contains(&cand) {
            order.push(cand);
        }
    }
    order
}

fn decode_impl(img: &Img, hint: usize, state: &State) -> Outcome {
    // Step 1: downscale the working image to ≤1280 px on the long edge.
    let work = fit_long_edge(img, 1280);

    // After a lock, the previous homography is tried first (§3.5.3
    // step 2); the full search runs only on lock loss.
    if let Some(lock) = state.lock {
        if lock.input_w == img.w && lock.input_h == img.h {
            match attempt(&work, lock.centres, lock.n, true, state.last_frame) {
                Outcome::None => {}
                other => return other,
            }
        }
    }

    // Step 2: finder search on a further 2× downscaled copy.
    let small = half(&work);
    let mut cands = find_finders(&small);
    for c in cands.iter_mut() {
        c.x *= 2.0;
        c.y *= 2.0;
        c.m *= 2.0;
    }
    cands.retain(|c| c.count >= 2);
    cands.sort_by(|a, b| b.count.cmp(&a.count));
    cands.truncate(16);
    if cands.len() < 3 {
        return Outcome::None;
    }
    // The variant (bottom-right) finder is searched for separately:
    // under perspective the fourth corner is NOT the parallelogram
    // completion of the other three, so it must be located from its
    // own pattern, not extrapolated.
    let mut vcands = find_variant_finders(&small);
    for c in vcands.iter_mut() {
        c.x *= 2.0;
        c.y *= 2.0;
        c.m *= 2.0;
    }
    vcands.retain(|c| c.count >= 2);
    let work_bin = binarize_adaptive(&work, 24, 10.0);
    let order = size_order(hint, state.lock.map_or(0, |l| l.n));

    // Step 3: geometry — choose the finder triple, fix rotation from
    // the variant corner, refine centres, confirm a size by step 4.
    // Random payload data produces many false finder candidates, so
    // triples are pre-filtered cheaply before any refinement: right
    // angle at the vertex, plausible leg ratio, and — the strong
    // discriminator — each leg must span exactly N−7 cells for some
    // grid size N at the candidates' own module-size estimates (a
    // real finder's m IS the symbol's cell size; a false cluster's
    // generally is not consistent with the leg it would imply).
    let mut triples: Vec<(usize, usize, usize)> = Vec::new();
    for vi in 0..cands.len() {
        for ai in 0..cands.len() {
            for bi in 0..cands.len() {
                if vi == ai || ai == bi || vi == bi {
                    continue;
                }
                let v = (cands[vi].x, cands[vi].y);
                let a = (cands[ai].x, cands[ai].y);
                let b = (cands[bi].x, cands[bi].y);
                let u = (a.0 - v.0, a.1 - v.1);
                let w = (b.0 - v.0, b.1 - v.1);
                let lu = (u.0 * u.0 + u.1 * u.1).sqrt();
                let lw = (w.0 * w.0 + w.1 * w.1).sqrt();
                if lu < 20.0 || lw < 20.0 {
                    continue;
                }
                if !(0.6..=1.7).contains(&(lu / lw)) {
                    continue;
                }
                let cos = (u.0 * w.0 + u.1 * w.1) / (lu * lw);
                if cos.abs() > 0.45 {
                    continue;
                }
                let leg_matches = |leg: f64, m1: f64, m2: f64| {
                    let m = (m1 + m2) / 2.0;
                    SIZES.iter().any(|&n| {
                        let cell = leg / (n - 7) as f64;
                        (cell - m).abs() <= 0.45 * m
                    })
                };
                if !leg_matches(lu, cands[vi].m, cands[ai].m)
                    || !leg_matches(lw, cands[vi].m, cands[bi].m)
                {
                    continue;
                }
                triples.push((vi, ai, bi));
            }
        }
    }
    // Prefer triples whose members were seen most often.
    triples.sort_by_key(|&(i, j, k)| {
        std::cmp::Reverse(cands[i].count + cands[j].count + cands[k].count)
    });
    triples.truncate(64);

    for &(vi, ai, bi) in &triples {
        let v = (cands[vi].x, cands[vi].y); // right-angle vertex = TL
        let a = (cands[ai].x, cands[ai].y);
        let b = (cands[bi].x, cands[bi].y);
        let u = (a.0 - v.0, a.1 - v.1);
        let w = (b.0 - v.0, b.1 - v.1);
        // In image coordinates (y down), TL→TR × TL→BL > 0 for an
        // unmirrored symbol; the cross product decides which leg is TR.
        let cross = u.0 * w.1 - u.1 * w.0;
        let (tr, bl) = if cross > 0.0 { (a, b) } else { (b, a) };
        let m_v = cands[vi].m;
        let tl = refine_centre(&work_bin, work.w, work.h, v.0, v.1, m_v);
        let tr = refine_centre(&work_bin, work.w, work.h, tr.0, tr.1, cands[ai].m.max(cands[bi].m));
        let bl = refine_centre(&work_bin, work.w, work.h, bl.0, bl.1, cands[ai].m.max(cands[bi].m));
        // The fourth corner: variant-finder detections near the
        // parallelogram completion (the completion is only a search
        // anchor — perspective moves the true corner well away from
        // it), with the completion itself as a last resort for mild
        // perspective, where the template refinement can lock on.
        let br_pred = (tr.0 + bl.0 - tl.0, tr.1 + bl.1 - tl.1);
        let lu = dist(tl, tr);
        let lw = dist(tl, bl);
        let radius = 0.45 * lu.min(lw);
        let mut br_options: Vec<(f64, f64)> = Vec::new();
        let mut near: Vec<&Cand> = vcands
            .iter()
            .filter(|c| dist((c.x, c.y), br_pred) <= radius)
            .collect();
        near.sort_by_key(|c| std::cmp::Reverse(c.count));
        for c in near.iter().take(4) {
            br_options.push((c.x, c.y));
        }
        br_options.push(br_pred);
        for &n in &order {
            let pitch = dist(tl, tr) / (n - 7) as f64;
            if pitch < 2.0 {
                continue;
            }
            for &br0 in &br_options {
                let mut centres = [tl, tr, bl, br0];
                match refine_br(&work, centres, n, pitch) {
                    Some(br) => centres[3] = br,
                    None => {
                        // A variant detection is already an accurate
                        // centre — try it unrefined. The bare
                        // parallelogram point without template
                        // support is not attempted: a wrong BR centre
                        // is exactly the failure finders_ok exists to
                        // reject, and skipping saves the attempt.
                        if br0 == br_pred {
                            continue;
                        }
                    }
                }
                match attempt(&work, centres, n, false, None) {
                    Outcome::None => continue,
                    other => return other,
                }
            }
        }
    }
    Outcome::None
}

// ---------------------------------------------------------------------------
// ABI and decoder state
// ---------------------------------------------------------------------------

#[derive(Clone, Copy)]
struct Lock {
    centres: [(f64, f64); 4],
    n: usize,
    /// Input (pre-downscale) frame dimensions the centres belong to;
    /// the lock is only reused for a frame of the same size, since
    /// the working-image coordinates derive from them.
    input_w: usize,
    input_h: usize,
}

#[derive(Default)]
struct State {
    result: Vec<u8>,
    result_sync: u32,
    result_size: u32,
    lock: Option<Lock>,
    last_frame: Option<(u8, usize)>, // (sync, payload length)
}

thread_local! {
    static STATE: RefCell<State> = RefCell::new(State::default());
}

#[no_mangle]
pub extern "C" fn grid_alloc(len: u32) -> *mut u8 {
    let mut buf = vec![0u8; len as usize];
    let ptr = buf.as_mut_ptr();
    std::mem::forget(buf);
    ptr
}

#[no_mangle]
pub extern "C" fn grid_dealloc(ptr: *mut u8, len: u32) {
    if !ptr.is_null() && len > 0 {
        unsafe {
            let _ = Vec::from_raw_parts(ptr, len as usize, len as usize);
        }
    }
}

/// Decode one luma frame. See the module docs for the ABI contract.
#[no_mangle]
pub extern "C" fn grid_decode(ptr: *const u8, width: u32, height: u32, size_hint: u32) -> i32 {
    if ptr.is_null() || width == 0 || height == 0 {
        return -1;
    }
    let len = width as usize * height as usize;
    let px = unsafe { std::slice::from_raw_parts(ptr, len) }.to_vec();
    let img = Img {
        w: width as usize,
        h: height as usize,
        px,
    };
    STATE.with(|cell| {
        let mut state = cell.borrow_mut();
        let outcome = decode_impl(&img, size_hint as usize, &state);
        match outcome {
            Outcome::Found(payload, sync, n, centres) => {
                let ret = payload.len() as i32;
                state.last_frame = Some((sync, payload.len()));
                state.result = payload;
                state.result_sync = sync as u32;
                state.result_size = n as u32;
                state.lock = Some(Lock {
                    centres,
                    n,
                    input_w: width as usize,
                    input_h: height as usize,
                });
                ret
            }
            Outcome::Same => -2,
            Outcome::None => -1,
        }
    })
}

#[no_mangle]
pub extern "C" fn grid_result_ptr() -> *const u8 {
    STATE.with(|cell| cell.borrow().result.as_ptr())
}

#[no_mangle]
pub extern "C" fn grid_result_len() -> u32 {
    STATE.with(|cell| cell.borrow().result.len() as u32)
}

#[no_mangle]
pub extern "C" fn grid_result_sync() -> u32 {
    STATE.with(|cell| {
        let s = cell.borrow();
        if s.last_frame.is_some() {
            s.result_sync
        } else {
            u32::MAX
        }
    })
}

#[no_mangle]
pub extern "C" fn grid_result_size() -> u32 {
    STATE.with(|cell| cell.borrow().result_size)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crc16_check_value() {
        assert_eq!(crc16(b"123456789"), 0x29B1);
    }

    #[test]
    fn capacity_figures_match_design() {
        // §3.5.1: ⌊(N² − 4N − 220)/8⌋ = 584 / 896 / 1272.
        assert_eq!(capacity(72), 584);
        assert_eq!(capacity(88), 896);
        assert_eq!(capacity(104), 1272);
        for &n in &SIZES {
            // Data-area cells = N² − 4N − 140 (finders 196 + timing
            // 4N − 56 removed); payload bits = that minus the header.
            assert_eq!(data_positions(n).len(), n * n - 4 * n - 140);
        }
    }

    /// Minimal encoder mirroring gridCodec.ts, for decoder tests.
    pub(crate) fn encode_matrix(payload: &[u8], sync: u8, n: usize) -> Vec<u8> {
        let mut cells = vec![0u8; n * n];
        for y in 0..n {
            for x in 0..n {
                if in_finder(n, x, y) {
                    cells[y * n + x] = finder_black(n, x, y) as u8;
                } else if is_timing(n, x, y) {
                    cells[y * n + x] = timing_black(n, x, y) as u8;
                }
            }
        }
        let code = SIZES.iter().position(|&s| s == n).unwrap() as u8;
        let mut header = [0u8; 10];
        header[0] = 0x43;
        header[1] = 0x47;
        header[2] = 1;
        header[3] = code;
        header[4] = (payload.len() & 0xff) as u8;
        header[5] = ((payload.len() >> 8) & 0xff) as u8;
        header[6] = sync;
        header[7] = 0;
        let crc = crc16(&header[..8]);
        header[8] = (crc >> 8) as u8;
        header[9] = (crc & 0xff) as u8;
        let positions = data_positions(n);
        let total_bits = HEADER_BITS + payload.len() * 8;
        for i in 0..positions.len() {
            if i < total_bits {
                let byte = if i < HEADER_BITS {
                    header[i >> 3]
                } else {
                    payload[(i - HEADER_BITS) >> 3]
                };
                let bit = (byte >> (7 - (i & 7))) & 1;
                let (x, y) = positions[i];
                cells[y * n + x] = bit;
            }
        }
        cells
    }

    pub(crate) fn render(cells: &[u8], n: usize, px_per_cell: usize) -> Img {
        // 1-cell white border around the symbol (rendered by the
        // tile; not part of the format).
        let size = (n + 2) * px_per_cell;
        let mut px = vec![255u8; size * size];
        for y in 0..n {
            for x in 0..n {
                if cells[y * n + x] == 1 {
                    for dy in 0..px_per_cell {
                        for dx in 0..px_per_cell {
                            let gx = (x + 1) * px_per_cell + dx;
                            let gy = (y + 1) * px_per_cell + dy;
                            px[gy * size + gx] = 0;
                        }
                    }
                }
            }
        }
        Img {
            w: size,
            h: size,
            px,
        }
    }

    #[test]
    fn synthetic_round_trip_all_sizes() {
        for (idx, &n) in SIZES.iter().enumerate() {
            let len = [517usize, 817, 1217][idx];
            let payload: Vec<u8> = (0..len).map(|i| ((i * 37 + 11) % 251) as u8).collect();
            let cells = encode_matrix(&payload, 42, n);
            let img = render(&cells, n, 6);
            let state = State::default();
            match decode_impl(&img, 0, &state) {
                Outcome::Found(bytes, sync, size, _) => {
                    assert_eq!(size, n);
                    assert_eq!(sync, 42);
                    assert_eq!(bytes, payload);
                }
                _ => panic!("decode failed for grid size {}", n),
            }
        }
    }

    #[test]
    fn blank_image_is_an_erasure() {
        let img = Img {
            w: 320,
            h: 240,
            px: vec![200u8; 320 * 240],
        };
        let state = State::default();
        assert!(matches!(decode_impl(&img, 0, &state), Outcome::None));
    }
}







