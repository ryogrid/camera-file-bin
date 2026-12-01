# 02 — Sender Design

Status: design for implementation. Companion documents:
`01-transfer-format.md` (wire protocol — normative, not restated here except
where the sender binds to it), `03-receiver-design.md`,
`04-ui-design.md`, `06-carrier-evaluation.md`.

This document specifies the sending half of the redesigned transfer:
file intake, chunking, Reed–Solomon encoding, the frame schedule,
carrier rendering, display timing, the sender state machine, controls,
and error handling.

It replaces the current `src/components/Sender.tsx` design, whose known
defects are: payloads are JSON text wrapping base64 (≈33 % size inflation
plus JSON overhead, in QR *text* mode), redundancy is plain duplication of
shards rather than erasure coding (a missed shard can never be recovered
from its duplicates' siblings), the display runs at a fixed 2 fps via
`setInterval`, the QR is rendered as SVG through `qrcode.react` (string
input only — unsuitable for binary payloads, see §5.2), progress is shown
as a percentage that implies delivery on a channel that has none, and
errors are reported with `alert()`.

---

## 1. Architecture

The sender is a framework-free TypeScript class, `SenderEngine`, held by
the App component (see `04-ui-design.md`: engines live outside the React
components; components are views that subscribe to engine snapshots).
Nothing in the engine or in the protocol layer assumes a specific
symbology: frames are `Uint8Array`s, and rendering goes through the
`CarrierEncoder` interface (§5.1). Swapping QR for Aztec or a future
custom carrier touches only the carrier layer.

```
src/
  protocol/
    format.ts        frame codec (build/parse) + profile table — shared
                     with receiver, from 01
    crc32.ts         CRC-32 (IEEE) — shared
    sha256.ts        incremental SHA-256 (streaming file hash)
    rs.ts            Reed–Solomon over GF(256): encodeBlock() — shared
  carrier/
    carrier.ts       CarrierEncoder interface + carrier registry
    qrCarrier.ts     QR instance (via `qrcode` package)
    aztecCarrier.ts  Aztec instance (per 06-carrier-evaluation.md)
    gridCarrier.ts   Grid instance (06 §3.5)
    gridColorCarrier.ts  Grid Color instance (06 §3.6)
  engines/
    senderEngine.ts  SenderEngine: state machine, intake, schedule, timing
    schedule.ts      cycle construction (pure function, unit-testable)
    renderer.ts      canvas stage renderer (draws CarrierRenderable)
  components/
    Sender.tsx       view only: binds engine state to DOM
```

Engine-to-view contract (same pattern as the receiver):

```ts
export interface SenderState {
  state: SenderStatus;
  fileName: string | null;
  fileSize: number;
  profileId: ProfileId;
  carrierId: string;
  cycle: number;              // completed cycles of the current run
  positionInCycle: number;    // schedule index currently displayed
  cycleLength: number;        // frames per cycle, incl. META showings
  currentBlock: number;       // block index of the displayed frame
  blockCount: number;
  currentFrameKind: 'meta' | 'data' | 'parity';
  fps: number;                // configured display rate of the profile
  error: SenderError | null;  // fatal, sending stopped
  notice: string | null;      // non-fatal (wake lock denied, etc.)
}

export class SenderEngine {
  subscribe(fn: (s: SenderState) => void): () => void;
  getState(): SenderState;
  loadFile(file: File): Promise<void>;    // only in idle/ready/stopped (§2.1)
  setProfile(id: ProfileId): void;        // only in ready/stopped
  setCarrier(id: string): void;           // only in ready/stopped
  start(): void;                          // ready|stopped -> sending
  pause(): void; resume(): void;
  stop(): void;                           // sending|paused -> stopped
  restart(): void;                        // sending|paused|stopped -> sending, cycle 0
  dispose(): void;
}
```

The engine owns no DOM except through `Renderer` (§5.4) and the
platform services of §6 (fullscreen, wake lock), which it receives as
injected adapters so it stays testable.

---

## 2. File intake

### 2.1 Entry points

- **Drag & drop** onto the sender panel (with a visible drop state), and
- **file picker** (`<input type="file">`, no `accept` restriction — any
  file type is transferable).

Both funnel into `SenderEngine.loadFile(file)`. The view may call it
only when no run is active — in states `idle`, `ready`, and `stopped`.
While `sending` or `paused`, intake is disabled (04 §4.1): changing the
file means Stop first, so an accidental drop cannot silently kill a
transfer in progress. Calling `loadFile` discards any previously
prepared file and starts preparation of the new one. There is exactly
one file per session; the session ID (per 01) is generated at
preparation time (`crypto.getRandomValues`, 4 bytes), so re-preparing
the same file is a new session and a receiver holding the old session
will not mix frames.

### 2.2 Preparation pipeline

Preparation is asynchronous and happens once per file, before `ready`:

1. **Size gate.** Reject files above the hard cap (§2.3) with a
   guidance error, before reading anything. An empty file is **not**
   rejected: it is a valid META-only transfer (01 §5.4) — it prepares
   with C = 0, B = 0, and its schedule is META showings only.
2. **Streaming hash.** Read the file in 4 MiB slices
   (`file.slice(off, off + n).arrayBuffer()`) and feed an incremental
   SHA-256 (`protocol/sha256.ts`). `SubtleCrypto.digest` has no
   incremental API, and buffering a whole large file just to hash it
   would break the memory bound of §3.3; a compact pure-TS SHA-256
   (~120 lines, standard implementation) is deterministic and fast
   enough (hashing is not on the display path). The result goes into
   the META frame.
3. **Block plan.** From the selected profile: chunk payload size `P`,
   data frames per block `K ≤ 32`, parity frames per block `M ≤ 32`
   (derived in §3.1). `blockCount = ceil(fileSize / (K·P))`. The last
   block may have `K' < K` data frames; its parity count is unchanged —
   exactly M parity frames, per 01 §5.3.
4. **Schedule construction** (§4) — indices only, no payload copying.
5. Transition to `ready`. No frame payloads are encoded yet (§3.2).

Preparation progress (hashing a large file takes a moment) is reported
through the state as the `preparing` status with a 0–1 progress value;
the view shows a determinate progress bar, not a spinner.

### 2.3 Size guidance and hard cap

The channel is slow by nature. Net data throughput (payload bytes that
are file data, after parity overhead) per profile:

| Profile  | Payload | fps | Parity | Net rate  | 100 KiB | 1 MiB  |
|----------|---------|-----|--------|-----------|---------|--------|
| Reliable | 500 B   | 6   | 50 %   | ≈ 2.0 KB/s | ≈ 51 s | ≈ 8.7 min |
| Balanced | 800 B   | 8   | 25 %   | ≈ 5.1 KB/s | ≈ 20 s | ≈ 3.5 min |
| Fast     | 1200 B  | 12  | 12.5 % | ≈ 12.8 KB/s | ≈ 8 s | ≈ 1.4 min |

(A receiver needs any K distinct frames per block, from any cycles:
from cycle 2 on, every showing is fresh parity (01 §7), so a receiver
that starts mid-transfer — or is still missing chunks after cycle 1 —
keeps gaining new coding output from every showing it captures,
rather than needing a specific frame to come around again.)

Consequences, surfaced in the UI at selection time:

- **Soft guidance:** files up to ~1 MiB are the comfortable range. Above
  ~1 MiB the view shows the estimated single-cycle time for the chosen
  profile ("≈ 4 min per pass at Balanced") so the user chooses knowingly.
  This is a notice, not a block.
- **Hard cap: 64 MiB.** Above this, `loadFile` fails with
  `FileTooLarge` guidance (§8). The cap is set by the *receiver*, which
  must hold the reassembled file in memory; the sender enforces the same
  number so it never offers a transfer the reference receiver refuses.
  The sender's own memory use is block-bounded (§3.3) and would permit
  more; the cap is a protocol-level constant shared with
  `03-receiver-design.md` and lives with the profile table in
  `protocol/format.ts` (`MAX_FILE_SIZE`).

---

## 3. Chunking and Reed–Solomon encoding

### 3.1 Blocking

Per 01: the file is split into blocks of `K·P` bytes; each block is
encoded independently into `K` data frames and, in cycle 1, `M` parity
frames; any `K` distinct frames of a block reconstruct it. Later
cycles generate further parity frames for the block on demand (§3.2,
§4.1). `K` and `M` are per-block constants from the profile:

| Profile  | P (payload) | K  | M  | Frames/block | Block data |
|----------|-------------|----|----|--------------|------------|
| Reliable | 500 B       | 16 | 8  | 24           | 8,000 B    |
| Balanced | 800 B       | 32 | 8  | 40           | 25,600 B   |
| Fast     | 1200 B      | 32 | 4  | 36           | 38,400 B   |

Parity ratios are 50 % / 25 % / 12.5 % of K, per 01. For the final
partial block, `K' = ceil(remaining / P)` (min 1) real chunks exist —
and M does **not** scale: the cycle-1 parity count is the profile's M
for every block, the last included (01 §5.2–5.3). The sender transmits
the last block's `K'` real DATA frames plus all M PARITY frames; chunk positions
`K'..K−1` are virtual all-zero chunks for coding purposes, and the
receiver needs any `K'` distinct *real* frames of the last block to
reconstruct it (01 §5.3). The final chunk is zero-padded to `P` bytes
**for RS coding input only; the transmitted DATA payload is the true,
unpadded chunk** (01 §5.3), and the true file size in META tells the
receiver where to truncate. `K'` is recomputed by the receiver from
META's file size and chunk size — it is not transmitted per block.

### 3.2 When parity is computed: lazy, per block, with lookahead

Encoding the whole file eagerly would materialise
`fileSize · (1 + M/K)` bytes of frame payloads — 1.5× the file for
Reliable — for no benefit: frames are displayed strictly in schedule
order, block by block.

Instead:

- The engine encodes a block the first time the schedule approaches it
  and keeps a **lookahead window of 2 blocks**: while block *b* is on
  screen, block *b+1* is encoded (synchronously; see cost below) and
  block *b−1* is evicted once the schedule has passed it within the
  current cycle.
- From cycle 2, parity is **streaming**: there is no cycle-1 parity
  set to re-encode for display, because cycles ≥ 2 show fresh parity
  only (01 §7). Each extended parity frame is computed when its
  schedule slot approaches, under the same lookahead discipline: the
  block's chunk buffer is re-read from the file and the Cauchy row
  for the next index `j` is evaluated over it. The per-cycle
  renderable cache of §5.3 therefore applies to cycle 1; extended
  parity renderables are produced by the encode-ahead path per slot,
  like any other frame.
- RS encode cost per block: cycle-1 parity generation is `K·M` GF(256)
  multiply-accumulates per payload byte, i.e. worst case
  `16·8·500 ≈ 64 K` ops (Reliable) to `32·4·1200 ≈ 154 K` ops (Fast)
  per block — well under a millisecond-to-few-ms in JS with a
  log/exp-table implementation (`protocol/rs.ts`). An extended parity
  frame costs `K·P` multiply-adds (≤ 32 · 1200 ≈ 3.8 · 10^4) plus one
  row of Cauchy coefficients. (The coefficients of 01 §6.2 depend
  only on `K` and are computed once per session per index used, not
  per block.) Encoding never blocks a frame slot; if it ever did, the
  slot discipline of §5.3 degrades to holding the previous frame one
  extra slot, which the protocol tolerates (frames may repeat;
  receivers dedup).

Data frames require no computation: a data frame's payload is a slice
view into the block buffer read from the file.

### 3.3 Memory bounds

- File bytes: read per block via `file.slice()` → at most 2 blocks of
  raw data (`2 · K·P ≤ 76.8 KB`) plus their encoded parity
  (`2 · M·P ≤ 12.8 KB`) are resident at any time. The whole file is
  never loaded by the sender.
- The schedule (§4) would be an array of small index records
  (`{ kind, block, frame }`) — far too many for the largest permitted
  file (64 MiB at Reliable: 8,389 blocks × 24 frames ≈ 201 K frames),
  so the schedule is *generated*, not materialised: §4 defines it as a
  pure index→frame mapping computed on the fly, O(1) per step.
- Hashing state: O(1) beyond the 4 MiB read slice, which is freed per
  iteration (a 1 MiB slice is equally acceptable; 4 MiB chosen to reduce
  `Blob` read calls).

---

## 4. Frame schedule

### 4.1 Cycle construction

One **cycle** is one complete pass over all blocks. Cycle 1 shows
every frame of every block once; cycles ≥ 2 show, per block, the same
number of showings as cycle 1, all of them fresh parity (01 §7). The
receiver may start listening at any point, so cycles repeat
indefinitely until the user stops it (the channel is one-way; there
is no completion signal — §7.3).

Within cycle 1, frames are ordered:

1. **META first.** Every cycle starts with the META frame: a receiver
   that joins mid-transfer learns the file's parameters from the next
   cycle start at the latest.
2. **Blocks in ascending order** `0 … blockCount−1`; within a block,
   data frames first (`0 … K−1`; for the last block only its `K′` real
   chunks), then parity frames `0 … M−1`. (Data first: a receiver with
   a clean channel finishes each block before its parity is shown;
   parity then serves only receivers that missed something.
   Interleaving data and parity would delay every block's earliest
   completion.) Within a block, the sender permutes this order
   independently in each cycle (01 §7): the permutation is drawn per
   (cycle, block) from a seeded RNG, so the schedule stays a pure
   function. Block order and the META rule are not permuted. With a
   fixed order, a position-correlated loss — a glare spot hiding the
   same schedule positions every cycle — starves the same frames
   every pass, and a dead window wider than M makes completion
   impossible; the permutation re-deals which frames sit in the dead
   window each cycle.
3. **META interleaved (all cycles).** Per 01 §7, META is re-shown on a *time* rule,
   not only at cycle starts: whenever at least **2 seconds of display
   time** have elapsed since a META frame was last shown, the next
   frame displayed is a META frame. For any non-trivial file a cycle
   lasts far longer than 2 s, and a receiver joining just after a
   cycle start must not wait a whole cycle to learn the parameters.
   The schedule implements the rule with
   `metaEvery = 2 · fps − 1` non-META frames between META showings
   (Reliable: 11, Balanced: 15, Fast: 23): the next META then appears
   at most 2 s after the previous one under any reading of the elapsed
   interval (one slot *before* the 2 s mark measured from the end of
   the previous META's slot), so the schedule never breaches 01's MUST
   by a slot. The engine's timestamp clock (§5.3) is the authority;
   the count is how the pure schedule function expresses it. A
   receiver may also buffer data frames before META arrives (see 03),
   so this is a latency optimisation, not a correctness requirement —
   but it is part of the sender's protocol contract and is not
   optional.

Cycles ≥ 2 keep the same shape: per block, `K_b + M` showings of
fresh parity with indices continuing across cycles, **modulo the
block's index space** (01 §7): block `b`'s first extended index in
cycle `c ≥ 2` is `(M + (c−2)·(K_b + M)) mod (256 − K)`. The advance
wraps inside a batch when the space runs out mid-batch, so every
cycle keeps exactly `K_b + M` showings per block and the cycle
length below is the same for every cycle. Indices are ordered by
increasing index within the block (before the wrap point, then
from 0), with the same per-cycle within-block permutation applied
and the same META rule.

Formally, the schedule is a function, not a list. Let `F` be the total
non-META frames in a cycle (`Σ_b (K_b + M)` over blocks, where `K_b`
is block `b`'s real chunk count — `K`, or `K′` for the last block),
and `S` the cycle length in showings. The formula is the same for
every cycle, because each block contributes `K_b + M` showings in
cycle 1 (DATA + PARITY) and in later cycles (extended PARITY) alike.
For `F ≥ 1`:
`S = F + 1 + ⌊(F−1) / metaEvery⌋` — the leading META, plus one
insertion per *completed* group of `metaEvery` non-META showings. A
group that completes exactly at the cycle end gets no insertion: the
next cycle's leading META closes it, so META is never doubled at a
cycle boundary. For an empty file `F = 0` and `S = 1` (META only,
01 §5.4). `schedule.ts` exports:

```ts
export interface ScheduleEntry { kind: 'meta' | 'data' | 'parity';
                                 block: number; frame: number; }
export function cycleLength(plan: BlockPlan): number;
export function entryAt(plan: BlockPlan, cycle: number,
                        index: number): ScheduleEntry;
```

`entryAt` maps a (cycle, showing index) pair to (kind, block, frame)
arithmetically: subtract META insertions, then walk the block plan
(blocks are uniform except the last, so this is O(1)), resolve the
within-block position through the cycle's permutation, and — in
cycles ≥ 2 — translate the position into the block's continuing
parity index, modulo the block's index space.

**Grouping for multi-frame carriers.** When the selected carrier
reports `framesPerShowing = 3` (§5.1), the showings above are
presented as tiles formed from the schedule as follows. Grouping
runs over the **non-META entries** of the cycle in schedule order,
three per tile, in the order `entryAt` yields them. META entries
are never grouped: when the next schedule entry is META, its
single-symbol tile is shown at its schedule position, and grouping
resumes with the following non-META entry — the engine hands the
encoder the next three non-META entries by *peeking* across the
META entry, so a pending group is never consumed or flushed by a
META showing. A pass is one cycle; only at cycle end can a group
be short (1–2 entries), and it is padded by repeating the pass's
last non-META frame (a duplicate the receiver dedups, 01 §8.2).
For `framesPerShowing = 1` carriers, each entry is its own tile
and this paragraph is vacuous.

### 4.2 Position tracking

The engine tracks `positionInCycle` (0-based showing index) and
`cycle` (number of completed wraps). Both are state fields; the view
shows them (§7). Restart resets both to 0. Pause freezes them.

---

## 5. Rendering

### 5.1 The carrier interface

All symbology-specific work sits behind one interface
(`carrier/carrier.ts`):

```ts
export interface CarrierRenderable {
  // Opaque to the engine/renderer pair: the carrier's own draw routine
  // paints it. Keeping draw() on the renderable lets a carrier render
  // as canvas paths, an ImageBitmap, or (future) a DOM node.
  draw(ctx: CanvasRenderingContext2D, sizePx: number): void;
  modules: number;        // modules across, incl. quiet zone (for sizing)
  carrierId: string;
}

export interface CarrierEncoder {
  readonly id: string;                       // 'qr' | 'aztec' | …
  readonly displayName: string;
  // How many protocol frames one displayed tile carries: 1 for the
  // monochrome carriers, 3 for grid-color (06 §3.6). This capability
  // is the ONLY carrier property the schedule and engine read (§4.1):
  // it decides how many schedule entries one showing consumes.
  readonly framesPerShowing: 1 | 3;
  // Rejects with CarrierCapacityError if `bytes` cannot be represented
  // at the requested robustness. Must be deterministic. Async because
  // the Aztec encoder (zxing-wasm `writeBarcode`, 06 §3.2) returns a
  // Promise; the QR encoder resolves immediately. Encode-ahead (§5.3)
  // absorbs the latency uniformly for all carriers.
  encode(bytes: Uint8Array, opts: CarrierEncodeOptions):
    Promise<CarrierRenderable>;
  // Present iff framesPerShowing > 1: encode ONE tile from exactly
  // framesPerShowing frames, in channel order (R, G, B for 3). The
  // engine hands over the next framesPerShowing non-META schedule
  // entries (peeked, not consumed, across a META interruption, §4.1);
  // META frames are never passed to encodeTile.
  encodeTile?(frames: Uint8Array[], opts: CarrierEncodeOptions):
    Promise<CarrierRenderable>;
}

export interface CarrierEncodeOptions {
  // Per-profile robustness, mapped per carrier (§5.2): QR error-
  // correction level, Aztec error-correction percentage, …
  robustness: 'low' | 'medium' | 'high';
}
```

Profiles (01) are defined by payload size, parity ratio, and fps — all
carrier-independent. Robustness maps per carrier: Reliable →
`high`, Balanced → `medium`, Fast → `low`. For QR those are exactly
01's levels Q / M / L. Aztec is the v1 exception: it ignores the
per-profile levels and uses one flat `eccPercent` for all profiles
(§5.2, 06 §3.2). The registry (in `carrier/carrier.ts`) lists the
available carriers; the engine selects one by ID and never branches
on which it is. The one carrier property the schedule and engine do
learn is the `framesPerShowing` capability above — a number, not an
identity: they never learn the carrier's name, and no code path
branches on which carrier was selected.

### 5.2 Carrier instances

**QR (reference carrier, default).** Implemented with the **`qrcode`**
npm package (v1.5.x), using `QRCode.create` with an explicit byte-mode
segment and `toCanvas` rendering:

```ts
const qr = QRCode.create([{ data: bytes, mode: 'byte' }],
                         { errorCorrectionLevel: 'Q' /* per robustness */ });
```

Why this package, and why not the incumbent `qrcode.react`:

- **Binary input.** `qrcode` accepts `Uint8Array` segment data and
  encodes it in QR byte mode verbatim. `qrcode.react` accepts only a
  string `value`; JavaScript strings are UTF-16, and any byte ≥ 0x80 in
  the payload would be re-encoded as multi-byte UTF-8 (or mangled),
  corrupting the frame. Encoding binary as base64-in-string — the
  current implementation's approach — wastes ≈33 % of the channel and
  is precisely what the new format eliminates. There is no supported
  byte-mode path through `qrcode.react`; it is therefore unsuitable,
  independent of rendering concerns.
- **Rendering cost.** `qrcode.react` produces an SVG element whose DOM
  is rebuilt per frame; at 12 fps with ~150×150-module codes this is
  thousands of DOM nodes churned per second. `qrcode` draws modules
  onto a `<canvas>` with path fills — no DOM churn, and the canvas is
  what `Renderer` composites onto the stage (§5.4).
- **Determinism.** `QRCode.create` with fixed segments and EC level
  always yields the same module matrix for the same bytes, which the
  timing discipline of §5.3 relies on (encode happens before the slot
  boundary, never during it).

Capacity guard: the largest frame (Fast: 1217 B total, per 01 §4.2)
at EC level L fits QR version **25** (V24-L = 1171 < 1217 ≤ V25-L =
1273, per 01 §9.3) of 40 — comfortably inside QR's 2,953-byte EC-L
byte-mode ceiling. If `QRCode.create` ever throws (it should not,
given the profile constants), the engine maps it to a fatal
`EncodeError` (§8) rather than displaying a truncated code.

**Aztec.** Implemented per the findings of `06-carrier-evaluation.md`
(the encoder is zxing-wasm's writer, `writeBarcode`, 06 §3.2),
exposing the same `CarrierEncoder` shape: `Uint8Array` input, encoded
as binary data. Robustness is **not** mapped per profile in v1: all
profiles use a single `eccPercent` of **23** — the writer's standard
default share — passed explicitly to `writeBarcode` as the sender
constant `AZTEC_ECC_PERCENT` (06 §3.2 fixes the constant and the
per-profile layer counts at that share). Aztec has no quiet-zone
requirement (it has a central bullseye finder), which the renderable's
`modules` count reflects; the stage still paints a white surround
(§5.4) for visual stability.

**Grid and Grid Color.** The custom Grid carrier (06 §3.5) renders a
bit matrix to the stage canvas at integer module scale. Its colour
variant (06 §3.6, carrier id `grid-color`) composites three grid
symbols into one RGB image — one symbol per colour channel — carrying
three protocol frames per tile, in R, G, B sequence order, grouped
from the non-META schedule sequence per §4.1. META is never grouped:
a META showing is a separate single-symbol (monochrome grid) tile,
shown at its schedule position between grouped tiles. Integer
module scale is a hard requirement for the colour variant (a
fractional scale produces
moiré that collapses decoding; 06 §3.6), so the stage size is chosen
to land on an integer number of device pixels per cell. Grid Color
exists only at the grid sizes for 517 B and 817 B frames, so it is
unavailable with the Fast profile (04 §4.3.1); the encoder rejects
longer frames with `CarrierCapacityError` like any carrier.

**Custom carriers** (e.g. a purpose-built grid code decoded by bespoke
WASM) register an encoder in the same registry when they exist; the
sender engine, schedule, and timing are unchanged, apart from
reading the new carrier's `framesPerShowing` capability (§5.1).
See `03-receiver-design.md` §8 for the matching decoder side.

### 5.3 Display timing

Frame changes are driven by a **`requestAnimationFrame` loop with
timestamp arithmetic**, not `setInterval`:

- The profile fixes the slot duration `slotMs = 1000 / fps`.
- The engine keeps a phase accumulator: on each rAF tick it adds the
  elapsed wall time since the previous tick (clamped to ≤ 250 ms per
  tick to absorb scheduling hiccups) to `phaseMs`. The displayed
  showing index is `baseIndex + floor(phaseMs / slotMs)` (mod cycle
  length). When the computed index changes, the engine encodes (from
  the already-prepared block cache) and paints the new frame *in that
  same tick*, so a frame change is always aligned to a vsync and never
  lands mid-refresh — the receiver's camera sees only whole frames,
  never a torn half-painted code.
- `setInterval` is rejected: it drifts against the display refresh,
  can deliver bunched callbacks after a stall (advancing several slots
  in one paint — a frame the camera never had a full slot to capture),
  and is throttled unpredictably in background tabs. The accumulator
  model guarantees every showing occupies at least one full slot of
  *visible* time: when the tab is hidden, rAF stops firing, `phaseMs`
  freezes, and the current frame simply remains on screen longer.
  Nothing is skipped, and no catch-up burst happens on return. This is
  also what makes pause trivial (§6): pause stops accumulating.
- Encode-ahead: the *next* showing's renderable is prepared during the
  current slot. Encoding is asynchronous for all carriers (§5.1), so
  preparation starts as soon as the current showing is painted and
  even a WASM round-trip (Aztec) fits inside a slot; the slot-boundary
  tick only paints. If preparation ever misses the boundary, the
  current frame is held one extra slot — safe by protocol (receivers
  dedup repeats). A held frame is not re-rendered: it keeps its
  already-rendered form (including, for the Grid carrier, its sync
  byte — 06 §3.5.1).

### 5.4 Stage rendering

`Renderer` owns a single `<canvas>`:

- **Size.** The stage is a square sized by 01 §9.3's rule:
  `R = min(90vw, 90vh)`, with `R = 640` px where the display area
  allows and the viewport formula gives less; on smaller screens
  `R = min(90vw, 90vh)` — the code scales down, never up beyond its
  container. The backing store
  is scaled by `devicePixelRatio` (capped at 2) so module edges stay
  crisp on high-DPI screens; module edges must align to whole device
  pixels where possible — the carrier's `draw` receives the exact
  device-pixel size and floors the module pitch, centring the code.
- **Quiet zone & surround.** The stage background is pure white and
  extends at least 4 modules beyond the code on all sides (for QR the
  quiet zone is part of the renderable; for carriers without one the
  renderer still paints the white surround). No UI chrome, text, or
  progress ring is drawn inside the stage — anything moving near the
  code costs the receiver recognition accuracy.
- **No interpolation.** `image-rendering: pixelated` (and no canvas
  smoothing) so modules remain hard-edged squares at any scale.

### 5.5 Fullscreen, wake lock, brightness

- **Fullscreen.** A "Present" control requests fullscreen on the stage
  container (`element.requestFullscreen()`), which maximises code size
  and removes browser chrome. Best-effort: rejection (iframe policy,
  user gesture rules) produces a notice, never an error state. Exiting
  fullscreen does not pause sending.
- **Screen Wake Lock.** On entering `sending`, the engine requests
  `navigator.wakeLock.request('screen')` (where available) so the
  display does not sleep mid-transfer; it re-requests on
  `visibilitychange` back to visible (wake locks are released by the
  platform when the tab hides) and releases the lock on pause, stop,
  and dispose. Failure (API absent, battery policy) is a non-fatal
  notice: "Screen may sleep during transfer."
- **Brightness.** The app cannot set OS brightness; the sender view
  shows a one-line hint next to the stage ("Raise screen brightness
  for best results") while sending. This is guidance copy, not a
  control.

---

## 6. State machine

```
            loadFile           prepare ok
  ┌──────┐ ───────────▶ ┌───────────┐ ────────▶ ┌───────┐
  │ idle │              │ preparing │           │ ready │
  └──────┘ ◀─────────── └───────────┘           └───┬───┘
      ▲            prepare fails (error shown)      │ start
      │                                             ▼
      │      stop                ┌────────┐ pause ┌─────────┐
      └───────────────────────── │ paused │ ◀──── │ sending │
              ┌───────────────── └────────┘ ────▶ └────┬────┘
              │                     resume            │ stop
              │                                       ▼
              │                                  ┌─────────┐
              └──────────── loadFile ─────────── │ stopped │
                                                 └─────────┘
                              start/restart from stopped → sending (cycle 0)
```

States: `idle` (no file), `preparing` (hashing/planning, progress in
the state), `ready` (prepared, stage shows META as a static preview so
the user can aim the receiver before starting), `sending`, `paused`
(frame frozen, phase accumulator held), `stopped` (run ended by user;
stage shows META preview again; cycle/position retained for display
but `start` begins a fresh run at cycle 0).

Rules:

- Profile/carrier changes are accepted only in `ready` and `stopped`
  (they change the block plan, i.e. they re-run preparation steps 3–4;
  the hash from step 2 is reused). Changing either mid-run is not
  offered — a receiver mid-session would see a different block plan
  under the same session ID, which the protocol forbids in effect.
- `loadFile` is accepted only in `idle`, `ready`, and `stopped` (the
  view disables intake in `sending`/`paused` — Stop first, per
  04 §4.1 and §2.1). It discards the previous preparation and
  re-enters `preparing` with a **new session ID**.
- Tab switches: the App keeps `SenderPanel` and `ReceiverPanel`
  mounted simultaneously (panels are hidden, not unmounted — see 04),
  and the engine lives in the App regardless. A hidden sender keeps
  its state machine, schedule position, and prepared blocks; its rAF
  loop simply stops advancing while hidden (§5.3), and the wake lock
  is re-acquired on return to visibility. Nothing about a run is
  stored in component state, so unmount/remount of the view is
  harmless.

---

## 7. Controls and honest progress

### 7.1 Controls (view binds these to engine methods)

- File intake (drop zone + picker button) with selected file name/size.
- **Profile selector**: Reliable / Balanced / Fast, each labelled with
  its payload/fps/parity and a plain-language hint ("slowest, most
  robust" / "default" / "fastest, needs a steady camera").
- **Carrier selector**: populated from the carrier registry (QR
  default; Aztec, Grid, and Grid Color when shipped). Shown only if
  more than one carrier is registered.
- Start / Pause / Resume / Stop / Restart buttons, enabled per state.
- Present (fullscreen) toggle; wake-lock and brightness hints (§5.5).

### 7.2 Indicators

- Configured fps and slot time ("8 fps · 125 ms/frame").
- **Cycles completed** counter (wraps of the full schedule).
- Current position: "Frame 137 of 1,204 in this cycle", current block
  ("Block 12 of 84") and frame kind (META / data / parity, with the
  frame index within its block).
- Estimated cycle duration for the chosen profile and file.

### 7.3 Honesty rule

The channel is one-way: the sender **cannot know** whether anything
was received. The UI therefore never shows a delivery percentage and
never uses the words "sent", "delivered", or "complete" about the
file. What is shown is exactly what is true: cycles completed and
current position (§7.2), captioned "The receiver may need more than
one full cycle. Keep cycling until the receiver reports completion."
The current implementation's "Progress: N %" is removed for this
reason. Stopping is always a user decision; the engine has no
auto-stop condition.

---

## 8. Error handling

All errors surface in an inline status region in the sender view
(`role="alert"`, `aria-live="polite"`). **`alert()` is not used
anywhere.** Fatal errors move the engine to `idle` (file rejected) or
back to `ready` (run-level failure) with the error in the state;
non-fatal conditions are notices that do not change state.

| Condition | Kind | Behaviour |
|---|---|---|
| File > 64 MiB | fatal (intake) | `FileTooLarge`: message states the cap and the reason (receiver memory), plus the estimated time even at Fast, so the user understands it is a channel limit, not an arbitrary refusal |
| File read failure (slice/arrayBuffer rejects) | fatal (prepare) | "The file could not be read." → `idle` |
| Carrier capacity / encode failure | fatal (run) | `EncodeError` → `ready`; message names the carrier and profile; should be unreachable given profile constants (§5.2) |
| Wake lock unavailable/denied | notice | "Screen may sleep during transfer." |
| Fullscreen rejected | notice | "Fullscreen was blocked by the browser." |
| Tab hidden during sending | — | Not an error: display freezes on the current frame, resumes on return (§5.3, §6) |

Developer diagnostics go to `console` only, and the per-frame
`console.log` firehose of the current implementation is removed —
logging every frame at 12 fps measurably perturbs the timing loop.

---

## 9. What is removed from the current implementation

- `splitFileIntoShards` / JSON + base64 framing / duplication-as-
  redundancy (`src/utils/fileUtils.ts`) — replaced by
  `protocol/format.ts` + `protocol/rs.ts` per 01.
- `qrcode.react` (`QRCodeSVG`, string value, EC level H fixed) —
  replaced by the carrier layer (§5); `qrcode.react` leaves
  `package.json`, `qrcode` enters it.
- Fixed 2 fps `setInterval` loop — replaced by §5.3.
- Percentage "progress" — replaced by §7.2/§7.3.
- `alert()` on preparation failure — replaced by §8.
