# 00 — Overview: Redesign of the camera-file-bin Transfer

Status: design overview. Companion documents: `01-transfer-format.md`
(wire protocol — normative), `02-sender-design.md`,
`03-receiver-design.md`, `04-ui-design.md`,
`05-implementation-plan.md`, `06-carrier-evaluation.md`
(carrier selection).

camera-file-bin is a single-page application (React 18 + TypeScript +
Vite, deployed to GitHub Pages) that transfers a file between two devices
with no network, no cables, and no shared accounts: the sender displays a
sequence of codes on its screen, and the receiver reads them with its
camera. This document set redesigns that transfer. This overview states
what is wrong with the current implementation, what the redesign must
achieve, how the system is structured, and what results are expected.
The wire format itself is specified normatively in
`01-transfer-format.md`.

---

## 1. Problem summary

The current implementation works as a demo but is slow, hard to scan, and
less loss-tolerant than it appears. Every figure below is taken from the
code in `src/`.

### 1.1 The wire format wastes most of every symbol

- Frames are JSON text: `{index, data, metadata}` serialized by
  `JSON.stringify` (`src/components/Sender.tsx`, `getQRData`). The
  payload is base64: each frame carries 700 base64 characters
  (`CHUNK_SIZE = 700`, `src/utils/fileUtils.ts`), which encode only
  **525 raw file bytes** — base64 inflates the data by a factor of 4/3
  before anything else is sent.
- The full file metadata (name, type, size, shard counts) is repeated in
  **every** frame. For a typical file name the complete JSON text is
  ≈ 850 characters, of which ≈ 150 are JSON syntax and metadata and 700
  are base64 for 525 payload bytes: roughly 38 % of each symbol carries
  no file data at all.
- There is no session ID, no per-frame checksum, and no whole-file hash.
  Frames from two different transfers are indistinguishable and are
  merged by index; the receiver adopts the metadata of whichever shard
  happens to arrive first (`src/components/Receiver.tsx`,
  `onScanSuccess`) and never cross-checks it against later frames. A
  mis-decoded frame that passes the QR code's own error correction is
  undetectable, and a reconstructed file is never verified.

### 1.2 Recognition is fighting the rendering

- The sender renders every code at a fixed **480 px** with error
  correction level **H** — the level with the least data capacity — so
  an ≈ 850-character payload needs a symbol of about QR version 33
  (149 modules). 480 px across 149 modules plus quiet zone is
  **≈ 3.1 px per module**, below the ≈ 4 px/module a camera decoder
  needs for reliable reads at arm's length, screen glare, and slight
  angles.
- The receiver decodes with `html5-qrcode` at `fps: 3` and default
  camera constraints (`src/components/Receiver.tsx`): no requested
  resolution, no continuous-focus or exposure hints, a fixed 350 px
  scan box. Decode attempts are capped at 3 per second against a sender
  that changes frames 2 times per second, leaving almost no margin for
  a missed or blurred attempt.

### 1.3 The redundancy scheme does not do what it claims

- "Redundancy" is plain duplication: copies of only the **first 40 %**
  of chunks are appended to the frame list (`splitFileIntoShards` in
  `src/utils/fileUtils.ts`). Chunks in the last 60 % of the file are
  shown exactly once per cycle.
- The metadata advertises a 60 % reconstruction `threshold`, but
  `reconstructFileFromShards` returns `null` unless **all** chunks are
  present — the threshold check passes and the missing-chunk check then
  rejects the transfer anyway. The advertised loss tolerance does not
  exist; the theoretical unique throughput is only
  525 B × 2 fps ÷ 1.4 (duplication overhead) ≈ **750 B/s**, and any
  chunk the camera happens to miss on every pass keeps the transfer
  unfinished no matter how many duplicates of *other* chunks were seen.

### 1.4 Transfer state is fragile

- The sender loops blindly at 2 fps with no relation between frame
  rate, symbol density, and decode feasibility; its "progress" is just
  the position in the loop, which says nothing about delivery (the
  channel is one-way — but the UI presents the number as progress).
- `src/App.tsx` mounts exactly one of `Sender`/`Receiver` at a time, so
  switching tabs **destroys all transfer state** on both sides.
  Receiver progress accounting also counts duplicate scans, inflating
  the displayed totals without advancing reconstruction.

---

## 2. Goals and non-goals

### 2.1 Goals

- **G1 — Throughput.** Unique-data throughput bounds of 2,000 /
  5,120 / 12,800 B/s across three speed profiles (§5), i.e. ≈ 2.7× /
  6.8× / 17× the current ≈ 750 B/s bound — from binary frames (no
  base64, no per-frame metadata), larger payloads, and higher frame
  rates.
- **G2 — Recognition.** Every profile renders at **≥ 4 px/module** at
  the render-size floor (the profiles achieve 5.1–5.7; §5), the render
  size scales with the viewport instead of being fixed at 480 px, and
  the error-correction level is chosen per profile instead of always H.
- **G3 — Real erasure tolerance.** Per-block Reed–Solomon coding: any
  K of a block's frames reconstruct the block — K data + M parity
  frames in cycle 1, fresh parity thereafter — at parity ratios
  of 50 / 25 / 12.5 %. Loss tolerance is a property of the code, not of
  duplication, and no chunk is special.
- **G4 — Integrity.** A CRC-32 on every frame (a bad frame is an
  erasure, never bad data) and a SHA-256 of the whole file verified
  before the file is offered for download.
- **G5 — Session isolation.** A random session ID per transfer; frames
  of different transfers are never merged; mid-transfer session
  switches follow a defined rule with a user prompt.
- **G6 — Durable state.** Transfer state lives in the transfer engines,
  not in React component state, so tab switches and component remounts
  do not destroy a transfer in progress.
- **G7 — Carrier independence.** The protocol is specified
  independently of the symbol that carries it (§3), so the carrier —
  QR byte mode, Aztec Code, or a custom grid carrier implemented in
  C/C++/Rust and loaded as WebAssembly — can be replaced on the
  evidence of `06-carrier-evaluation.md` without changing the wire
  format.

### 2.2 Non-goals

- **Backward compatibility** with the current JSON frame format. It has
  no version field or integrity fields to negotiate with; sender and
  receiver ship together.
- **A required return channel.** The base protocol is one-way; the
  receiver-status back-channel in the format spec is an optional
  extension.
- **Confidentiality.** A screen-to-camera channel is visible to any
  camera in the room; encryption is out of scope for this design.
- **Multi-file sessions.** One session transfers exactly one file.
- **Sender-side delivery confirmation** in the base protocol (a
  consequence of the one-way channel, stated here so the UI does not
  imply otherwise).

---

## 3. Layering: protocol vs. carrier

The redesign separates two concerns that the current implementation
fuses into "a QR code containing JSON":

```
┌────────────────────────────────────────────────────┐
│ UI            Sender view        Receiver view     │  04-ui-design.md
├────────────────────────────────────────────────────┤
│ Engines       Sender engine      Receiver engine   │  02 / 03
├────────────────────────────────────────────────────┤
│ Protocol      Frame codec · Reed–Solomon codec     │  01-transfer-format.md
├────────────────────────────────────────────────────┤
│ Carrier       Symbol encode ⇄ Symbol decode        │  01 §2 (contract) ·
│               (QR byte mode / Aztec / custom WASM) │  06-carrier-evaluation.md
└────────────────────────────────────────────────────┘
```

- The **protocol layer** defines the frame byte string: envelope,
  META/DATA/PARITY frames, block segmentation, Reed–Solomon erasure
  coding, the sender cycle, and the receiver's completion rule
  (`01-transfer-format.md`). It is carrier-agnostic — nothing in it
  mentions QR geometry.
- The **carrier layer** transports one opaque frame byte string per
  displayed symbol, delivering it exactly or failing detectably; the
  frame CRC-32 is the final integrity gate. The contract is stated in
  `01-transfer-format.md` §2; which carrier to use — and whether a
  custom carrier implemented in C/C++/Rust as WASM beats the available
  libraries — is the subject of `06-carrier-evaluation.md`.

This split is what makes G7 possible: the expensive parts of the design
(protocol, coding, engines, UI) are written once, against the carrier
contract.

---

## 4. Architecture

| Module | Responsibility | Specified in |
|--------|----------------|--------------|
| Protocol: frame codec | Encode/decode the frame envelope and META/DATA/PARITY/STATUS bodies; CRC-32; frame validation (a failed frame is an erasure). Pure functions on `Uint8Array`. | 01 §§3–4 |
| Protocol: RS codec | Reed–Solomon over GF(2^8) (poly `0x11D`): block encode, matrix-inversion decode. Pure, byte-oriented; the natural candidate for a WASM implementation if profiling demands it. | 01 §6 |
| Carrier adapter | `encode(frame) -> symbol` rendering and `decode(image) -> frame \| failure` behind the §2 contract of 01; isolates the QR library (or a custom WASM carrier) from the rest of the app. | 01 §2, 06 |
| Sender engine | File ingest, SHA-256, segmentation into blocks/chunks, parity generation, the display cycle (block order, META interleave every ≤ 2 s), profile selection and px/module fallback. Holds state outside React. | 02-sender-design.md |
| Receiver engine | Camera decode loop, per-session frame buffers (including pre-META buffering), session-switch arbitration, block reconstruction, whole-file SHA-256 verification, download hand-off. Holds state outside React. | 03-receiver-design.md |
| UI | Sender and receiver views: file pick, profile pick, progress in reconstructed bytes, per-block status, session-switch prompt, completion and error states. Renders engine state; owns none of it. | 04-ui-design.md |

Two structural changes relative to the current code carry most of the
robustness win: the engines are framework-independent stores (G6), and
all byte handling is `Uint8Array` end to end — the current base64 string
round-trip through `FileReader.readAsDataURL` and `atob`
(`src/utils/fileUtils.ts`) disappears.

---

## 5. Key design decisions (summary)

The full, normative statements are in `01-transfer-format.md`; in brief:

1. **Binary frames in carrier byte mode.** No base64, no JSON on the
   wire. Frame = 7-byte prefix (magic `"CF"`, version|type byte,
   4-byte session ID) + body + 4-byte CRC-32 trailer.
2. **Three frame types.** META (file size, chunk size, K, M, block
   count, SHA-256, name, MIME — sent once per session content-wise and
   re-displayed at every cycle start and at least every 2 s), DATA,
   PARITY. Metadata is never repeated per data frame.
3. **Systematic Reed–Solomon over GF(2^8)**, blocks of K data + M
   parity frames (K, M ≤ 32), Cauchy-matrix parity rows — the Cauchy
   construction is what makes "any K frames of the block" literally
   true: every K-subset of a block's frames yields an invertible
   system (01 §6.2) — decode by Gaussian elimination. The last block
   uses zero padding and virtual zero chunks; the receiver trims to
   the META file size.
4. **Speed profiles.** Reliable (500 B payload, 50 % parity, 6 fps),
   Balanced — the default (800 B, 25 %, 8 fps), Fast (1200 B,
   12.5 %, 12 fps). For the QR carrier these pair with EC levels
   Q / M / L respectively.
5. **One-way looping sender.** Cycle 1 shows every block's DATA then
   PARITY frames, in block order (with the within-block order
   permutable per cycle, as insurance against position-correlated
   loss such as a fixed glare spot). From cycle 2 on, the sender
   shows no DATA: each block gets the same number of showings as in
   cycle 1, all of them **fresh parity** with continuing indices —
   every captured showing in later cycles is new coding output, so a
   receiver that is a few frames short of several blocks finishes on
   whatever it happens to capture, instead of re-photographing frames
   it already holds. Cycles repeat until the user stops; completion
   exists only on the receiver. An optional STATUS frame (a bitmap of
   reconstructed blocks, displayed by the receiver) is specified as an
   extension for devices that can also show codes.
6. **Verified completion.** The receiver offers the download only when
   every block is reconstructed **and** the SHA-256 of the reassembled
   file matches META.

---

## 6. Document map

| Document | Contents |
|----------|----------|
| `00-overview.md` | This document: problems, goals, architecture, expected results. |
| `01-transfer-format.md` | The wire format, normatively: carrier contract, frame envelope and bodies, segmentation, Reed–Solomon coding, sender cycle, receiver rules, speed profiles, versioning. |
| `02-sender-design.md` | Sender engine: ingest, cycle scheduling, rendering, profiles in the UI of the sending flow. |
| `03-receiver-design.md` | Receiver engine: camera pipeline, session buffers, reconstruction, verification, download. |
| `04-ui-design.md` | UI design: information architecture, both views, interaction rules, copy deck. |
| `05-implementation-plan.md` | Module plan, dependency changes, step order, testing plan, risks. |
| `06-carrier-evaluation.md` | Carrier evaluation and selection: QR byte mode vs. Aztec Code vs. a custom grid carrier and its colour variant (including a C/C++/Rust-to-WASM implementation), measured against the contract in 01 §2. |

---

## 7. Expected results

### 7.1 Throughput

Per profile (frame length and QR version are the QR-carrier worked
example of `01-transfer-format.md` §9.3; the throughput columns are
carrier-independent):

| Profile | Payload | Frames/s | QR version (EC) | px/module @ 640 px | Unique-data bound | Planning estimate |
|---------|--------:|---------:|:---------------:|-------------------:|------------------:|------------------:|
| Current implementation | 525 B | 2 | ≈ 33 (H) | ≈ 3.1 | ≈ 750 B/s | — |
| Reliable | 500 B | 6 | 22 (Q) | 5.7 | 2,000 B/s | 1.0–1.4 KB/s |
| Balanced | 800 B | 8 | 23 (M) | 5.5 | 5,120 B/s | 2.6–3.6 KB/s |
| Fast | 1200 B | 12 | 25 (L) | 5.1 | 12,800 B/s | 6.4–9.0 KB/s |

The unique-data bound is `payload × fps × K/(K+M)` — new file bytes per
second if every displayed frame is captured exactly once
(`01-transfer-format.md` §9.2 shows the arithmetic). The planning
estimate assumes 50–70 % capture efficiency, which is the range the
recognition improvements of §7.2 are designed to make realistic; it is
an estimate, not a guarantee, and `05-implementation-plan.md` includes
measuring it on real devices.

Worked comparison — a 1 MiB file, Balanced profile: at the bound,
1,048,576 / 5,120 ≈ 205 s (≈ 3.4 min); at 60 % efficiency ≈ 5.7 min.
The current implementation at its bound needs
1,048,576 / 750 ≈ 23 min — and in practice often never finishes, because
a single persistently missed chunk blocks reconstruction (§1.3). Under
the redesign a missed frame costs nothing structural: any K of the
block's K + M frames in any later cycle complete the block.

### 7.2 Recognition

- **Density:** px/module rises from ≈ 3.1 to 5.1–5.7 at the 640 px
  render floor (and higher on larger screens, since the render size is
  `min(90vw, 90vh)` rather than a fixed 480 px). All profiles clear the
  ≥ 4 px/module requirement with margin; META frames, the one frame a
  receiver must not miss for long, sit at ≈ 8.3 px/module and recur at
  least every 2 s, so a joining receiver is oriented within about two
  seconds.
- **Dwell time:** each frame is on screen for 167 ms (Reliable),
  125 ms (Balanced), or 83 ms (Fast), against a receiver that decodes
  continuously at camera rate rather than at a capped 3 fps
  (`03-receiver-design.md`). The Reliable profile trades a 2.7×
  throughput gain for a dwell time 3× longer per frame than Fast,
  for bad lighting, poor cameras, or long distances.
- **Attempts per showing:** the dwell is spent on up to three
  decode attempts per showing, not one (03 §6.1–6.2):
  at 30 fps sampling the camera photographs each showing two to
  three times, and a failed attempt is retried on the next
  materially different photograph of the same showing; once a symbol
  is localized, attempts crop to its region of interest (03 §6.3).
- **Error correction matched to conditions:** EC level H everywhere
  forced the densest symbols; Q / M / L per profile keeps the symbol
  only as dense as the chosen robustness requires.

### 7.3 Speed-up round: combined expected effect

The bounds of §7.1 are per-showing quantities; what a real transfer
achieves depends on how showings are spent. Four design choices
attack the gap between the planning estimate and the bound; each is
aimed at a specific loss term, and each gain below carries its
evidence type:

- **Multiple attempts per showing** (receiver; decode costs
  *measured*, gain *modelled*). Decoding is fast — QR ≈ 16 ms and
  Grid ≈ 16 ms per attempt at 1080p, essentially independent of
  symbol density — so a showing can afford several attempts, and it
  needs them: with one attempt per showing, a single blurred
  photograph loses the showing until it comes around again. The
  receiver therefore samples at camera rate (up to 30/s), attempts
  every showing on its first captured frame, and re-attempts it on
  later, materially different captures of the same showing
  (≤ 3 attempts), cropping to the symbol's region of interest once
  localized (03 §6); the prefilter's bookkeeping counts only
  attempts actually made, so a showing that arrives during a long
  decode is never marked consumed unattempted. Successive captures
  of one showing are **not** independent photographs — they share
  the showing's blur, angle, and lighting — so the model does not
  multiply per-attempt probabilities; in the completion model, the
  re-attempts correspond to an effective capture probability rising
  from p = 0.5 to ≈ 0.75, worth up to +40 % effective throughput on
  the Fast profile.
- **Extended parity from cycle 2** (protocol + sender; *simulated*).
  Repeating identical frames wastes every capture of an already-held
  frame; from cycle 2 every showing is fresh parity (01 §7). Monte
  Carlo over the cycle model: mean completion time falls 19 %
  (Balanced, p = 0.7) to 42 % (Fast, p = 0.5) versus identical
  repetition, and the conditional post-cycle-1 tail — the part
  experienced as "nearly done for ages" — falls 45–80 %, depending
  on profile and p.
- **Per-cycle shuffle within blocks** (sender; *simulated*). Zero
  gain under independent loss; 0–38 % under position-correlated
  loss (a fixed glare window) — near zero for Reliable (≈ 6 % at
  worst in the simulated set), with the large end at Fast — and it
  removes the fixed-order case where a dead window wider than M
  makes completion impossible. It costs a permutation in the
  schedule and nothing on the receiver.
- **Grid Color** (new carrier; *simulated*, pending real-device
  validation). Compositing three grid symbols into one RGB tile
  (06 §3.6) triples frames per showing at the Reliable/Balanced
  grid sizes: ≈ ×3 goodput versus mono Grid under mild/nominal
  colour conditions in synthetic camera simulation, degrading to
  ×1.5 (N = 88) under harsh colour conditions (strong crosstalk,
  wide white-balance swing, heavy noise). It is opt-in, labelled by
  its condition, and not offered at the Fast size. The ×3 figure is
  a simulation result; no real display/camera pair has measured it
  yet.

Combined, the first three changes raise the *achieved* fraction of
the §7.1 bounds — they do not move the bounds themselves, which are
per-showing quantities. Grid Color multiplies the per-showing yield
on top, where its colour conditions hold. The honest summary: a
Balanced transfer that §7.1 planning-estimated at 2.6–3.6 KB/s
should land materially closer to its 5,120 B/s bound in ordinary
conditions, and a Grid Color transfer in good light can approach
≈ 3× the frames per showing of mono Grid at the same frame size —
before capture losses, and subject to the real-device validation
above.

### 7.4 What "done" looks like

A transfer that today is measured in tens of minutes with an
all-or-nothing ending becomes: pick a file, show the codes, and the
receiver — which may start late, lose frames to glare, or be interrupted
by a tab switch — accumulates verified blocks until the SHA-256 check
passes and offers the download. The sender needs no feedback, no
pairing, and no shared state with the receiver beyond this document.
