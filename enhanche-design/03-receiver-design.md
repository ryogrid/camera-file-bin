# 03 — Receiver Design

Status: design for implementation. Companion documents:
`01-transfer-format.md` (wire protocol — normative), `02-sender-design.md`,
`04-ui-design.md`, `06-carrier-evaluation.md`.

This document specifies the receiving half of the redesigned transfer:
the carrier decoder layer, camera handling, the decode loop, the
reassembly engine, receiver controls and states, and error handling.

It replaces the current `src/components/Receiver.tsx` design, whose
known defects are: decoding by `html5-qrcode` (ZXing-JS) on a 3 fps
internal loop with a fixed 350×350 `qrbox` crop (frames outside the box
are invisible; most of the sensor is wasted), payloads returned as
decoded *strings* (binary frames are impossible), metadata taken from
whichever shard happens to arrive first and trusted without integrity
checks, reconstruction attempted from a JSON/base64 shard model with
duplication instead of erasure coding, and all state held in the
component, so switching tabs throws the session away.

---

## 1. Architecture

Like the sender, the receiver is framework-free TypeScript held by the
App: a `ReceiverEngine` (session/reassembly state) and a
`CameraController` (stream + decode loop). React components are views
over engine state. Nothing above the decoder layer knows which
symbology is on screen: the camera pipeline produces candidate byte
strings, the frame codec (`protocol/format.ts`, from 01) validates
them, and the engine collects them. That separation is what makes §8
possible.

```
src/
  protocol/
    format.ts          frame codec (parse/validate) — shared with sender
    crc32.ts           CRC-32 (IEEE) — shared
    rs.ts              Reed–Solomon over GF(256): decodeBlock() — shared
  carrier/
    carrier.ts         CarrierDecoder interface + registry (decoder half)
  decoder/
    decoder.ts         DecodePipeline: the §4.3 chain + decoder factory
    zxingDecoder.ts    ZXing-WASM decoder (QR / Aztec)
    barcodeDetectorDecoder.ts  BarcodeDetector fast path (optional, §4)
  engines/
    cameraController.ts  getUserMedia ladder, track controls, decode loop
    prefilter.ts         frame-change detection on downscaled luminance
    receiverEngine.ts    sessions, block collection, RS decode, assembly
  components/
    Receiver.tsx         view only
```

```ts
export interface ReceiverState {
  camera: CameraStatus;           // off | starting | on | denied | absent
  session: SessionState | null;
  stats: DecodeStats;
  pendingSessionPrompt: { sessionId: number; fileName?: string } | null;
  error: ReceiverError | null;
}

export interface SessionState {
  sessionId: number;
  meta: MetaInfo | null;          // null until a META frame validates
  blocksDone: number;
  blockCount: number | null;      // null until META
  framesHeld: number;             // distinct valid frames, all blocks
  framesNeeded: number | null;    // Σ (K_b − held_b) over incomplete blocks
                                  // (K_b and held_b per §7.3)
  missingBlocks: BlockGap[];      // condensed, §7.6
  etaSeconds: number | null;
  phase: 'collecting' | 'verifying' | 'complete' | 'hash-mismatch';
  result: { name: string; size: number; url: string } | null; // when complete
}
```

---

## 2. The decoder layer: `CarrierDecoder`

```ts
// carrier/carrier.ts (decoder half; encoder half in 02 §5.1)
export interface CarrierDecoder {
  readonly id: string;                       // 'zxing' | 'native' | 'grid-v1' | …
  init(): Promise<void>;                     // load WASM etc.; idempotent
  // Inspect one captured camera frame. Returns the raw payload bytes
  // of the first decodable symbol, or null. Implementations must not
  // throw for "no symbol present" — that is the normal case.
  decode(frame: CapturedFrame): Promise<Uint8Array | null>;
  dispose(): void;
}

export interface CapturedFrame {
  data: ImageData;                 // full-resolution capture (see §6.1)
  width: number; height: number;
  timestamp: number;               // performance.now() at capture
}
```

Contract notes:

- Decoders return **bytes**, never strings. A decoder that can only
  yield text (§4) is an accelerator in front of a byte decoder, not a
  `CarrierDecoder` on its own.
- A returned payload is a *candidate*: it becomes a frame only after
  `protocol/format.ts` validates magic, version, lengths, and CRC-32.
  Decoder output is never trusted directly — this is what makes
  lossy fast paths and experimental custom carriers safe to try.
- Multiple decoders can be chained by `DecodePipeline` in the
  normative attempt order of §4.3. The engine sees one pipeline.

---

## 3. Primary decoder: ZXing-WASM

### 3.1 Choice

The primary decoder is **`zxing-wasm`** — the ZXing-C++ library
compiled to WebAssembly. It is the decoder for **all standard
symbologies this app uses: it reads QR Code and Aztec** (and other
formats besides), so one decoder serves every library-based carrier
the sender can emit; the sender-side encoder is the per-carrier piece
(`02 §5.2`). ZXing-C++ is substantially faster and more robust than
ZXing-JS (the engine inside `html5-qrcode`) on large, dense,
perspective-distorted codes — exactly the failure mode of the current
implementation at 1000+ byte payloads — because it is native code with
a mature binariser and detector, and it returns the payload as raw
bytes (`result.bytes`), which the binary format requires.

Configuration: restrict `readBarcodes` to the formats the sender can
emit — **`[QRCode, Aztec]`**, per the normative pipeline of §4.3 (the
receiver does not advertise Data Matrix: the sender cannot produce
it, 06 §4.4) — to keep per-attempt cost down and avoid false positives
from other symbologies in the scene; `tryHarder: true` (the channel
tolerates a few extra ms per attempt — see the loop budget in §6.2);
no character-set guessing (bytes are used verbatim).

### 3.2 WASM asset handling (Vite + GitHub Pages)

The decoder is useless if its `.wasm` is fetched from a CDN at runtime
(the app must work offline once loaded, and GitHub Pages hosting must
be self-contained):

- Import the reader WASM through Vite's asset pipeline:
  ```ts
  import zxingWasmUrl from 'zxing-wasm/reader/zxing_reader.wasm?url';
  import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader';
  prepareZXingModule({ overrides: { locateFile: (path) =>
    path.endsWith('.wasm') ? zxingWasmUrl : path } });
  ```
  (Exact export names follow the pinned `zxing-wasm` version — the
  current release line is **v3.x** (3.1.x) at design time, whose
  module-override entry point is `prepareZXingModule`; the wrapper in
  `decoder/zxingDecoder.ts` is the only file that knows them. Note
  that v3 re-based the *writer* API (`writeBarcode`, used sender-side
  for Aztec — 06 §5.1) on zint, and its changelog flags that API as
  still in review; 06 §5.3's round-trip gate is the mitigation.)
- `?url` makes Vite emit the binary into `dist/assets/` with a hashed
  name and hands back its URL; with the project's `base: './'` the URL
  is relative, so it resolves correctly from the GitHub Pages project
  path. The WASM (~1 MB) is far above Vite's inline limit and is never
  base64-inlined.
- `init()` awaits module instantiation once, lazily on first camera
  start, and surfaces failure as a fatal decoder error (§10) — never
  as a silent "no frames arrive".
- No runtime network dependency: after page load, decoding works fully
  offline. (A service worker / precache is out of scope; the point is
  only that *we* add no CDN dependency.)

### 3.3 Why `html5-qrcode` is removed

Briefly, per the evaluation: (1) it wraps ZXing-JS, markedly slower
and weaker on dense codes than ZXing-C++; (2) its public configuration
model is the constraint — a fixed internal scan loop (here 3 fps) and
the `qrbox` crop model that discards most of the frame; (3) it returns
decoded **text** only, which cannot carry the binary format at all;
(4) it owns the camera/DOM in ways that fight the App-held-engine
architecture. It leaves `package.json`; nothing else in the redesign
depends on it.

---

## 4. Optional fast path: BarcodeDetector

### 4.1 Role

Where the platform provides `BarcodeDetector` (Chrome/Edge on Android
and desktop; feature-detect `'BarcodeDetector' in window` and confirm
`qr_code` — and, if offered, `aztec` / `data_matrix` — in
`getSupportedFormats()`), it runs as an accelerator **in front of**
ZXing-WASM: it is hardware/OS-accelerated and typically answers in
< 1 ms, so on capable devices most frames never reach the WASM
decoder.

### 4.2 The binary caveat, and the CRC guard

`BarcodeDetector` exposes only `rawValue`, a **string**. For byte-mode
symbols containing arbitrary binary, the platform's string decoding
(UTF-8) can be lossy — bytes that are not valid UTF-8 may be replaced,
silently corrupting the payload. The design therefore treats the fast
path as *untrusted*, which the architecture makes safe:

1. Candidate string → re-encode with `TextEncoder` → candidate bytes.
2. Candidate bytes go through the normal frame validation
   (magic/version/length/**CRC-32**). A mangled payload fails CRC with
   probability ≈ 1 − 2⁻³² and is discarded.
3. **On CRC failure of a fast-path candidate, the same captured frame
   is still run through ZXing-WASM before being dropped** — the symbol
   was demonstrably present and decodable; only the string conversion
   failed. The pipeline (§4.3) implements this fall-through, so the
   fast path can only ever *save* time, never lose a frame the primary
   decoder would have caught.

If a device's `BarcodeDetector` proves byte-exact for a symbol (CRC
passes), its result is used directly — no double decode.

### 4.3 Pipeline (normative)

The per-frame decoder chain is specified **here, once**; `05` and
`06` reference this order and do not restate variants of it. For each
captured frame that passes the prefilter (§6.2), the pipeline tries,
in order, with early exit on the first candidate that validates as a
frame (§2) — the Grid stage's chromatic mode (step 3) is the one
exception, since it can return up to three frames from one capture:

1. **Stickiness** — the decoder that produced the most recent valid
   frame. A session uses one carrier throughout in practice, so the
   likely decoder is tried first.
2. **BarcodeDetector fast path** (§4.1–4.2), where available. On a
   CRC failure of its candidate, the same captured frame falls
   through to the remaining decoders — the fast path can save time
   but never lose a frame (§4.2).
3. **Grid decoder** (§8), when the grid carrier is registered: the
   cheapest per-frame attempt (~1–3 ms), so it precedes the general
   decoder. The stage first attempts the capture's luminance — mono
   Grid, and the luma of a colour symbol. **The chroma test is
   decisive, not the luminance result:** if the capture is
   chromatic, the stage splits the capture into its R, G, and B
   planes and attempts the Grid decoder on each plane as a
   luminance image (the `grid-color` carrier, 06 §3.6), **whether
   or not the luminance attempt succeeded**, and returns every
   frame that validates (up to three frames from one capture, plus
   a possible luminance delivery), each going through the normal
   validation and dedup (§6.4) independently — dedup absorbs any
   frame delivered twice, once via the luminance attempt and once
   via its plane. Only for a **non-chromatic** capture does the
   luminance attempt alone decide, with the pipeline's usual early
   exit. A capture is chromatic when the mean absolute inter-plane
   difference — (|R−G| + |G−B| + |R−B|)/3 averaged over the
   capture's pixels — exceeds `CHROMA_PLANE_THRESHOLD` (10 on a
   0–255 scale): a monochrome symbol photographs with
   near-identical planes, so the test is what keeps mono symbols
   from costing three extra plane attempts per capture. A
   multi-frame Grid result counts as **one** showing-attempt for
   §6.2's attempt budget and stop rules: the budget is spent per
   capture taken to the pipeline, not per frame the Grid stage
   returns.
4. **zxing-wasm** (§3), restricted to formats `[QRCode, Aztec]`.

```
CapturedFrame ─▶ prefilter (§6.2) ─▶ last-successful decoder ─▶ CRC ok ─▶ engine
                                            │ miss/fail            ▲
                                            ▼                      │
                              BarcodeDetector ─▶ Grid ─▶ zxing ────┘
```

`DecodePipeline` (`decoder/decoder.ts`) owns the chain and the stats
counters of §6.5. Which decoders *exist* is an availability question,
separate from this per-frame order: if the zxing-wasm module fails to
load, the chain degrades to whatever remains (BarcodeDetector and/or
Grid) and the state notes the reduced decoder set; if no decoder can
run at all, that is the fatal `DecoderError` of §10.

---

## 5. Camera

Owned by `CameraController`, which is held by the App alongside the
engine (so the stream survives panel switches, §7.7) and exposes
`attach(videoEl)` / `detach()` for the view's `<video>` element.

### 5.1 Constraint ladder

`getUserMedia` is attempted with progressively weaker constraints
until one succeeds; `ideal` (not `exact`) is used so a near miss does
not burn a ladder step:

1. `{ video: { width: { ideal: 1920 }, height: { ideal: 1080 },
   facingMode: { ideal: 'environment' } } }`
2. `{ video: { width: { ideal: 1280 }, height: { ideal: 720 },
   facingMode: { ideal: 'environment' } } }`
3. `{ video: { facingMode: { ideal: 'environment' } } }`
4. `{ video: true }`

Resolution matters more than frame rate for dense codes: a 1080p
frame of the Fast profile's 117-module QR code (01 §9.3, version
25-L) gives on the order of 7 sensor pixels per module at typical
framing; 720p is the acceptable floor, and the ladder prefers
dropping to it over failing. If a specific camera was chosen (§5.3),
`deviceId: { exact: id }` replaces `facingMode` in every step.

### 5.2 Track controls

After the stream starts, capabilities are read once
(`track.getCapabilities()`, guarded — Safari's support is partial):

- **Continuous autofocus / auto-exposure**: if `focusMode` includes
  `'continuous'`, apply `applyConstraints({ advanced: [{ focusMode:
  'continuous' }] })`; same for `exposureMode`. Best-effort, failures
  ignored (defaults on most devices are already continuous).
- **Torch**: if `capabilities.torch === true`, the view shows a torch
  toggle; toggling applies `applyConstraints({ advanced: [{ torch:
  on }] })`. Torch state is controller state (snapshot), reset to off
  when the stream stops. Torch is the single most effective aid for
  screen glare and is surfaced prominently, not buried in settings.

### 5.3 Camera selection

After permission is granted, `enumerateDevices()` labels become
available; if more than one `videoinput` exists, the view shows a
camera selector (label, falling back to "Camera N"). Switching stops
the current stream and re-runs the ladder with the chosen `deviceId`.
The selection persists for the page session (not across reloads).

### 5.4 Camera states

`off → starting → on`, plus terminal-until-retry states surfaced in
the snapshot: `denied` (`NotAllowedError`: show how to re-enable
camera permission for the site; offer a retry button — the browser
will not re-prompt automatically), `absent` (`NotFoundError`, or the
ladder exhausts: "No camera was found on this device"), and a generic
`error` with the exception name for anything else. Starting the camera
requires a user gesture context (button click) on some mobile
browsers, so start/stop are always explicit controls, never automatic
on mount.

---

## 6. Decode loop

### 6.1 Sampling

The loop is driven by `requestAnimationFrame` on the controller.
Sampling is driven by the camera's own frames — up to **30 captures
per second** — with two gates before any decode work:

- **New-frame gate**: sample only when `video.currentTime` differs
  from the last sampled value (a genuinely new camera frame) and
  `video.readyState ≥ 2`.
- **Rate gate**: at most 30 fps sampling (≥ 33 ms between captures).
  Sender profiles top out at 12 fps, so a 30 fps camera photographs
  each showing two to three times; §6.2 turns those repeated
  sightings into multiple decode attempts per showing instead of
  discarding them.

Capture draws the video to an offscreen canvas at native stream
resolution, capped at 1920 px on the long edge (beyond that, decode
cost grows faster than accuracy). By default the full frame is
decoded — **no fixed crop**: the old fixed `qrbox` is gone; the
sender may be anywhere in view, at any reasonable angle, and ZXing's
detector handles location. Once a symbol has been localized,
attempts crop to a region of interest instead (§6.3).

Attempts run one at a time: a new attempt starts only after the
previous one finishes. An implementation MAY run up to two attempts
concurrently (W = 2) on devices whose single-attempt latency
approaches the showing's dwell time (83 ms at Fast); the per-showing
bookkeeping of §6.2 is unaffected. W = 2 is an option for slow
devices, not a requirement.

### 6.2 Frame-change prefilter and per-showing attempts

Most captures are near-identical to the previous one (the sender holds
each frame for 83–167 ms; the camera produces 30–60 fps). Decoding all
of them wastes battery and CPU — but attempting each showing only
*once* wastes the channel's best error-correction resource: a second
capture of the same showing — not an independent photograph (it
shares the showing's blur, angle, and lighting; 00 §7.3), but
differing in noise and micro-jitter — often decodes when the first
did not. Measured
decode costs make the extra attempts affordable — QR ≈ 16 ms and
Grid ≈ 16 ms per attempt at 1080p, essentially independent of symbol
density. The prefilter (`prefilter.ts`) therefore manages **attempts
per showing**, not just change detection. It computes, per capture, a
cheap signature on a **downscaled luminance thumbnail** (48×27,
grayscale, drawn from the same video element): per-cell luminance
plus the mean; distance between signatures is the mean absolute
difference.

Bookkeeping rules (normative for the loop):

- The signature store records the last **actually attempted**
  capture. A capture that is not attempted — because an attempt is
  already in flight, or because it is judged a repeat (below) — MUST
  NOT update the store. Otherwise a showing that appears while a
  long decode is running would be marked consumed without ever being
  attempted.
- A capture whose distance from the last attempted capture's
  signature is < ε is a **repeat**: it is skipped, no decoder runs.
  **ε = 3**, the mean absolute per-cell luminance difference between
  signatures (luminance on a 0–255 scale, over the 48×27 thumbnail).
  This is the implementation's `CHANGE_EPSILON` in `prefilter.ts`:
  static-scene sensor noise moves the mean by ≲ 1, while any sender
  frame change moves it by tens (the code fills a large part of the
  thumbnail, so a frame change moves many cells) — 3 is
  conservative, and can only ever cost a wasted decode, never a
  missed frame.
- A capture that is not a repeat is a candidate attempt. It MUST be
  attempted if it is the first capture of a new **showing** — a group
  of captures whose signatures stay within ε_show of the showing's
  first attempted signature, where **ε_show = 12** in the same units
  (4·ε): re-photographs of one showing (different blur, noise, and
  micro-angle) differ by single digits, a different code by tens,
  so 12 separates the two regimes with margin on both sides. A later
  capture of the *same* showing SHOULD be attempted when the previous
  attempt on that showing failed and the capture differs materially
  from the attempted one (distance ≥ ε from the last attempted
  signature — a different photograph, not a re-read of the same one).
- **Attempt budget: at most 3 attempts per showing.** Attempts for a
  showing stop as soon as any attempt yields a valid frame, and a
  capture that starts a new showing resets the budget.

The prefilter never *accepts* anything; it only declines work. Its
failure mode is decoding a capture it could have skipped (wasted ms),
never missing a new frame — a changed sender frame changes the
thumbnail massively. ε (= 3, `CHANGE_EPSILON`), ε_show (= 12), the
budget, and the thumbnail size are constants in `prefilter.ts`,
covered by unit tests with synthetic thumbnails, including the
skipped-decode bookkeeping case above.

### 6.3 Region of interest

Full-frame decoding is the default because the symbol's location is
unknown at first. After the first successful decode localizes a
symbol — every decoder in §4.3 reports, or can be made to report,
the symbol's bounding box (ZXing from its result's position points,
Grid from its lock geometry) — subsequent attempts SHOULD crop the
capture to that bounding box expanded by a **10 % margin** on each
side before the decoders run. Cropping cuts per-attempt cost roughly
in proportion to the discarded area and removes background texture
that can false-lock a detector.

ROI discipline:

- The ROI is a hint, not a commitment: an attempt that fails on the
  cropped image is retried on the **full frame** before the capture
  is given up (the retry counts against the §6.2 attempt budget).
- The ROI is **reset** to the full frame after 3 consecutive
  **attempted** captures with no successful decode (captures the
  prefilter skipped do not count — the counter advances only when
  the pipeline actually ran on the capture), or when the prefilter
  detects gross motion — signature distance **> 2·ε_show = 24**
  across the whole thumbnail (the sender device moved).
- Decoders that accept an ROI use it via the `wantsRoi` capability
  flag (§8); decoders that do not are simply handed the cropped
  capture as their input image. Cropping happens in the controller,
  before the pipeline, so no decoder cooperation is required.

### 6.4 Dedup

Validated frames are deduplicated by the engine on the key
`(sessionId, type, blockIndex, frameIndex)` (META: `(sessionId, meta)`).
Duplicates are expected and constant — the sender cycles, the camera
oversamples — and are counted in stats but otherwise dropped before
any state change. Dedup happens **after** CRC validation (a corrupted
re-read of a frame we lack must not mark the slot filled; a corrupted
re-read of a frame we hold is just a CRC failure stat).

### 6.5 Stats

`DecodeStats` in the snapshot, updated ~2×/s: sampling fps, decode
attempts/s, **hit rate** (frames yielding a validated payload /
attempts), duplicates seen, CRC failures, fast-path vs primary split.
These are shown in a collapsible diagnostics line in the view — they
are how a user (or a bug report) can tell "camera can't resolve the
code" (attempts high, hits zero) from "sender not in view" (attempts
≈ 0 because the prefilter sees no change… plus hits zero). Stats are
diagnostics, not progress; §9 keeps them visually subordinate.

---

## 7. Reassembly engine

### 7.1 Per-session state

```ts
interface SessionRecord {          // engine-internal; §1's SessionState
  sessionId: number;               // is the snapshot derived from it
  meta: MetaInfo | null;
  blocks: BlockState[];            // sized by META when known
  pending: Map<string, Frame>;     // frames held before META (§7.2)
  phase: 'collecting' | 'verifying' | 'complete' | 'hash-mismatch';
  assembled: Uint8Array | null;    // during/after verification only
  startedAt: number;
  acquisitions: number[];          // timestamps of new-frame accepts (ETA)
}

interface BlockState {
  data: Map<number, Uint8Array>;   // DATA frame index -> payload
  parity: Map<number, Uint8Array>; // PARITY index -> payload
  decoded: boolean;
  chunks: Uint8Array[] | null;     // K_b chunk payloads once decoded
}
```

DATA and PARITY frames are held in **separate maps**: per 01 §4.2–4.3
they are different frame types with independent index spaces (DATA
`0..K−1`, PARITY `0..255−K`), so a single map keyed by bare frame index
would make DATA frame *i* and PARITY frame *i* collide and overwrite
each other. PARITY indices are not bounded by META's M: from cycle 2
the sender emits extended parity with indices continuing past M
(01 §§7, 8.2), and the `parity` map accepts them. The per-block slot
space is therefore K DATA + (256 − K) PARITY = 256 slots in total;
actual storage stays far below that bound because the decode
trigger (§7.3) fires as soon
as `K_b` distinct frames are held, and a decoded block's parity
payloads are freed. A block's *held count* is
`data.size + parity.size` — distinct **real** frames only; the last
block's virtual chunks are never stored (§7.3).

One session is *active*. Frames for a different session ID go through
§7.5. Memory is bounded by the 64 MiB file cap (`02 §2.3`) plus the
parity payloads held for incomplete blocks (per block, bounded by
the slot space above and the §7.3 decode trigger); the held payloads are the file
bytes themselves, not copies of copies — the assembled file is built
by concatenating block data at completion, transiently doubling peak
memory to ≤ 2× file size + ε, acceptable at the cap.

**Implementation limits on META.** Independently of 01 §4.1's
field-range rules, the engine ignores a META that declares a file
size above the shared 64 MiB cap (`MAX_FILE_SIZE`; the sender
enforces the same cap at intake, `02 §2.3`) or a block count above
1,000,000. These are defensive bounds against a corrupt or hostile
sender exhausting receiver memory: a conforming sender never trips
them, and the block-count bound can only fire on a META lying about
its own parameters — 1,000,000 blocks at the smallest block span
(500 B payload × K 16) would already describe an 8 GB file, far
beyond the size cap.

### 7.2 Frames before META

A receiver can start mid-cycle and collect data frames before any META
showing. Those frames are self-describing enough to file (session,
block, frame index, payload are all in the frame header), so the
engine **buffers them in `pending`**, keyed by the §6.4 dedup key,
instead of dropping them. The buffering model is exactly 01 §8.2's:
buffers are kept **per session ID** (01 speaks of a session buffer per
session; `pending` here is that buffer's pre-META part):

- Cap, per session buffer: at most 2,048 pending frames or 8 MiB of
  payload, whichever first (beyond that, new frames for that session
  are ignored until META arrives — a pathological bound that real
  cycles, where META appears at least every 2 s of sender time, never
  approach).
- When META validates, `pending` frames for that session are adopted
  into their blocks (frames whose block/frame indices fall outside
  META's plan — e.g. a colliding session ID from a different sender —
  are dropped at adoption), and `pending` is cleared.
- Buffers for sessions that are never adopted are bounded as 01 §8.2
  prescribes: when a **third** distinct session ID appears, the
  *oldest* unadopted session's buffer is discarded. (A second
  META-less session does not displace the first.)

### 7.3 Block completion and RS decode

Let `K_b` be block `b`'s **real data-chunk count**: `K` for blocks
`0..B−2`, and `K′ = C − (B−1)·K` for the last block (01 §5.2). Per
01 §5.3, the last block's missing chunk positions `K′..K−1` are
*virtual chunks* — all-zero, known in advance — so they count as
received without ever being transmitted.

The decode trigger is therefore uniform: **when a block's held count
(§7.1: distinct real frames, DATA and PARITY together) reaches `K_b`
and the block is not yet decoded**, the engine runs `rs.decodeBlock`,
supplying the virtual chunks as known zero rows alongside the held
frames — `K_b` real frames plus the `K − K_b` virtual frames (zero
for full blocks) make the K frames 01 §6.3 requires:

- If all `K_b` data frames are present, "decode" is a no-op copy (the
  common case on a clean channel — no GF math at all).
- Otherwise, Reed–Solomon erasure decoding over GF(256) reconstructs
  the missing data payloads from whichever `K_b` real frames are
  held (plus the virtual zero rows, last block only).

**Worker decision: main thread in v1.** Cost bound per block: solving
the `K×K` system is `O(K³) ≈ 3.3×10⁴` GF operations (once, K ≤ 32),
and applying it to the payloads is `O(K² · P) ≤ 32 · 32 · 1200 ≈
1.2×10⁶` GF multiply-adds — with log/exp tables this measures in the
low single-digit milliseconds, and it happens **at most once per
block**, i.e. a handful of times per second at theoretical peak
acquisition and far less in practice. A Web Worker would add
structured-clone copies of every payload in and out, async plumbing
in the engine's hot path, and a second build artifact — cost with no
user-visible benefit at these numbers. `protocol/rs.ts` is therefore
a pure synchronous module in v1; because the engine calls it through a
single function boundary, moving it behind a worker later is a local
change if profiling ever justifies it. (SHA-256 verification, §7.4,
is async WebCrypto and off the critical path by construction.)

Decoded block data is retained (in `chunks`) and the block's `parity`
payloads are freed (data payloads that are part of the block are
retained by reference as the block data, not copied).

### 7.4 Completion and verification

When every block is `decoded`:

1. Phase → `verifying`. Concatenate block data in order, truncate to
   META's file size.
2. `crypto.subtle.digest('SHA-256', assembled)` and compare to META's
   whole-file hash.
3. **Match** → phase `complete`: build a `Blob` (type = META MIME),
   create an object URL, and expose it in the state; the view offers
   an explicit **Save file** button (04 §5.5). Saving is never
   automatic — the old app's auto-download is removed, because mobile
   browsers variously block or bury programmatic downloads. The
   engine ignores further frames for this session, and the camera
   stops automatically 1 s after completion unless the user presses
   Receive another first (04 §5.5).
4. **Mismatch** → phase `hash-mismatch`: the session's state is
   **discarded in full** — the assembled bytes, the collected frames,
   the block state, and the META itself (01 §8.4) — and the view
   explains, in plain language, that the collected data failed its
   integrity check — which in practice means frames from two
   different transfers were mixed (session collision) or the sender's
   file changed mid-run — and invites a fresh attempt (§10). Nothing
   is downloaded. Because the META is discarded too, frames that
   arrive afterwards under the same session ID are treated as the
   start of a fresh transfer: a re-sent META is adopted, not ignored
   as a duplicate of the discarded one. (The discarded file's name is
   retained outside the session state, for the mismatch panel's
   wording only.) A hash mismatch after full RS reconstruction should
   be vanishingly rare; treating it as fatal-and-explained, rather
   than silently retrying forever, is deliberate.

### 7.5 Session switch

If frames arrive with a session ID different from the active
session's:

- Active session empty (no frames, no META) or `complete`: switch
  silently — the new session becomes active.
- Active session has progress and is incomplete: the engine keeps
  collecting the **active** session, buffers the new session's frames
  in that session's own pending buffer (per-session buffers and caps,
  §7.2), and raises `pendingSessionPrompt` ("A different file is
  being sent — switch to it?"). **Switch** discards the active
  session and adopts the pending one; **Keep** discards that
  session's pending buffer and suppresses prompts for that session
  ID for 30 s (so a sender cycling in the background doesn't nag). If
  the active session completes while a prompt is pending, the prompt
  converts to an offer to receive the new file.
- The prompt is a non-modal banner in the view; the camera never
  stops for it.

### 7.6 Progress reporting to the view

From `SessionState` (§1): blocks done/total, per-block grid state
(the view renders the block/chunk grid per `04-ui-design.md`: each
block a cell, filled by fraction `held_b / K_b`, solid when decoded),
frames still needed (`framesNeeded`), and a **missing-block summary**:
the incomplete blocks as condensed ranges with counts, e.g.
"Blocks 41–47, 52 missing · closest: block 52 needs 1 more frame".
The summary lists at most the first 8 gaps plus a total, to stay
readable for large files.

**ETA**: from `acquisitions` (timestamps of accepted *new* frames),
rate = accepts in the trailing 60 s window (min 10 s of data, else
`null` → the view shows "estimating…"). `etaSeconds = framesNeeded /
rate`. It is recomputed on each snapshot emission and naturally
accounts for parity (a block short of K by 1 needs 1 frame, whatever
kind). ETA is labelled an estimate; when the camera loses the sender,
the window drains and ETA returns to `null` rather than freezing at a
stale number.

### 7.7 Persistence across tab switches

The engine and camera controller are held by the App (04), not by
`Receiver.tsx`. Switching between Send/Receive panels hides the panel
(the view unmounts or is `display:none` per 04's direction — either
way the engine is unaffected): session state, collected frames, and
stats survive; the `<video>` element re-attaches to the same stream on
return. If the *browser tab* is hidden, rAF stops and sampling pauses;
the stream and session persist, and sampling resumes on visibility.
Only an explicit Reset (§9), a session switch (§7.5), a hash mismatch
(§7.4), or a page reload clears a session. (Persisting a session
across reloads — e.g. IndexedDB — is explicitly out of scope for v1.)

---

## 8. Custom carriers: where they plug in

A purpose-built symbology (e.g. a high-density grid code designed for
screen→camera transfer, implemented in C/C++/Rust and compiled to
WASM because no suitable library exists) integrates **only** at the
decoder layer:

- It ships a `CarrierDecoder` implementation
  (`decoder/<name>Decoder.ts`) whose `decode()` hands the
  `CapturedFrame`'s pixels to its own WASM module — loaded exactly
  like §3.2 (Vite `?url` asset, `locateFile` override or the module's
  equivalent, no CDN, offline after load) — and returns the payload
  bytes or `null`.
- It registers in the decoder registry, and `DecodePipeline` (§4.3)
  places it in the normative attempt order — after the
  BarcodeDetector fast path, before zxing-wasm. There is no receiver
  carrier setting (04 §4.3.1): every registered decoder is attempted
  on every frame, in that order.
- The Grid decoder doubles as the `grid-color` decoder (06 §3.6):
  in the pipeline's Grid stage, a chromatic capture is split into
  its R, G, and B planes (§4.3 step 3) and the same decoder is
  called once per plane, each call receiving that plane as a
  luminance buffer. Colour support is a property of the Grid stage,
  not a separate module or registry entry, and no colour code enters
  the decoder itself.
- **Everything else is carrier-independent and unchanged**: the camera
  ladder and track controls (§5), sampling and the frame-change
  prefilter (§6.1–6.2 — the prefilter operates on luminance, not on
  symbol structure), CRC validation, dedup (§6.4), session handling,
  RS reassembly, verification, and UI (§7, §9). A custom carrier
  that needs a different capture treatment (e.g. a region of interest
  or a minimum resolution) declares it through optional decoder
  capability flags (`wantsRoi?`, `minLongEdgePx?`) on the
  `CarrierDecoder` interface; the controller honours flags, it does
  not branch on decoder IDs. (The ROI mechanism the `wantsRoi?` flag
  plugs into is §6.3.)

The same holds in mirror image on the sender side (`02 §5.2`): a
custom carrier adds a `CarrierEncoder`, and the engine, schedule, and
timing never learn its name.

---

## 9. Controls and states

Controls (view ↔ engine/controller):

- **Start camera / Stop camera** (explicit, §5.4). Stopping the camera
  does not clear the session.
- **Torch toggle** (visible only when the track supports it, §5.2).
- **Camera selector** (when > 1 camera, §5.3).
- **Reset session** — clears the active session and any pending
  prompt; confirmed inline if a session has progress (the button
  turns into "Discard N frames?" for 3 s rather than opening a modal).
- (No carrier selector: the receiver attempts every shipped carrier
  automatically — 04 §4.3.1, §8.)
- On completion: **Save file** button (explicit only — no automatic
  download attempt, §7.4) and **Receive another file** (= Reset).

State summary shown at all times: camera state; session phase
(Waiting for sender / Collecting / Verifying / Complete / integrity
error); file name and size once META is known (before META: "Receiving
frames — waiting for transfer information…"); progress bar in blocks;
frames still needed; ETA; missing-block summary (§7.6); diagnostics
line (§6.5), collapsed by default.

The old app's "✓ QR Code Read!" flash is replaced by a subtle,
persistent last-frame indicator in the diagnostics line (time since
last new frame) — flashing chrome near the camera view does not help
the user aim and is dropped.

---

## 10. Error handling

Inline status regions only; no `alert()`, and decode failures of
individual frames are never errors (they are the loop's normal case).

| Condition | Behaviour |
|---|---|
| Camera permission denied | `denied` state with re-enable instructions + retry (§5.4) |
| No camera / ladder exhausted | `absent` state; engine still allows Reset/viewing a completed result |
| Decoder WASM fails to load/instantiate | Fatal `DecoderError`: "The code reader could not be loaded." + reload hint; camera not started |
| Hash mismatch at completion | Session discarded, plain-language explanation, invite retry (§7.4) |
| Session collision (frames from two senders) | Handled by §7.5 prompt; unadopted foreign frames dropped at META adoption (§7.2) |
| Stream ends unexpectedly (device unplugged) | Camera → `off` with notice "Camera disconnected"; session state retained; Start re-runs the ladder |
| Tab hidden | Not an error; sampling pauses, resumes on return (§7.7) |

---

## 11. What is removed from the current implementation

- `html5-qrcode` (decoder, camera owner, and DOM manager) — replaced
  by §3 + §5; removed from `package.json`.
- JSON shard parsing, base64 payloads, first-shard metadata trust,
  `index % totalShards` duplicate mapping, and download-on-threshold
  logic (`Receiver.tsx`, `fileUtils.ts`) — replaced by
  `protocol/format.ts` validation, META-driven session state, RS
  reconstruction, and
  SHA-256-verified download (§7).
- Component-held session state — replaced by the App-held engine
  (§7.7).
- Fixed 350×350 `qrbox` and 3 fps scan loop — replaced by camera-rate
  sampling (up to 30 fps) with per-showing attempts, prefilter, and
  ROI cropping (§6).
