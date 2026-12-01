# 06 — Carrier Evaluation

Evaluation of the on-screen **carrier** — the symbology a protocol frame is
drawn as on the sender's screen and read back from the receiver's camera —
and the decision for which carriers the v1 build ships.

Related documents:

- `01-transfer-format.md` — the binary frame format (META / DATA / PARITY,
  per-frame CRC-32, Reed–Solomon block erasure coding). Frames are
  **carrier-agnostic byte strings**: every candidate below transports the
  identical bytes; only the rendering and the read-back differ.
- `02-sender-design.md` — sender engine and frame schedule.
- `03-receiver-design.md` — camera pipeline and receiver engine.
- `04-ui-design.md` — §4.3.1 exposes the carrier as one sender-side
  setting; the receiver has no carrier control and attempts every shipped
  carrier. The option list and the default are decided here.

Ryo has explicitly allowed non-QR carriers for this redesign, including a
custom method implemented in C / C++ / Rust and loaded as WASM when no
library exists. This document uses that allowance where it pays.

---

## 1. Inputs and yardsticks

### 1.1 What the carrier must hold

One frame of the protocol, by profile (payload + **17 B** of frame
overhead — 7 B prefix, 6 B body header, 4 B CRC-32, per
`01-transfer-format.md` §4.2; the protocol's Reed–Solomon parity is
*across* frames, not inside one):

| Profile | Frame size | Character |
|---|---|---|
| Reliable | 500 B payload → **517 B** per frame | Small frames, most parity |
| Balanced | 800 B payload → **817 B** per frame | Default |
| Fast | 1200 B payload → **1217 B** per frame | Large frames, least parity |

A carrier that cannot hold 1217 B in a single symbol cannot serve the Fast
profile at all; that is a hard gate, not a preference.

### 1.2 The channel

- Sender: a desktop/laptop/tablet screen (sometimes a phone), displaying
  one symbol at a time, animated at the profile's frame rate.
- Receiver: a handheld phone camera, uncontrolled distance, angle,
  lighting, glare, and screen technology (LCD / OLED, night-shift and
  blue-light filters possibly active on the *sender*).
- The current implementation fails here: a ≈149×149-module QR symbol
  (version ≈33, at EC-H) rendered at ≈3.1 px/module, decoded
  unreliably (`00-overview.md` §1.2, `01-transfer-format.md` §9.3).
  The redesign's stage size follows 01 §9.3's render rule:
  `R = min(90vw, 90vh)`, with a floor of 640 px where the display area
  allows.

### 1.3 Yardstick

All size figures below are computed at the **640 px desktop stage**
(01 §9.3's render floor) and
expressed as **stage pixels per module/cell, counting the full rendered
tile including the symbology's required quiet zone** — that is what
determines whether a camera can resolve the symbol. (On a phone-sized
stage of ≈360 px, multiply by ≈0.56.) As a rule of thumb for handheld
decoding, ≥5 px/module is comfortable, ≈4 px/module is marginal, and
≈3.5 px/module and below is where the current implementation already
fails. The camera's *effective* pixels per module are lower than the
stage figure (the symbol fills only part of the camera frame, at an
angle); the stage figure is a comparison yardstick, not a guarantee.

### 1.4 Decision criteria, in order

1. **Recognition robustness** on the screen→camera channel (Ryo's primary
   complaint). Finder design, module size at the required capacity, and
   decoder maturity dominate.
2. **Throughput**: payload bits per displayed cell (less symbol for the
   same frame = larger cells = fewer missed frames) and per-frame decode
   cost at 8–12 fps.
3. **Implementation risk in this round**: verified library support for
   *both* encode and decode in the browser, WASM self-hosting on GitHub
   Pages (no runtime CDN), license, and maintenance.

---

## 2. Summary

Frame = 517 / 817 / 1217 B (Reliable / Balanced / Fast). Sizes are the
smallest symbol that holds the frame, at the 640 px yardstick (§1.3).

| Carrier | Reliable | Balanced | Fast | Encode in browser | Decode in browser | Verdict |
|---|---|---|---|---|---|---|
| **QR Code** (EC Q/M/L per profile) | V22 · 105 mod · **5.7 px** | V23 · 109 mod · **5.5 px** | V25 · 117 mod · **5.1 px** | ✅ `qrcode` npm | ✅ zxing-wasm | **Ship — default** |
| **Aztec Code** | 95 mod · **6.7 px** (measured) | 117 mod · **5.5 px** (measured) | 143–147 mod · **≈4.4 px** (measured) | ✅ zxing-wasm | ✅ zxing-wasm | **Ship — standard option** |
| **Custom grid** (ours) | 72×72 cells · **8.9 px** | 88×88 cells · **7.3 px** | 104×104 cells · **6.2 px** | ✅ trivial (canvas) | ⚠️ ours, Rust→WASM | **Ship — experimental fast carrier** |
| **Custom grid, colour** (`grid-color`, §3.6) | 72×72 cells · **8.9 px** · 3 frames/showing | 88×88 cells · **7.3 px** · 3 frames/showing | — not offered | ✅ trivial (canvas) | ⚠️ ours, Rust→WASM (plane split) | **Ship — opt-in fast mode, good light** |
| Data Matrix | 88×88 · 7.1 px | 120×120 · 5.2 px | 132×132 · 4.8 px | ✅ zxing-wasm | ✅ zxing-wasm | Not shipped — no clear gain, weakest finder |
| JAB Code (colour) | ≈3 bits/module ⇒ smallest symbols of all | — | est. 65–85 mod · ~7.5–10 px | ❌ C reference only, port required | ❌ same | Not shipped — colour channel untrustworthy here |
| PDF417 | — | — | ❌ **does not fit** (max 1108 B) | ✅ zxing-wasm | ✅ zxing-wasm | Rejected — capacity + geometry |
| HCCB | — | — | — | ❌ proprietary, discontinued | ❌ | Rejected — dead ecosystem |

Payload efficiency (frame bits ÷ displayed tile cells, Balanced frame,
counting each carrier's full tile including its required quiet zone):
QR ≈ 48%, Aztec ≈ 48% (at the measured symbol size, §3.2), Data
Matrix ≈ 44% (after its size step-up), grid ≈ 84%. The rest of each symbol is finder, format metadata, and
in-symbol error correction — necessary, but it is why the same frame
needs 117 tile-modules of QR and only an 88×88 grid of cells. The
colour grid (§3.6) keeps the grid's ≈84% per plane and shows three
frames per tile, tripling frames per showing where the colour
channel holds up.

---

## 3. Candidate evaluations

### 3.1 QR Code (baseline)

**Capacity.** Byte mode, at the **profile's own EC level** — the
profiles' abstract robustness levels (high / medium / low) map to QR
**Q / M / L** (`01-transfer-format.md` §9.1, `02-sender-design.md`
§5.1); byte capacities per ISO/IEC 18004, as tabulated by the Thonky
QR tutorial:

| Frame | EC | Smallest version | Symbol | Tile (incl. 4-mod quiet zone) | px/module @640px |
|---|---|---|---|---|---|
| 517 B | Q | V22 (Q cap. 565 B; V21-Q = 509 B misses) | 105×105 | 113 | 5.7 |
| 817 B | M | V23 (M cap. 857 B; V22-M = 779 B misses) | 109×109 | 117 | 5.5 |
| 1217 B | L | V25 (L cap. 1273 B; V24-L = 1171 B misses) | 117×117 | 125 | 5.1 |

No profile uses EC-H: at EC-H the Fast frame would need V39 (173
modules, 3.5 px/module at the yardstick — back at the current
implementation's failure mode). The protocol's cross-frame
Reed–Solomon already handles whole-frame loss, so in-symbol EC only
needs to cover partial glare/blur, which the per-profile levels do.
META frames are the exception to the per-profile mapping: on QR they
are encoded at **EC-Q regardless of profile** (01 §4.1); on the other
carriers META uses a robustness at least as strong as the profile's
DATA setting (for Aztec in v1 that is the same flat `eccPercent`,
§3.2; Grid has no per-frame robustness knob, so the rule is vacuous
there).

**Encode.** npm `qrcode` (node-qrcode), v1.5.4, MIT. Pure JS, renders
to canvas synchronously (its `CarrierEncoder` Promise simply resolves
immediately — the interface is async for all carriers because the
Aztec encoder is a WASM call, `02-sender-design.md` §5.1). Binary
input is supported properly: the README explicitly documents passing
a `Uint8Array`/`Uint8ClampedArray` (or Buffer) as a byte-mode segment
rather than a string, which is exactly our frame bytes. The library
is mature and effectively feature-complete (the symbology is frozen),
so its low release cadence is not a maintenance risk.

**Decode.** zxing-wasm (ZXing-C++), reader build ≈1.04 MiB WASM,
self-hostable. ZXing's QR detector is the most battle-tested
open-source screen/camera QR reader available to the web platform, and
the same engine ships in countless production scanners.

**Robustness on this channel.** Three large finder patterns give fast,
unambiguous lock and full perspective correction; every phone's stock
camera app also reads QR, which is an operational fallback (the user
can point a second phone at the sender to sanity-check what is being
sent — no other candidate except Aztec-in-some-apps offers anything
like this). Weakness: at Reliable and Balanced,
QR's modules are the joint-smallest of the shipped set — the
experimental Grid's cells are larger, and measured Aztec sits
between the two at Reliable and level with QR at Balanced. At Fast,
QR's 5.1 px/module is beaten only by the Grid; the measured Aztec
symbol is larger still (§3.2). QR stays comfortably above the ≈4 px
marginal zone at every profile. (The current implementation's
failure came from EC-H at a fixed 480 px render, not from QR
itself.)

**Verdict: ship as the default carrier for all profiles.**

### 3.2 Aztec Code

**Capacity.** ISO/IEC 24778. In v1, Aztec uses **one `eccPercent` for
all profiles: 23** — the zxing-wasm writer's standard default share —
passed explicitly to `writeBarcode` as the sender constant
**`AZTEC_ECC_PERCENT = 23`** (also stated in `02-sender-design.md`
§5.2). The profiles' abstract robustness levels are *not* mapped to
per-profile Aztec percentages in v1; the protocol layer's parity
ratio and payload size carry the profiles' robustness difference.

**Measured symbol sizes (operative).** The implementation round
measured what the shipped writer actually produces at `ecLevel=23%`,
and those measurements — not the standard's table — are what the
sender renders:

| Frame | Symbol (measured) | Quiet zone | px/module @640px |
|---|---|---|---|
| 517 B | 95×95 | **none** | 6.7 |
| 817 B | 117×117 | **none** | 5.5 |
| 1217 B | 143×143 – 147×147 (payload-dependent) | **none** | ≈4.4 |

Why these differ from the paper figures: ISO Table 1's byte
capacities are tabulated at exactly this recommended share (23% of
symbol capacity plus 3 codewords) and suggest that 16 / 21 / 26
layers (83 / 105 / 125 modules) would hold the three frames with
headroom. **The zxing-wasm (zint-based) writer's layer selection
does not match ISO Table 1**: at the same nominal 23% it chooses
materially larger symbols, and the read-back EC level reports
24–27%. The ISO-table layer counts and module sizes quoted in an
earlier revision of this section (83 / 105 / 125) are therefore
withdrawn. Capacity itself is not at risk — the writer simply uses
a bigger symbol — but the density conclusion changes:

Aztec's central bullseye finder replaces QR's three corner finders, and
the symbology requires **no quiet zone at all** — the symbol may touch
the edges of its tile. At Reliable, Aztec's modules are larger than
QR's (6.7 vs 5.7 px/module); at Balanced the two are level
(5.5 px/module each); at Fast Aztec is *worse* than QR (≈4.4 vs
5.1 px/module) and falls into the marginal zone. Aztec is therefore
**not** the density upgrade it appeared to be on paper. What remains
in its favour: no quiet zone to size or pollute, a central finder
that locks even when the symbol fills the camera frame, and the full
≈23% in-symbol correction at every profile (QR reaches its Fast
size only by dropping to EC-L). Its built-in Reed–Solomon is layered
around the finder in a spiral, so local damage is spread across
codewords rather than concentrated.

**Encode — the decisive check.** Aztec encoding in the browser is
available today: **zxing-wasm lists Aztec as both readable ✅ and
writable ✅** in its supported-formats table (package README, verified
2026-12-01), and `writeBarcode` accepts a `Uint8Array` of raw bytes, so
our binary frames encode directly with no text transcoding. The same
library therefore covers Aztec encode, Aztec decode, and QR decode;
the writer subpath (≈636 KiB WASM) can be lazy-loaded only on the
sender side. zxing-wasm itself is MIT-licensed (wrapper) over
Apache-2.0 ZXing-C++; current release line v3.x, actively maintained.
One acceptance gate for the implementation round (§5.3): round-trip
the largest frame (1217 B → a 143–147-module symbol, measured above)
through `writeBarcode` → `readBarcodes`, at `eccPercent` **23**
exactly, before the Aztec option is enabled in the UI, since the
format table proves the API exists, not that our exact size was
exercised. (The gate passed in the implementation round; the sizes
above are its measurements.)

**Decode.** zxing-wasm, same reader build as QR. ZXing-C++'s Aztec
detector is production-proven at scale — European rail tickets (ERA /
DB) are Aztec codes decoded by this code base in volume.

**Robustness on this channel.** The central finder locks quickly even
when the symbol fills the camera frame (no corners to clip), and there
is no quiet zone for a bright UI neighbour to pollute. Aztec has no
mirrored-reading ambiguity in practice for ZXing. Weaknesses: fewer
third-party readers than QR (stock camera apps generally do *not*
read Aztec, so the debugging fallback is weaker), and the symbol is
less familiar to users.

**Verdict: ship as the alternative standard option for all
profiles** — labelled by effect ("no margins, central finder", per
`04-ui-design.md` §4.3.1). It is not the density win the ISO table
promised (see the measured sizes above), but its central finder and
zero quiet zone make it the most forgiving standard carrier when
the symbol fills the frame, and it costs one already-planned
library.

### 3.3 Data Matrix

**Capacity.** ECC 200, byte capacities per ISO/IEC 16022 (square sizes
only; the rectangular sizes top out at 47 B and are irrelevant here).
Data Matrix has a *fixed* ≈25% EC share — no level to trade.

| Frame | Smallest symbol | Byte capacity | Tile (incl. 1-mod quiet zone) | px/module @640px |
|---|---|---|---|---|
| 517 B | 88×88 | 574 B | 90 | 7.1 |
| 817 B | **120×120** | 1048 B | 122 | 5.2 |
| 1217 B | 132×132 | 1302 B | 134 | 4.8 |

The Balanced row is the story: the 104×104 symbol holds **814 B —
three bytes short of the 817 B frame** — so Balanced steps up two
size classes to 120×120, landing near Aztec's *Fast* density for a
*Balanced* frame.

**Encode / decode.** Both ✅ in zxing-wasm (verified in the same format
table), so Data Matrix would cost no new library.

**Robustness on this channel.** Data Matrix's finder is a solid
L-shaped border plus alternating clock tracks on the other two sides —
the least visually distinctive finder of the three standard candidates.
It was designed for fixed industrial scanners over printed parts;
ZXing's detector handles camera input, but the L-border is easier to
confuse with screen bezels, window frames, and UI edges in a handheld
view than QR's three finders or Aztec's bullseye, and a clipped corner
removes finder and clock information simultaneously.

**Verdict: not shipped.** Against the *measured* Aztec symbols
(§3.2) it is a wash on module size — better at Reliable and Fast,
worse at Balanced — and its finder is the weakest of the three
standard candidates for this channel, so shipping a third standard
carrier would split testing effort for no clear user-visible gain.
Because zxing-wasm already reads it, it remains a zero-cost future
option if field data ever argues for it.

### 3.4 JAB Code (colour)

**The offer.** JAB Code (Fraunhofer SIT, standardised as ISO/IEC
23634:2022) encodes data in coloured modules: 8 colours = 3 bits per
module, roughly **3× the data density** of monochrome matrix codes at
comparable error correction (the authors' figure; their example puts a
payload in an 85×85-module symbol where QR needs ≈2.5× the area).
Applied to our frames, the Fast frame would land on the order of
65–85 modules per side — ≈7.5–10 px/module at the 640 px yardstick,
the best raw density of any candidate. Error correction is LDPC with selectable
strength; the symbol stores its colour palette redundantly as an
in-symbol reference.

**Library status — verified.** The only maintained implementation is
Fraunhofer SIT's reference implementation in C (C11):
`github.com/jabcode/jabcode`, LGPL v2.1, encoder + decoder, aimed at
print/document-security use. **No maintained JavaScript or WASM build
exists** (checked npm and the project site, 2026-12-01); adopting JAB
means owning an Emscripten port of the full LDPC codec and its colour
pipeline, and being the only tester of that port.

**Robustness on this channel — the disqualifier.** JAB was designed
for *print → scan*, where the palette is fixed at print time and the
in-symbol palette reference calibrates the read. Our channel is
*screen → camera*, and colour is precisely the least stable quantity
on it:

- Sender displays clip and shift gamut (sRGB LCD vs wide-gamut OLED),
  and night-shift / blue-light filters — common exactly in the dim
  rooms where transfers happen — remap the palette wholesale.
- Phone cameras apply auto white balance that *hunts between frames*
  of an animated sequence, so the same displayed colour classifies
  differently from frame to frame.
- Ambient light colour temperature adds a further uncontrolled cast.

A monochrome carrier spends all of its signal on luminance, which
survives every one of those transforms; JAB spends two-thirds of its
signal on chroma, which survives none of them reliably. Ryo's primary
complaint is recognition reliability — adopting the one carrier whose
capacity rests on colour fidelity would optimise the wrong axis.

**Verdict: not shipped.** Revisit only if the monochrome carriers
measurably plateau *and* a maintained WASM build appears; neither
condition holds today. Note the boundary of this verdict: it is
about *per-module colour classification* — asking the camera to
decide which of 8 colours a module is. Channel multiplexing, three
independent monochrome symbols carried one per colour channel,
makes no classification demand at all and is evaluated separately
as Grid Color (§3.6).

### 3.5 Custom monochrome grid ("Grid")

A carrier designed for exactly this channel, owned by this project.
Encoding is trivial (draw cells on a canvas — no library); the decoder
is the work, specified here tightly enough to implement as a small
Rust→WASM module.

#### 3.5.1 Layout

An N×N grid of square cells, 1 bit per cell, no quiet zone (a 1-cell
white border is rendered by the tile for exposure comfort and is not
part of the format):

- **Finder patterns** in the four corners, each occupying a 7×7 block:
  concentric squares (black ring, white ring, 3×3 black core) — the
  classic finder whose centre scanline gives the unmistakable
  1:1:3:1:1 run-length ratio. The bottom-right finder is a *variant*
  (checkerboard core), which resolves the symbol's rotation. The four
  finder centres sit at grid coordinates **(3,3), (N−4,3), (3,N−4),
  (N−4,N−4)** — the known geometry the homography of §3.5.3 step 3 is
  computed from.
- **Timing strips** along all four edges in the lanes between finders
  (4 × (N − 14) cells), alternating black/white in fixed phase. They
  validate a lock, and give per-edge sampling-phase references.
- **Header**: the **first 80 cells of the data area, in row-major
  order** — not a dedicated row, so the header fits every grid size,
  including the 72-wide Reliable grid (whose top data row segment
  between the finders is only 58 cells). Fields, in order: magic
  `0x43 0x47` ("CG", 2 B) · format version (1 B, **value 1**) ·
  grid-size code (1 B: **0 → 72, 1 → 88, 2 → 104**) · payload length
  in bytes (2 B, little-endian) · **sync byte** (1 B) · reserved
  (1 B, zero) · header CRC-16 (2 B). The header CRC is
  **CRC-16/CCITT-FALSE**: polynomial `0x1021`, initial value
  `0xFFFF`, refin/refout **false**, xorout `0x0000`, check value
  `CRC("123456789") = 0x29B1`, stored most-significant byte first,
  computed over the preceding 8 header bytes.
  The **sync byte** is a carrier-local counter with pinned semantics:
  it is incremented once per distinct frame *showing the sender
  renders* — every rendered schedule position takes the next value,
  including a repeat of the same protocol frame in a later cycle —
  and wraps at 256. A frame *held* across a pause or an extra slot
  (`02-sender-design.md` §5.3) is not re-rendered and keeps its sync
  value. Equality of (sync byte, payload length) therefore reliably
  means "the same showing, re-photographed", and after a lock the
  receiver can detect "new frame vs re-photograph" by reading these
  80 known cells instead of decoding the whole symbol.
- **Data area**: every cell after the header, filled row-major with
  the frame bytes (bit order MSB-first), tail zero-padded. The
  protocol frame's own CRC-32 is the payload check; the grid adds no
  in-symbol EC — whole-frame loss is the protocol RS layer's job.

Overhead = 4 finders (196) + timing (4N − 56) + header (80)
= **4N + 220 cells**. Usable capacity = ⌊(N² − 4N − 220) / 8⌋ bytes:

| Profile | Grid | Capacity | Headroom over frame | px/cell @640px | Display size @6 px/cell |
|---|---|---|---|---|---|
| Reliable (517 B) | 72×72 | 584 B | +67 B | 8.9 | 432 px |
| Balanced (817 B) | 88×88 | 896 B | +79 B | 7.3 | 528 px |
| Fast (1217 B) | 104×104 | 1272 B | +55 B | 6.2 | 624 px |

#### 3.5.2 Why it can beat the standards here

- **Almost no format tax.** ≈80–90% of cells carry frame bits
  (vs QR's ≈48% on the same whole-tile basis, §2): no version/format
  information blocks, no duplicated finder separators, no in-symbol
  EC the protocol makes redundant.
  For the same frame it shows the fewest, largest cells of any
  candidate — and large cells are the whole game on this channel.
- **Cells sized to the camera, not to a print standard.** The grid
  dimensions above are chosen so the 640 px desktop yardstick yields
  ≥6.2 px/cell at the largest profile; nothing in a general-purpose
  symbology can promise that, because they are sized for arbitrary
  content.
- **A decoder that solves a much narrower problem.** One symbol,
  roughly centred, filling most of the frame, emissive high contrast,
  known size from a set of three. General decoders (ZXing) must handle
  arbitrary scenes, multiple symbols, and print defects; the grid
  decoder handles one known geometry, so a simple pipeline (§3.5.3)
  suffices and runs in ~1–3 ms per frame — leaving the full frame
  budget at 12 fps for capture, where ZXing's try-harder search on a
  133-module QR is the bottleneck.
- **Sync is designed for animation.** The sync byte gives O(1)
  frame-change detection; standard symbologies assume still images
  and pay a full detection pass per photographed frame.

#### 3.5.3 Decode pipeline (normative sketch for the Rust→WASM module)

Input: one captured frame as a luma (grayscale) buffer from the
receiver pipeline (`03-receiver-design.md`). Output: the frame bytes,
or "no frame" — the grid decoder never returns partial data.

1. **Downscale** the working image to ≤1280 px on the long edge.
2. **Finder search** on a further 2× downscaled copy: scan rows for
   the 1:1:3:1:1 run-length signature (the QR-finder technique);
   each row-scan candidate centre is cross-checked by the same
   run-length signature in the **column direction** through the
   centre, and only confirmed candidates are clustered. Select the
   quadruple whose geometry (roughly square, plausible pitch) fits,
   with the variant corner fixing rotation. Before any lock this
   runs per captured frame; after a lock, the previous homography is
   tried first and the full search runs only on lock loss.
3. **Geometry**: refine the four finder centres to sub-pixel accuracy
   from the finder edge transitions; compute the perspective
   homography from the finder centres — at grid coordinates (3,3),
   (N−4,3), (3,N−4), (N−4,N−4) per §3.5.1 — and project
   every cell centre into image coordinates. Candidate grid sizes
   {72, 88, 104} are tried in last-successful-first order; a size is
   confirmed by step 4.
4. **Timing check**: sample the four timing strips at their projected
   centres; the alternating pattern must match in ≥90% of cells per
   strip, else the lock/size hypothesis is rejected.
5. **Adaptive sampling**: for each cell, average luma over a patch of
   radius ≈0.25 × projected cell pitch around its centre. The
   black/white decision threshold is *local*: estimate black and
   white reference levels from the finder rings and timing cells in
   each quadrant, bilinearly interpolate both levels to the cell's
   position, and threshold at their midpoint. This tracks glare and
   brightness gradients across the symbol instead of fighting them
   with one global threshold. (A global Otsu threshold over the symbol
   region is the specified fallback if reference estimation fails.)
6. **Header read**: extract the header strip; verify magic and
   CRC-16; read payload length and the sync byte. If the sync byte
   and length equal the previously returned frame's, the caller may
   treat this capture as a re-photograph and skip step 7.
7. **Data read**: sample the data area row-major, pack bits MSB-first,
   truncate to the header's payload length, and return the bytes.
   The protocol layer's CRC-32 + session checks dispose of any frame
   that survived with a wrong bit — a mis-sampled cell costs one
   frame (an erasure), never corrupt data.

Encode side: build the N×N bit matrix in TypeScript and draw it to
the stage canvas at integer scale. No dependency.

Estimated WASM size: 60–150 KiB (hand-rolled Rust, no image crates —
the pipeline above is arithmetic on raw buffers only).

#### 3.5.4 Risks (owned, and why they are acceptable in v1)

- **All robustness is ours.** Glare hotspots, moiré between the screen
  pixel grid and the camera sensor, rolling-shutter tears during
  frame transitions, and LCD response smear can each kill a frame.
  Mitigations are structural, not hopeful: killed frames are
  *erasures*, and the protocol's Reed–Solomon layer exists precisely
  to absorb them; the sender loops, so a lost frame returns next
  cycle; patch sampling at 0.25 pitch and ≥6.2 px/cell sizing (at the
  640 px yardstick) are chosen against moiré and blur.
- **Partial occlusion = whole-frame loss** (no in-symbol EC). Accepted
  deliberately: occlusion of a screen by a hand is transient, and the
  loop + RS recover it; in-symbol EC would tax every frame to insure
  against a rare one.
- **No ecosystem.** Only this app reads Grid — there is no stock-camera
  fallback. Accepted because both ends are this app by design; QR
  remains the default for anything else.
- **Unproven until devices say so.** Grid therefore ships as
  *experimental* (§4), behind a labelled setting, with QR/Aztec as the
  always-available path. If field results are bad, removing it costs
  nothing elsewhere: frames are carrier-agnostic.

**Verdict: ship as the experimental high-speed carrier**, sized per
profile as in §3.5.1, targeted at Fast (available for all profiles).

### 3.6 Custom colour grid ("Grid Color", carrier id `grid-color`)

**Construction.** Grid Color is the §3.5 grid, multiplexed by colour
channel. One displayed tile composites **three** grid symbols of the
same size N into a single RGB image: each output pixel's channel
values are the three symbols' cell **brightnesses** at that pixel —
`(R brightness, G brightness, B brightness)`, where a symbol's
brightness is **255 for a white cell and 0 for a black cell** — over
the three symbols' aligned cell grids. Brightness, not the codec's
raw cell value: the grid codec's cells are the inverse (1 = black),
and each extracted plane must read as an ordinary photograph of the
symbol (black cell = 0), which is what the receiver decodes. The three symbols carry
**three consecutive frames of the sender's non-META frame sequence,
in R, G, B order**. Grouping runs over the non-META sequence in
schedule order, in triples per tile (02 §4.1). META showings are
**separate single-symbol tiles** that interrupt *between* tiles:
when the next schedule entry is META, the META tile is shown first
and grouping resumes after it; a pending group is never consumed
or flushed by a META showing. A pass is one cycle; only at cycle
end can a tile be short (1–2 frames remaining in the pass), and
the missing channels then repeat the pass's last **non-META**
frame (duplicates are harmless — the receiver dedups, 01 §8.2).
The META tile itself is a plain monochrome grid symbol, decoded
like any mono Grid showing.

This is **channel multiplexing, not per-module colour encoding** —
the distinction from JAB (§3.4) is the whole design. JAB classifies
each module into one of 8 colours (3 bits/module): a
colour-classification problem, fragile exactly where this channel is
fragile. Grid Color asks no colour-classification question: each
plane is an independent monochrome grid symbol, read by thresholding
one channel. A white-balance shift that moves a plane's levels is
absorbed by the grid decoder's local adaptive threshold (§3.5.3
step 5) applied per plane; colour errors that remain cost erasures
in the affected plane only. (In the language of 01 §2.1, the carrier
contract applies per channel-symbol: each plane transports exactly
one frame, exactly or not at all.)

**Sizes.** N = 72 (517 B frames) and N = 88 (817 B) only. The 1217 B
frame's N = 104 grid is **not offered in colour**: in the evaluation
below it is fragile in colour at that size, and mono Fast keeps its
existing carriers (QR / Aztec / mono Grid). The encoder rejects
frames longer than the N = 88 grid capacity (896 B) with
`CarrierCapacityError`. Grid Color therefore pairs with the Reliable
and Balanced profiles; the UI enforces the mutual exclusion with
Fast (04 §4.3.1).

**Rendering requirements.** Integer module scale is **required**:
rendering the tile at a fractional scale produces moiré that
collapses decoding to zero at some sizes (measured, below), so the
sender renders at an integer number of device pixels per cell, as it
does for mono Grid. No quiet zone beyond §3.5's border treatment;
the stage background stays black (04 §3.2).

**Decode.** The receiver's Grid stage (03 §4.3 step 3) is decided
by the capture's chroma, not by the luminance result. If the
capture is **chromatic** (the inter-plane test of 03 §4.3), the
stage splits the capture into its R, G, and B planes and runs the
§3.5.3 decoder on each plane as a luminance image, **regardless of
whether the luminance attempt succeeded**, and returns every
validated frame; each plane result passes the protocol's CRC-32
validation and dedup independently, so dedup absorbs any frame a
plane and the luminance attempt both deliver. If the capture is
**not** chromatic, the stage attempts the luminance only, and that
result decides: a monochrome symbol yields near-identical planes,
so the chroma test is what prevents three wasted plane attempts
on every mono frame.

**Evaluation (synthetic camera simulation).** Three grid symbols
with random payloads (517 / 817 / 1217 B at N = 72 / 88 / 104) were
composited and pushed through a simulated channel — perspective warp
with per-trial pose jitter, per-channel white-balance gains
0.8–1.25, a crosstalk matrix (λ = 0.05 / 0.10 / 0.15 by condition),
gamma mismatch, 4:2:0 chroma subsampling, Gaussian blur, sensor
noise — then split and decoded with the shipped Rust decoder, 20
trials per cell, with mono Grid through the identical pipeline as
the baseline. Goodput multiplier = 3 · p_colour / p_mono at equal
tile size and frame rate:

| Condition | N = 72 | N = 88 | N = 104 (not offered) |
|---|---|---|---|
| Mild / nominal colour | ≈ ×3 (per-channel success indistinguishable from mono) | ≈ ×3 | ×2.1–3.5 (noisy; both modes degrade) |
| Harsh colour (λ = 0.15 crosstalk, wide AWB swing, 4:2:0, σ = 20 noise) | ×2.4 | ×1.5 | ×0.5 — colour loses to mono |

Wrong-with-valid-CRC outcomes: **zero in every run** — colour
failures are erasures (no lock, or mis-sampled cells caught by the
frame CRC-32), never corrupt data, so a bad colour channel degrades
Grid Color toward mono speed, never toward wrong files. Two caveats
are part of the result, not footnotes: the numbers come from a
*simulated* channel (no real display or camera), so the ×3 figure is
a simulation result pending real-device validation; and the
harsh-condition collapse is real within the simulation — which is
why Grid Color is an opt-in mode for good light with mono Grid one
setting away, not a default.

**Future work (not in this round).** A calibration step — estimating
a 3×3 colour-unmixing matrix from known patches and applying it
before plane splitting — partially rescued the harsh condition at
N = 72/88 in the same simulation (per-channel success 72 % → 85 %
and 47 % → 65 %); it did not rescue N = 104 and slightly hurt the
nominal condition there. It is the first candidate if field results
show colour conditions are the limiting factor.

**Verdict: ship as an opt-in fast mode** for the Reliable and
Balanced frame sizes, labelled by its condition ("up to 3× in good
light", 04 §4.3.1), with mono Grid unchanged beside it.

### 3.7 Dismissed candidates

- **PDF417** — rejected on a hard gate and on geometry. A single
  PDF417 symbol holds at most **1108 bytes** (byte compaction, at
  error-correction level 0; less at any usable level, per the AIM
  specification figures) — the 1217 B Fast frame does not fit, at any
  setting. Its stacked-linear geometry (rows of 17-module codewords,
  wide short symbols) also wants the whole symbol width in frame at
  once and behaves poorly under perspective and vertical blur.
  zxing-wasm reads and writes it; that does not rescue it.
- **HCCB (Microsoft High Capacity Color Barcode)** — rejected:
  proprietary symbology, commercialised as Microsoft Tag, whose
  service was discontinued (2015); there is no open specification and
  no maintained encoder or decoder to build on. It also inherits every
  colour-fidelity problem documented for JAB in §3.4.

---

## 4. Decision

### 4.1 The v1 carrier set

The build ships **four carriers**, all transporting identical frame
bytes, selected per session on the sender side only:

| Setting label (`04-ui-design.md` §4.3.1) | Carrier | Role |
|---|---|---|
| `QR — most compatible` | QR Code, EC Q/M/L per profile | **Default.** All profiles. |
| `Aztec — no margins, central finder` | Aztec Code | Alternative standard option. All profiles. |
| `Grid — fastest, experimental` | Custom grid (§3.5) | High-speed option, targeted at Fast. All profiles. |
| `Grid Color — up to 3× in good light` | Custom colour grid (§3.6) | Opt-in fast mode. Reliable/Balanced frame sizes only; not offered for Fast. |

Reasoning, against the criteria of §1.4:

1. **Robustness first.** The default is the carrier with the most
   proven detector and the only one with an out-of-app fallback (QR).
   The first alternative when QR's finder geometry does not suit
   the setup is another *standard* with a production-proven detector
   and a central finder that tolerates a frame-filling symbol
   (Aztec) — not an experiment.
2. **Throughput second.** Aztec buys larger modules at Reliable,
   parity with QR at Balanced, and full-strength in-symbol EC at
   every profile (where QR drops to EC-L at Fast) for the price of
   a library already in the bundle; at Fast its measured symbol is
   larger than QR's (§3.2), so there it is an alternative, not an
   upgrade.
   Grid buys the largest cells of all (6.2 px/cell at Fast, where QR
   manages 5.1 and Aztec ≈4.4) and a decode cost low enough to never
   be the frame-rate bottleneck — which is why it is in the set
   despite being new code. Grid Color (§3.6) extends the same bet
   conditionally: three frames per showing where the colour channel
   holds up, at the price of a harsh-colour failure mode the
   monochrome carriers do not have — so it is opt-in, never the
   default.
3. **Risk third, and contained.** Grid is additive and labelled
   experimental; nothing else depends on it. JAB — the only candidate
   denser than Grid — is excluded because its risk is *not*
   containable: it sits on the colour channel, the least reliable
   quantity on this link, and would arrive via an unmaintained port.

### 4.2 Profile parameters per carrier (normative for the sender)

Stage 640 px (01 §9.3's yardstick); px figures include each carrier's
quiet-zone requirement.

| Profile | Frame | QR (EC per profile) | Aztec (eccPercent 23) | Grid | Grid Color |
|---|---|---|---|---|---|
| Reliable | 517 B | V22-Q · 105 mod · 5.7 px/mod | 95 mod · 6.7 px/mod (measured, §3.2) | 72×72 · cap 584 B · 8.9 px/cell | 72×72 · 3 frames/showing · 8.9 px/cell |
| Balanced | 817 B | V23-M · 109 mod · 5.5 px/mod | 117 mod · 5.5 px/mod (measured, §3.2) | 88×88 · cap 896 B · 7.3 px/cell | 88×88 · 3 frames/showing · 7.3 px/cell |
| Fast | 1217 B | V25-L · 117 mod · 5.1 px/mod | 143–147 mod · ≈4.4 px/mod (measured, §3.2) | 104×104 · cap 1272 B · 6.2 px/cell | — not offered (§3.6) |

Notes:

- QR EC levels are the profiles' own (Q / M / L, 01 §9.1); EC-H is
  not used in v1 (§3.1). META frames are encoded at EC-Q on QR
  regardless of profile, and on other carriers at a robustness at
  least as strong as the profile's DATA setting (01 §4.1) — for
  Aztec in v1 that is the same flat `eccPercent` 23 (§3.2); Grid has
  no per-frame robustness knob, so the rule is vacuous there.
- Grid on a phone-sized stage (≈360 px) yields ≈3.5 px/cell at Fast;
  the sender UI guidance for Grid + Fast is therefore "desktop or
  fullscreen stage", consistent with `04-ui-design.md` §4.3.
- META frames use the session's selected carrier like any other frame;
  no carrier field is added to the protocol — the receiver identifies
  the carrier from the image (zxing returns the format; Grid has its
  own magic), never from metadata.

### 4.3 Receiver attempt order

The normative per-frame decoder pipeline is stated in
`03-receiver-design.md` §4.3 and is not restated here. In brief, per
sampled camera frame, with early exit on the first valid frame —
except at the Grid stage on a chromatic capture, which runs all
three plane attempts and returns every frame that validates
(§3.6) — (protocol CRC-32 + session checks are the arbiter): the
carrier that produced the most recent valid frame first
(stickiness — in practice a session uses one carrier throughout);
then the BarcodeDetector
fast path, where available, with CRC fall-through; then the Grid
decoder (cheapest per frame; a miss costs ~1–3 ms); then zxing-wasm
restricted to formats `[QRCode, Aztec]` (restricting the format list
both speeds the search and prevents false positives from other
symbologies in the scene).

### 4.4 What is *not* in v1

- Data Matrix and JAB Code senders (receiving Data Matrix would come
  free with zxing, but the receiver does not advertise carriers the
  sender cannot produce).
- Per-module colour symbologies (JAB, §3.4). Grid Color (§3.6) is
  channel multiplexing of monochrome symbols, not a colour
  symbology, and *is* shipped as an opt-in mode.
- Multiple symbols per screen / structured append at the carrier
  layer — the protocol's frame schedule already multiplexes. (Grid
  Color's three channel symbols share one tile and one geometry,
  §3.6; that is one displayed symbol position, not a multi-symbol
  layout.)

---

## 5. Implementation notes for this round

### 5.1 Module boundaries

- `carrier/qrCarrier.ts` — encode via npm `qrcode` (byte-mode segment
  from `Uint8Array`, EC level per profile — Q/M/L, §3.1 — canvas
  output at integer scale).
- `carrier/aztecCarrier.ts` — encode via `zxing-wasm/writer`
  `writeBarcode` (`Uint8Array` input, format `Aztec`, `eccPercent`
  23 passed explicitly, §3.2), rendering the returned symbol matrix
  to the stage canvas.
- `carrier/gridCarrier.ts` — encode in TypeScript per §3.5.1 (bit
  matrix → canvas).
- `carrier/gridColorCarrier.ts` — encode per §3.6: three grid bit
  matrices from the mono grid encoder, composited into one RGB
  canvas image (R/G/B = next three frames of the sequence).
- `decoder/zxingDecoder.ts` — `zxing-wasm/reader` `readBarcodes`
  restricted to `[QRCode, Aztec]`, returning frame bytes + format.
- `decoder/gridDecoder.ts` + `decoder/grid/` — TS wrapper and the
  Rust crate implementing §3.5.3, built with wasm-pack (wasm-bindgen),
  exposing `decode(luma, width, height, hints) -> Uint8Array | null`.
  No external image crates. The same module serves Grid Color
  unchanged: the receiver pipeline splits a chromatic capture into
  planes and calls it once per plane (03 §4.3 step 3); no colour
  code enters the Rust module.
- All WASM assets (zxing reader ≈1.04 MiB, zxing writer ≈636 KiB,
  grid ≈60–150 KiB) are **bundled into `dist` and self-hosted** —
  configure zxing-wasm's WASM locator to the bundled asset URL; no
  CDN at runtime (GitHub Pages constraint, `04-ui-design.md` §1.5).
  Lazy-load: the writer build only on the Send panel, the grid
  decoder only when the receiver is started.

### 5.2 Sender rendering

All four carriers render through the same stage contract
(`04-ui-design.md` §3.2): white tile, integer module scale, the
carrier-reported quiet zone drawn by the renderer (QR: 4 modules;
Aztec: 0, tile adds a 1-module visual border; Grid: 0, tile adds a
1-cell border; Grid Color: as Grid, with the three planes composited
into the one tile).

### 5.3 Acceptance gates (must pass before a carrier is enabled in the UI)

1. **Round-trip at maximum size**: for each carrier, encode the
   largest frame of each profile (517 / 817 / 1217 B of random bytes),
   render, decode from the rendered image, and assert byte equality —
   in the automated test suite, not by eye. The Aztec runs use
   `eccPercent` **23** exactly (§3.2). (This is the gate that
   turns zxing-wasm's Aztec-write ✅ from "API exists" into "our sizes
   work".)
2. **Photographed round-trip**: the same frames photographed from a
   real phone at arm's length in office lighting, decoded by the
   receiver pipeline — manual checklist item in
   `05-implementation-plan.md`.
3. **Grid lock test**: synthetic perspective warps (±20° yaw/pitch,
   ±15% scale, brightness gradient) of rendered Grid symbols decode
   correctly in the Rust module's tests.
4. **Grid Color channel round-trip**: composite three random-payload
   frames at N = 72 and N = 88, split the planes, decode each plane
   with the Rust module, and assert byte equality per plane — in the
   automated suite; plus §3.6's synthetic-degradation evaluation
   rerun against the shipped encoder/decoder pair.

### 5.4 Revisit triggers

- If photographed round-trips show Aztec locking materially faster
  than QR at Balanced/Fast on real devices, consider making Aztec the
  default in a later round (the UI already frames it as an equal
  citizen; only the default flag changes).
- If Grid's field miss rate at Fast is not better than Aztec's,
  Grid stays experimental or is dropped — the decision costs one
  setting entry.
- If Grid Color's field results show colour conditions are usually
  the limiting factor, the unmixing calibration recorded in §3.6 is
  the next step; if they are usually nominal, Grid Color can be
  offered more prominently — it stays opt-in until real-device data
  exists either way.
- JAB is revisited only if a maintained WASM build appears *and*
  monochrome carriers measurably plateau.

---

## 6. Sources

Library and format facts verified 2026-12-01:

- zxing-wasm supported formats (Aztec / QRCode / DataMatrix / PDF417
  read ✅ write ✅), `writeBarcode` accepting `Uint8Array`, WASM sizes
  (full ≈1.46 MiB, reader ≈1.04 MiB, writer ≈636 KiB), MIT wrapper
  license — package README, `github.com/sec-ant/zxing-wasm`.
- npm `qrcode` v1.5.4, MIT; binary data via `Uint8Array` /
  `Uint8ClampedArray` byte-mode segments — package README
  (`github.com/soldair/node-qrcode`) and npm registry.
- QR byte-mode capacities by version and EC level — Thonky QR Code
  Tutorial, "Character Capacities by Version, Mode, and Error
  Correction" (ISO/IEC 18004 tables).
- Aztec layer/size/byte-capacity table (ISO/IEC 24778 Table 1) —
  Accusoft BarcodeXpress Aztec reference; quiet zone 0 modules and
  ≈23% default EC share — TEC-IT Aztec reference.
- Data Matrix ECC 200 size/byte-capacity table (ISO/IEC 16022) —
  JpGraph manual, ch. 26, Table 26.2; cross-checked against Keyence's
  Data Matrix reference (132×132 = 1302 B, 144×144 = 1556 B).
- JAB Code: ISO/IEC 23634:2022; 8 colours = 3 bits/module, ≈3× density
  claim; LDPC error correction; reference implementation in C under
  LGPL v2.1 at `github.com/jabcode/jabcode` — Berchtold et al.,
  "JAB Code — A Versatile Polychrome 2D Barcode", EI 2020, and
  Fraunhofer SIT project pages.
- PDF417 maximum capacity 1108 bytes (byte compaction, EC level 0) —
  AIM specification figures as reproduced in Lexmark's Barcode
  Engine technical reference, Appendix F.
- HCCB / Microsoft Tag discontinuation — Barcoder standards
  documentation, "JAB Code — Color 2D Matrix standard" (comparison
  section).
