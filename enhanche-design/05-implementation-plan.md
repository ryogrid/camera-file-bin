# 05 — Implementation Plan

How the redesign lands in the codebase: module plan, dependency changes,
step order, testing plan, risks, and explicit non-goals.

Related documents:

- `01-transfer-format.md` — binary frame format (META / DATA / PARITY),
  profiles, Reed–Solomon block erasure coding, CRC-32, SHA-256.
- `02-sender-design.md` — sender engine and frame schedule.
- `03-receiver-design.md` — camera pipeline and receiver engine.
- `04-ui-design.md` — views, interaction rules, copy deck.
- `06-carrier-evaluation.md` — carrier selection (QR / Aztec / custom
  grid) and the default carrier.

Ground rules for every step: the tree builds green (`npm run build`) at
the end of the step, no step leaves dead code from the previous design in
place, and no step changes behaviour that a later step is responsible for.

---

## 1. Target architecture

```
src/
  protocol/                     framework-free, no DOM, unit-tested
    format.ts                   frame encode/decode, profile table
    crc32.ts                    CRC-32 (IEEE, table-driven)
    rs.ts                       GF(256) Reed–Solomon erasure coding
    sha256.ts                   SHA-256: pure-TS incremental (sender);
                                WebCrypto one-shot verify (receiver)
  carrier/                      one module per on-screen carrier
    carrier.ts                  shared Carrier interface + registry
    qrCarrier.ts                QR via `qrcode` + zxing-wasm formats
    aztecCarrier.ts             Aztec via zxing-wasm writer (06 §3.2); zxing decode
    gridCarrier.ts              custom grid code via Rust WASM (06 §4.1: ships in v1)
    gridColorCarrier.ts         Grid Color: RGB channel multiplexing of
                                grid symbols (06 §3.6), framesPerShowing = 3
  engines/                      framework-free state machines
    senderEngine.ts             file → frame schedule → display clock
    receiverEngine.ts           frame intake → blocks → file + hash check
  decoder/
    decoder.ts                  Decoder interface + factory + fallback chain
    zxingDecoder.ts             zxing-wasm reader (primary)
    barcodeDetectorDecoder.ts   native BarcodeDetector (fallback)
    gridDecoder.ts              Grid decode stage (Rust WASM); on chromatic
                                captures, R/G/B plane split + per-plane
                                decode (06 §3.6, 03 §4.3 step 3)
  components/
    App.tsx                     shell, engine ownership, mode switch
    Sender.tsx                  sender panel (view over SenderEngine)
    Receiver.tsx                receiver panel (view over ReceiverEngine)
    CodeStage.tsx               canvas renderer for carrier matrices
    BlockGrid.tsx               receiver per-block progress grid
  utils/
    download.ts                 saveBlob() only (the non-wire survivor)
  index.css                     design tokens + all styles (rewritten)
  main.tsx                      unchanged
```

Dependency direction is one-way: `components → engines → {protocol,
carrier, decoder}`; `protocol` and `carrier/carrier.ts` depend on nothing
outside themselves. Engines never import React; components never import
`protocol` directly except for types and the profile/carrier tables used
by selectors.

---

## 2. Module plan

### 2.1 New modules

| File | Responsibility | Public interface (essentials) |
|---|---|---|
| `src/protocol/crc32.ts` | CRC-32 (IEEE 802.3 polynomial, reflected, table-driven) over byte arrays. | `crc32(data: Uint8Array): number` |
| `src/protocol/format.ts` | The wire format of `01`: frame header layout, META/DATA/PARITY encode/decode, per-frame CRC append/verify, and the profile table (payload bytes, K, M, fps per profile) as the single source of truth shared by engines and UI. | `encodeMeta(meta): Uint8Array`, `encodeData(...)`, `encodeParity(...)`, `decodeFrame(bytes): Frame \| FrameError`, `PROFILES: Record<ProfileId, Profile>`, types `Frame`, `MetaInfo`, `ProfileId` |
| `src/protocol/rs.ts` | GF(256) arithmetic (primitive polynomial and generator fixed by `01`) and systematic Cauchy RS erasure coding over byte payloads: split a block into K data shards, generate parity shards at arbitrary indices j (cycle 1 uses j < M; extended parity uses any j ≤ 255−K, `01` §§6.2, 7), reconstruct from any K distinct frames. Pure, synchronous, no allocation surprises (caller-provided buffers where hot). | `rsEncodeBlock(data: Uint8Array[], k, m): Uint8Array[]` (cycle-1 parity, j < M), `rsParityForIndex(data: Uint8Array[], k, j): Uint8Array` (the single parity shard for an arbitrary index j, including j ≥ M), `rsReconstruct(shards: (Uint8Array \| null)[], k, m): Uint8Array[] \| null` |
| `src/protocol/sha256.ts` | Whole-file SHA-256, two forms (per `02` §2.2): the sender hashes a streamed file, which WebCrypto cannot do — `crypto.subtle.digest` is one-shot with no incremental API, and a "streaming façade" over it could only buffer the entire input, silently breaking `02`'s memory bound — so sender-side hashing is a compact **pure-TS incremental** implementation. Receiver-side verification of the assembled file uses WebCrypto one-shot digest (`03` §7.4). | `class Sha256Stream { update(chunk: Uint8Array): void; digestHex(): string }` (pure TS, synchronous), `sha256Hex(data: Uint8Array): Promise<string>` (WebCrypto one-shot) |
| `src/carrier/carrier.ts` | The carrier abstraction both engines depend on. A carrier turns a frame payload into a drawable module matrix (sender side) and names the decoder configuration that reads it back (receiver side). Also the registry the UI's Code-type setting lists. | `interface Carrier { id: CarrierId; label: string; effect: string; marginModules: number; maxPayloadBytes(profile): number; render(payload: Uint8Array): ModuleMatrix; decoderHint: DecoderHint }`, `CARRIERS: Carrier[]`, `type ModuleMatrix = { size: number; modules: Uint8Array }` |
| `src/carrier/qrCarrier.ts` | QR carrier: renders with the `qrcode` package in byte mode at the EC level fixed by `01`; decode hint = zxing `QRCode` format (plus BarcodeDetector `qr_code`). | default export `qrCarrier: Carrier` |
| `src/carrier/aztecCarrier.ts` | Aztec carrier: renders with the encoder `06` §3.2 verified — **zxing-wasm's writer** (`writeBarcode`, `Uint8Array` input, `eccPercent` 23 passed explicitly); decode hint = zxing `Aztec` format. No separate encoder package is added. | default export `aztecCarrier: Carrier` |
| `src/carrier/gridCarrier.ts` | Custom grid carrier (**`06` §4.1 selects it for v1**, experimental, registry-flagged): thin TS wrapper over the Rust WASM module — renders its matrix, hands camera frames to its decoder entry point (`src/decoder/gridDecoder.ts`). Loads its `.wasm` from the app's own `dist` assets, lazily, on first use. | default export `gridCarrier: Carrier` (+ internal `loadGridWasm(): Promise<GridWasm>`) |
| `src/carrier/gridColorCarrier.ts` | Grid Color carrier (**`06` §3.6**, experimental, registry-flagged): composites three grid symbols into one RGB tile — one protocol frame per channel, in R, G, B order — grouped from the non-META schedule sequence per `02` §4.1; `framesPerShowing = 3`. Reliable/Balanced grid sizes (N = 72/88) only; rejects longer frames with `CarrierCapacityError`. Reuses the grid codec and WASM assets of `gridCarrier.ts`. | default export `gridColorCarrier: Carrier` |
| `src/decoder/gridDecoder.ts` | The Grid stage of the `03` §4.3 pipeline (step 3): attempts the capture's luminance; on a **chromatic** capture (inter-plane test, `03` §4.3) it splits the capture into R, G, B planes and runs the Rust WASM decoder on each plane regardless of the luminance outcome, returning every validated frame (a multi-frame result counts as one showing-attempt). | Grid decoder stage implementing the `03` §4.3 step-3 contract over the shared `loadGridWasm()` module |
| `src/engines/senderEngine.ts` | Owns a loaded file end-to-end: reads it, hashes it, plans blocks/frames per profile + carrier capacity, runs the timestamp-based display clock (start/pause/resume/stop), holds the wake lock, and emits state snapshots (status, cycle, frame index, measured fps). Framework-free; rendering is the view's job — the engine emits the current frame payload and the view asks the carrier to draw it. | `class SenderEngine { loadFile(f: File): Promise<void>; setProfile(p); setCarrier(c); start(); pause(); resume(); stop(); removeFile(); getState(): SenderState; subscribe(fn): () => void; currentFrame(): { payload: Uint8Array; kind } \| null }` |
| `src/engines/receiverEngine.ts` | Owns the camera stream and decode loop (through `decoder/`), frame intake (session tracking, CRC filtering, dedup), per-block RS accumulation and reconstruction, whole-file assembly, SHA-256 verification, the event ring buffer, progress/ETA computation, and the session-switch prompt state. Exposes the reconstructed file for explicit save; never auto-downloads. | `class ReceiverEngine { startCamera(): Promise<void>; stopCamera(); setTorch(on): Promise<void>; acceptFrame(bytes: Uint8Array): void` (also used by tests) `; confirmSessionSwitch(accept: boolean); saveFile(): void; reset(); getState(): ReceiverState; subscribe(fn): () => void }` |
| `src/decoder/decoder.ts` | Decoder interface and the decode pipeline. The per-frame attempt order is **normative in `03` §4.3** (stickiness → BarcodeDetector fast path → Grid → zxing-wasm `[QRCode, Aztec]`) and is implemented, not restated, here. Separately, decoder *availability*: if the zxing-wasm WASM fails to load, the chain degrades to the remaining decoders (BarcodeDetector and/or Grid) and the UI notes the reduced set; if no decoder can run, surface the decoder error state from `04` §5.6. | `interface Decoder { start(video: HTMLVideoElement, onFrame: (bytes: Uint8Array, carrier: CarrierId) => void): Promise<void>; stop(): void; readonly activeName: string }`, `createDecoder(hints: DecoderHint[]): Promise<Decoder>` |
| `src/decoder/zxingDecoder.ts` | Primary decoder. Owns the `getUserMedia` stream jointly with the receiver engine's lifecycle, draws video frames to an offscreen canvas at the cadence fixed by `03`, calls zxing-wasm `readBarcodes` restricted to the enabled carriers' formats, returns raw bytes (`readBarcodes` with `returnDatatype: 'Uint8Array'` equivalent — binary payloads must not round-trip through text). The `.wasm` binary is configured to load from the app's own assets (`?url` import), never the library's default CDN URL. | `class ZxingDecoder implements Decoder` |
| `src/decoder/barcodeDetectorDecoder.ts` | The BarcodeDetector fast path of the `03` §4.3 pipeline (second in the attempt order — an accelerator, not merely a load-failure fallback), over the native `BarcodeDetector` API where it exists (Chromium/Android). Note its limits in code comments (`03` §4.2): it yields strings, which are not guaranteed binary-safe — candidates are re-encoded and CRC-validated, and on CRC failure the same captured frame falls through to the next decoder in the chain, so the fast path can save time but never lose a frame. The engine reports `activeName` so the UI can show which decoder produced the last frame. | `class BarcodeDetectorDecoder implements Decoder` |
| `src/components/CodeStage.tsx` | Canvas renderer for a `ModuleMatrix`: integer module scaling, margin per the carrier, `image-rendering: pixelated`, resize-aware redraw. Used by the sender panel; knows nothing about files or frames. | `<CodeStage matrix={ModuleMatrix \| null} />` |
| `src/components/BlockGrid.tsx` | The receiver per-block grid of `04` §5.3 with its text-summary sibling. Pure presentational. | `<BlockGrid blocks={BlockProgress[]} />` |
| `src/utils/download.ts` | The one survivor of `fileUtils.ts`: trigger a browser download of a Blob under a given name. No wire knowledge. | `saveBlob(blob: Blob, name: string): void` |

### 2.2 Reworked modules

| File | Change |
|---|---|
| `src/components/App.tsx` | Rewritten per `04` §2: creates both engines once (`useRef`), renders both panels always, toggles visibility, header badge reflects the background side's activity. No transfer state of its own. |
| `src/components/Sender.tsx` | Rewritten as a view over `SenderEngine`: drop zone, summary card, profile + carrier selectors, `CodeStage`, controls, status/hints — all rendering engine snapshots, all actions are engine calls. No `setInterval`, no shard logic, no `alert()`. |
| `src/components/Receiver.tsx` | Rewritten as a view over `ReceiverEngine`: viewport + overlay, session card, progress + `BlockGrid`, last-frame chip, event log, completion and error panels. No `html5-qrcode`, no JSON parsing, no auto-download. |
| `src/index.css` | Replaced wholesale with the token system and component styles of `04` §3. |
| `src/App.css` | **Deleted.** Its two rules are absorbed by the new `index.css`; the `import './App.css'` goes with it. |
| `index.html` | Title becomes `Camera File Transfer`; theme-color updated to the new `--bg`. No structural change. |
| `vite.config.ts` | Gains the Vitest `test` block (§5.1) and nothing else; `base: './'` stays (required for GitHub Pages project sites and for the self-hosted WASM asset paths to resolve relatively). |

### 2.3 Deleted modules

| File | Why |
|---|---|
| `src/utils/fileUtils.ts` | Its wire responsibilities (base64 shard split, duplication-as-redundancy, JSON metadata, reconstruction) are the old protocol and are replaced by `protocol/` + the engines. Its only surviving behaviour, download triggering, moves to `src/utils/download.ts`. Deleted in step 2/3, as soon as the last import is gone — not left as dead code. |
| `src/App.css` | See §2.2. |

---

## 3. Dependency changes

| Change | Package | Justification |
|---|---|---|
| **Add** | `qrcode` | Binary-capable QR generation: accepts `Uint8Array` byte-mode segments and exposes the module matrix, which `CodeStage` needs for integer-scaled canvas rendering. `qrcode.react` only renders text/UTF-8 strings into SVG/Canvas components — it cannot carry the binary frame format, which is why the current app is stuck with JSON+base64 (≈33% overhead plus JSON escaping). |
| **Add** | `zxing-wasm` | The receiver decoder. Actively maintained ZXing-C++ port; reads QR and Aztec (and other 2D formats) from `ImageData`, returns binary payloads, and decodes substantially faster and at worse angles/lighting than the pure-JS decoder in `html5-qrcode` — recognition accuracy is one of the three complaints this redesign answers. |
| **Add (dev)** | `vitest` | Test runner for §5; shares the Vite config and ESM/TS pipeline, zero extra transform setup. |
| **Remove** | `qrcode.react` | Superseded by `qrcode` (see above); keeping both would ship two QR encoders. |
| **Remove** | `html5-qrcode` | Superseded by `zxing-wasm` + the engine-owned camera pipeline. It bundles its own camera management and a text-only decode path (the current `JSON.parse(decodedText)` design), both incompatible with binary frames and with engine-owned camera state. Nothing stays: the camera moves to `getUserMedia` in `decoder/` + `receiverEngine`. |
| **No addition** | Aztec encoder | Resolved by `06` §3.2: the Aztec encoder is **zxing-wasm's writer** (`writeBarcode`), and `zxing-wasm` is already added above. No separate encoder package exists or is needed. |
| **Add** | Custom grid WASM artifact | Committed by `06` §4.1 (Grid ships in v1, experimental): a Rust (wasm-pack / `wasm-bindgen`) module, built in CI (§6, risk R1) and shipped as a static asset. No npm dependency; the TS wrappers are `gridCarrier.ts` (encode) and `decoder/gridDecoder.ts` (decode). |

Bundle and offline implications for GitHub Pages:

- `zxing-wasm`'s reader `.wasm` is ≈1 MB. It is imported with an explicit
  asset URL (`import wasmUrl from 'zxing-wasm/reader/zxing_reader.wasm?url'`
  or the package's documented equivalent) so Vite emits it into `dist`
  and the app configures the module to load **that** URL. The library's
  default behaviour (fetching the WASM from a public CDN) must be
  overridden — a CDN fetch breaks the offline guarantee and the
  no-external-assets rule of `04` §1.
- Both WASM decoders and the grid carrier load **lazily**: the sender-only
  user never downloads the receiver's decoder. Use dynamic `import()` at
  engine level so Rollup splits them into separate chunks.
- `qrcode` is small (tens of KB) and stays in the main chunk.
- Everything ships from the same `dist/` as today; the deploy workflow
  needs no new secrets and no external fetch at runtime.

---

## 4. Step order

Each step ends with `npm run build` and `npm run lint` green and the app
usable; steps are ordered so the riskiest, most self-contained code
(protocol) is proven before anything depends on it.

### Step 1 — Protocol modules + unit tests

- Create `protocol/crc32.ts`, `protocol/format.ts`, `protocol/rs.ts`,
  `protocol/sha256.ts`; add `vitest` and the tests of §5.2.
- No UI change; the old app keeps working untouched.
- Exit criteria: protocol tests pass, including RS reconstruction under
  random erasures and format round-trips for all three frame types.

### Step 2 — Carrier layer (standard carriers) + sender engine + sender view

- Create `carrier/carrier.ts`, `carrier/qrCarrier.ts`,
  `carrier/aztecCarrier.ts` (`06` §4.1 ships Aztec in v1; its encoder
  is the zxing-wasm writer, §3), `engines/senderEngine.ts`,
  `components/CodeStage.tsx`.
- Rewrite `components/Sender.tsx` as the `04` §4 view over the engine.
- `App.tsx` gets engine ownership now (sender engine only; the receiver
  panel still renders the legacy component behind the visibility toggle
  until step 3 — the toggle and non-unmounting behaviour land here, so
  the headline defect is fixed for the sender first and for both sides
  in step 3).
- Remove `qrcode.react`; `Sender.tsx`'s import of `fileUtils.ts` goes
  (the receiver still uses it until step 3).
- Exit criteria: build/lint green; a file can be sent end-to-end as
  binary frames and read back by a desktop QR tool / the step-1 test
  harness decoding captured payloads.

### Step 3 — Receiver decoder + engine + view

- Create `decoder/*`, `engines/receiverEngine.ts`,
  `components/BlockGrid.tsx`; rewrite `components/Receiver.tsx` per
  `04` §5.
- Remove `html5-qrcode`; delete `src/utils/fileUtils.ts` and create
  `src/utils/download.ts`.
- Exit criteria: build/lint green; the loopback simulation test (§5.3)
  passes; a two-device manual smoke test (phone receiving from desktop)
  completes a small file with a verified hash.

### Step 4 — App/UI integration

- Rewrite `src/index.css` to the token system; delete `src/App.css`;
  finish `App.tsx` (header badges, tabs-pattern mode switch, per-panel
  scroll/focus behaviour); `index.html` title/theme-color.
- Implement the remaining `04` details not covered by the step-2/3 views:
  fullscreen stage, wake-lock hints, session-switch prompt wiring,
  reduced-motion rules.
- Exit criteria: build/lint green; the §5.5 manual checklist passes on
  the reference device pair.

### Step 5 — Custom grid carrier (committed v1 work) + documentation

- `06` §4.1 is a decision, not a menu: **four carriers ship in v1,
  Grid and Grid Color included** (experimental, registry-flagged). Create
  `carrier/gridCarrier.ts`, `decoder/gridDecoder.ts`, and the grid
  WASM build pipeline (§6, R1), register Grid in `CARRIERS`
  (registry-only change — engines and views do not change), and re-run
  the loopback test parametrised over carriers. Placing the custom
  carrier last is deliberate: it is the only piece needing a non-npm
  toolchain, and the shared interface from step 2 means it cannot
  destabilise the standard carriers. R1's registry-flag mitigation is
  retained as the **deploy safety valve**: if the WASM build fails in
  CI, the registry entry is feature-flagged off and the standard
  carriers ship alone — but the step itself is not optional and may
  not be skipped as "documentation only".
- Update `README.md` and `DEVELOPMENT.md` to the new design, fixing the
  stale claims: the "5 FPS" display rate (profiles now define fps; the
  old code actually ran at 2 FPS), the "800 bytes/QR code" chunk size
  (now the per-profile payload table), the "recoverable with 60% of
  shards" claim (the old scheme in fact required 100% of unique shards —
  its README contradicted itself; the new guarantee is any K of K+M per
  block), and the technology stack list (`qrcode`, `zxing-wasm`,
  Reed–Solomon, carriers).
- Exit criteria: docs match the shipped code; build/lint/tests green.

---

## 5. Testing plan

### 5.1 Setup

- `vitest` as a devDependency; `npm test` runs `vitest run`.
- Test environment: `node` (protocol and engines need no DOM; WebCrypto
  is available as `globalThis.crypto` in Node 18+). Camera and canvas
  are not simulated — they are covered by the manual checklist (§5.5).
- Tests live beside the modules: `src/protocol/*.test.ts`,
  `src/engines/loopback.test.ts`.

### 5.2 Unit tests

| Area | Cases |
|---|---|
| CRC-32 | Known vectors (`"123456789"` → `0xCBF43926`), empty input, all-zeros, bit-flip changes the value. |
| Frame format | Round-trip encode→decode for META / DATA / PARITY at boundary payload sizes (0, 1, profile max); header field fidelity (session id, block/frame indices, K, M); decode rejects: truncated frame, bad magic, bad version, CRC mismatch (each returns a `FrameError`, never throws). |
| Reed–Solomon | Encode determinism; reconstruct from **every** combination of exactly K of K+M for small (K, M); reconstruct under seeded random erasures at several loss rates; reconstruction with K−1 shards returns `null` (fails cleanly, no garbage bytes, no throw); corrupted (not just missing) shard is treated as an erasure by position, never silently accepted — byte-level integrity comes from the per-frame CRC and final SHA-256, and a test pins that a same-length corrupted payload fails the frame CRC. |
| Frame schedule | For representative file sizes (1 byte, exactly one block, block boundary ±1, multi-block) and each profile: the sender's schedule contains META at the specified cadence, exactly K DATA + M PARITY per block in cycle 1 and K_b + M fresh PARITY with continuing indices per block in later cycles, indices in range, and cycle length matches the summary-card figure the UI will show. |
| Shuffle permutation (speed-up C) | For each (cycle, block): the within-block showing order is a **permutation of the default order** — the same multiset of (kind, frame index) entries with no duplicates and no omissions — and the permutation differs across cycles (seeded, so the schedule stays a pure function). |
| Extended-parity cap and wrap (speed-up B) | Generated parity indices **never exceed 255−K**; when a block's index space runs out mid-batch, the sequence wraps to 0 **within the same batch**, the batch still contains exactly K_b + M frames, and the cycle length S is identical for every cycle, wrap cycles included. A wrapped index regenerates the byte-identical frame. |
| Prefilter bookkeeping and ROI reset (speed-up A) | A capture skipped because a decode is in flight **does not consume its showing** (the signature store is unchanged, and the showing is attempted when the decode finishes); the ROI reset counter advances only on **attempted** captures — 3 consecutive attempted captures with no successful decode reset the ROI, and prefilter-skipped captures do not advance the counter. |
| Hash | `sha256Hex` against the standard `"abc"` vector; streamed and one-shot hashing agree on a multi-chunk input. |

### 5.3 Loopback simulation test

The end-to-end proof without devices:

1. Generate deterministic test files (seeded PRNG) at several sizes,
   including a multi-block size per profile.
2. Run them through `SenderEngine`'s planning (or the protocol layer
   directly) to produce the full cyclic frame sequence.
3. Feed frames to `ReceiverEngine.acceptFrame` in schedule order over
   multiple cycles, applying a scripted channel model:
   - drop a fixed percentage of frames (e.g. 15%, 30%) with a seeded RNG;
   - duplicate some frames (the normal looping case);
   - corrupt a small percentage (flip bytes — these must die at the CRC);
   - shuffle within a small window (out-of-order arrival).
4. Assert: the engine reaches the verified state, and the reconstructed
   file's SHA-256 equals the source file's SHA-256.
5. Negative case: drop an entire block's worth of distinct frames beyond
   recovery (keep < K unique for one block across all cycles) and assert
   the engine stays in the receiving state with correct per-block
   progress and does **not** produce a file.
6. The test is parametrised over profiles, and over carriers at the
   payload level (carriers do not change bytes, so one carrier suffices
   for the protocol loopback; carrier rendering/decoding has its own
   round-trip test per carrier: payload → matrix → rendered image →
   decoder → identical bytes, run in Node with the zxing WASM build).

### 5.4 Gates

Every step: `npm run build` (tsc + Vite) and `npm run lint` green;
from step 1 onward, `npm test` green. No step merges with a failing
gate, and the deploy workflow (GitHub Pages) is unchanged in what it
runs — the grid carrier's WASM build joins the workflow *before*
`npm run build` (see R1).

### 5.5 Manual device test checklist

Two real devices (desktop/laptop sender, phone receiver; then swapped
where the phone also sends):

- [ ] Small text file (< 1 block) and a ~1 MB photo, for each
      compatible profile × carrier combination (Grid Color × Fast
      is excluded — Grid Color is not offered at the Fast size,
      `06` §3.6).
- [ ] Bright room, dim room, and screen at 50% brightness.
- [ ] Distances: 20 cm, 50 cm, 1 m (desktop stage, fullscreen on/off).
- [ ] Phone at a slight angle (≤ 20°) and with minor hand shake.
- [ ] Switch panels mid-transfer on both devices; transfer completes.
- [ ] Pause the sender for 30 s; receiver shows the no-frames hint;
      resume; transfer completes.
- [ ] Stop the receiver camera mid-session; restart it; session resumes.
- [ ] Deny camera permission; error panel appears with working
      Try again after granting.
- [ ] Second sender (or a different file on the same sender) appears
      mid-session; session-switch prompt behaves per `04` §5.6.
- [ ] Kill the sender mid-transfer; receiver never produces a file and
      its progress stays honest.
- [ ] Torch toggle on a phone that supports it.
- [ ] Airplane mode on both devices after page load; full transfer
      completes offline.

---

## 6. Risks and mitigations

| # | Risk | Mitigation |
|---|---|---|
| R1 | **Custom-carrier WASM build in CI.** Because `06` selects the grid carrier for v1, the GitHub Pages deploy (today: checkout → npm install → build) gains a Rust (rustup + wasm-pack) or C++ (Emscripten) toolchain: slower deploys, toolchain version drift, and a new failure class between "code merged" and "site updated". | Pin the toolchain (rust-toolchain.toml / exact emsdk version), cache the toolchain and target dir in Actions, build the WASM in a separate job whose artifact the Pages job consumes, and keep the carrier behind the registry so a WASM build failure can ship the standard carriers alone (feature-flag the registry entry by artifact presence). Land it as step 5, after everything else is stable. |
| R2 | **zxing-wasm loads its WASM from a CDN by default**, breaking offline use and the no-external-assets rule. | Configure the module URL explicitly from a Vite `?url` asset import (§3); add a manual offline check (§5.5) and a code comment + README note so nobody "simplifies" it back. |
| R3 | **WASM load failure** (old browser, blocked WASM, corrupt deploy). | Decoder fallback chain (§2.1): BarcodeDetector where available; otherwise the `04` §5.6 decoder error panel with Reload. The sender side is unaffected (no WASM needed for QR rendering). |
| R4 | **Camera constraint variance**: `getUserMedia` resolutions/focus behaviour differ widely; some devices give a blurry 720p stream that cannot resolve dense codes. | Request 1080p ideal with graceful downgrade (per `03`), keep the framing guide, and let profiles carry the reliability difference (Reliable's small frames resolve on weak cameras). Torch support is capability-gated, never assumed. |
| R5 | **Large-file memory**: sender holds the file + planned frames; receiver holds all blocks until completion. Phones have tight per-tab limits. | Engines stream from the source `File`/`Blob` in block-sized slices instead of materialising per-frame copies (frames are generated from block data on the fly); the receiver stores held frames in `03` §7.1's per-block maps (DATA/PARITY payloads keyed by index) plus the per-session pre-META buffers of `03` §7.2, and concatenates block data at completion. The in-memory file-size limit (owned by `02` §2.3: 64 MiB) is enforced at intake with the `04` error string. |
| R6 | **Dense codes on low-DPI screens**: Fast profile + a high-capacity carrier on a 1080p laptop can produce modules under ~2 device pixels, which cameras cannot resolve. | `CodeStage` enforces integer module scaling and a minimum stage size; if the matrix cannot fit at ≥2px/module in the available stage, the sender warns inline (`Fast needs a larger screen at this size — consider Balanced`) rather than silently rendering mush. Fullscreen usually resolves it. |
| R7 | **Timer throttling** in background tabs makes the sender's fps collapse. | Timestamp-based clock (engine emits the frame *for the current time*, skipping rather than queueing), measured-fps display, and the wake-lock + visibility hints of `04` §4.6. |
| R8 | **BarcodeDetector fast path is not binary-safe everywhere.** | It is an accelerator inside the `03` §4.3 chain, never trusted: candidates are CRC-validated and fall through to the next decoder on failure (`03` §4.2), the engine surfaces which decoder is active, and the loopback/device checklists treat zxing-wasm as the reference path. |

---

## 7. Out of scope for this round

- **Status-QR back-channel** (receiver displaying codes back to the
  sender for ACK/NAK-driven schedules). The protocol's looping schedule
  makes it unnecessary for correctness; it is a future optimisation.
- **Multi-file transfer** and directories/archives. One file per session.
- **Compression** of file data before framing. (Incompressible and
  already-compressed files gain nothing; a future profile could revisit.)
- **Pause/resume across page reloads** (session persistence to
  IndexedDB). State survives panel switches and camera restarts, not
  reloads.
- **A native app / PWA install work** beyond the existing manifest.
- **Automated browser/device testing** (Playwright, device farms). The
  manual checklist in §5.5 is this round's device coverage.

---

## 8. Assumptions and open points

- **A1.** Sibling documents `01`–`03` and `06` were not yet written when
  this plan was produced. The plan assumes: the frame format and
  profile constants (payload bytes, K, M, fps per profile) are owned by
  `01` and consumed through `format.ts`'s profile table; the sender
  clock and receiver intake semantics are as specified in `02`/`03`;
  the carrier set and default are decided by `06` — and `06` §4.1 has
  since decided: **QR (default), Aztec, and Grid all ship in v1**, so
  `aztecCarrier.ts` (step 2) and the step-5 grid work are committed,
  not conditional.
- **A2.** zxing-wasm's reader is assumed to expose binary (non-text)
  decode results and a configurable WASM module URL in its current
  release; step 3 begins by verifying both against the installed
  version's API and adjusting `zxingDecoder.ts` accordingly — the
  interface in `decoder.ts` isolates any surprise to that one module.
- **A3.** The Aztec encoder question is **resolved by `06` §3.2**:
  zxing-wasm's writer encodes Aztec from a `Uint8Array`, so Aztec
  ships encode+decode with no additional package (§3). The custom
  grid carrier remains the sanctioned place for hand-implemented
  symbology, per the project brief.
