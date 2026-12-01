# 01 — Transfer Format Specification

Status: normative design for implementation. Companion documents:
`00-overview.md` (rationale and expected results), `02-sender-design.md`,
`03-receiver-design.md`, `04-ui-design.md`, `05-implementation-plan.md`,
`06-carrier-evaluation.md` (carrier selection).

This document specifies the wire format of camera-file-bin: the byte strings
that carry a file from a sending screen to a receiving camera. It replaces the
current format — a JSON text object per QR code
(`{index, data:<700 base64 chars>, metadata:{...}}`, see
`src/components/Sender.tsx` and `src/utils/fileUtils.ts`) — in its entirety.
There is no interoperability with the JSON format (§11).

The key words **MUST**, **MUST NOT**, **SHOULD**, **SHOULD NOT**, and **MAY**
in this document are to be interpreted as described in RFC 2119.

---

## 1. Layering: protocol vs. carrier

The format is **carrier-agnostic**. It is defined in two layers:

- **Protocol layer (this document).** A transfer is a sequence of *frames*.
  A frame is a single opaque byte string with the layout of §3. The protocol
  defines frame types, segmentation of the file into blocks and chunks,
  Reed–Solomon erasure coding across the frames of a block, the sender's
  display cycle, and the receiver's reconstruction and integrity rules.
  Nothing in §§3–8, 10, or 11 depends on how a frame is rendered or read.
- **Carrier layer (§2).** A *carrier* renders one frame as one displayed
  symbol (or image) and, on the receiving side, decodes one observed symbol
  back into one byte string. QR codes in byte mode are the reference carrier
  and the worked example of §9.3, but the carrier may equally be Aztec Code
  or a custom grid carrier rendered and decoded by dedicated code (including
  C/C++/Rust compiled to WebAssembly). Carrier selection, capacity, and
  robustness evaluation are specified in `06-carrier-evaluation.md`.

Terms used below: a frame is *displayed* by the sender and *captured* by the
receiver. A captured byte string that fails any validation rule of §3.4 is
an *erasure*: it is treated exactly as if the frame had never been shown.

---

## 2. Carrier layer

### 2.1 Interface contract

The carrier MUST provide two operations:

- `encode(frame: bytes) -> symbol`: render exactly one frame as one symbol.
- `decode(image) -> bytes | failure`: extract at most one frame per symbol
  observation.

The contract between the layers is:

1. **One frame per symbol.** The carrier transports exactly one opaque byte
   string per displayed frame. It MUST NOT split, merge, reorder, or
   annotate frames; ordering, duplication, and loss are all handled by the
   protocol layer.
2. **Exact-or-fail delivery.** The carrier's decoder MUST either deliver
   the byte string that was encoded, byte for byte, or report failure. A
   carrier with its own error correction (e.g. QR's Reed–Solomon codewords)
   SHOULD be configured so that correction is applied inside the carrier;
   any residual mis-decode is caught by the frame CRC-32 (§3.3), which is
   the final integrity gate of the protocol. A captured byte string whose
   CRC-32 fails MUST be treated as an erasure (§3.4).
3. **Capacity.** The carrier MUST be able to carry the largest frame of the
   active speed profile (§9) in a single symbol. Required capacities are
   the DATA/PARITY frame lengths of Table 4: **517 bytes** (Reliable),
   **817 bytes** (Balanced), **1217 bytes** (Fast), at the carrier
   robustness setting named by the profile. The carrier MUST also carry a
   META frame (maximum length 571 bytes, §4.1) at the META robustness
   setting (§4.1).
4. **No services assumed.** The protocol assumes nothing else from the
   carrier: no ordering, no acknowledgement, no session multiplexing, no
   retransmission. The channel is one-way and lossy by design.
5. **Multiplexing exception.** A carrier MAY composite several
   channel-symbols into one displayed tile (the Grid Color carrier of
   `06-carrier-evaluation.md` §3.6 is the v1 instance). In that case
   the one-frame-per-symbol contract of item 1 applies **per
   channel-symbol**: each channel-symbol transports exactly one frame,
   exactly or not at all, and one decoder observation of the tile may
   yield one frame per channel. Every other contract item applies to
   each channel-symbol independently.

### 2.2 What is carrier-specific

The following are properties of a carrier, not of this protocol, and are
specified per carrier in `06-carrier-evaluation.md`: the symbol geometry
(module count, rendered size, quiet zone), the carrier-internal error
correction level, and the decoder library or custom decoder to use. Where
this document gives numbers for QR codes (§9.3), they are the worked
example for the QR carrier only.

---

## 3. Frame envelope

Every frame, of every type, has the same envelope: a 7-byte common prefix,
a type-specific body, and a 4-byte CRC-32 trailer.

### 3.1 Common prefix

| Offset | Size | Field | Value |
|-------:|-----:|-------|-------|
| 0 | 2 | Magic | `0x43 0x46` (ASCII `"CF"`) |
| 2 | 1 | Version \| Type | High nibble: format version, MUST be `0x1`. Low nibble: frame type (§3.2). The byte is `0x11` (META), `0x12` (DATA), `0x13` (PARITY), `0x14` (STATUS, §4.4). |
| 3 | 4 | Session ID | Random 32-bit value identifying one transfer (§3.5). Byte order as generated; compared for equality only. |

### 3.2 Frame types

| Type | Name | Defined in |
|-----:|------|-----------|
| 1 | META | §4.1 |
| 2 | DATA | §4.2 |
| 3 | PARITY | §4.3 |
| 4 | STATUS | §4.4 (optional extension) |
| 0, 5–15 | Reserved | MUST be ignored by receivers |

### 3.3 CRC-32 trailer

The last 4 bytes of every frame are a CRC-32 checksum:

- Algorithm: CRC-32 as in IEEE 802.3 (the zlib/PKZIP CRC): reflected input
  and output, polynomial `0xEDB88320`, initial value `0xFFFFFFFF`, final
  XOR `0xFFFFFFFF`. Check value: `CRC32("123456789") = 0xCBF43926`.
- Coverage: all frame bytes preceding the CRC (common prefix and body).
- Encoding: the 32-bit CRC value stored **little-endian**.

### 3.4 Receiver validation of the envelope

A captured byte string is a *valid frame* only if all of the following
hold; otherwise it MUST be discarded as an erasure:

1. Its length is at least 11 bytes (7 prefix + 0 body + 4 CRC).
2. Bytes 0–1 are the magic `0x43 0x46`.
3. The version nibble of byte 2 is `0x1`. (Other versions: §11.)
4. The type nibble is a defined or reserved value; reserved types are
   ignored, not treated as errors.
5. The CRC-32 of all but the last 4 bytes equals the little-endian value
   of the last 4 bytes.

Body-level validation (field ranges, expected payload lengths) is defined
per frame type in §4 and §8.2; a frame failing body validation is likewise
an erasure.

### 3.5 Session ID

The sender MUST generate a fresh session ID for each transfer (one file,
one start of transmission) using a cryptographically secure random source
(`crypto.getRandomValues`). The session ID is the only demultiplexing key
of the protocol: all frames of a transfer share it, and a receiver MUST
NOT combine frames of different session IDs (§8.3). 32 bits are sufficient
because a session is short-lived, human-supervised, and protected by the
whole-file SHA-256 check of §8.4: an accidental collision surfaces as a
hash mismatch, never as a silently wrong file.

### 3.6 Byte order

All multi-byte integer fields in all frame bodies are **little-endian**.
The exceptions are the magic (a byte string) and the session ID (opaque).

---

## 4. Frame bodies

### 4.1 META (type 1)

META carries everything the receiver needs to interpret the DATA and
PARITY frames of the session. There is exactly one META content per
session; the sender displays it repeatedly (§7).

Body layout (offsets are from the start of the body, i.e. frame byte 7):

| Offset | Size | Field | Notes |
|-------:|-----:|-------|-------|
| 0 | 8 | File size | uint64 LE. Total size of the file in bytes. |
| 8 | 2 | Chunk payload size | uint16 LE. Payload bytes per DATA frame (`P`). MUST be ≥ 1. |
| 10 | 1 | K | uint8. DATA frames per block. 1 ≤ K ≤ 32. |
| 11 | 1 | M | uint8. PARITY frames per block in cycle 1. 0 ≤ M ≤ 32. From cycle 2 the sender emits additional (extended) parity frames whose indices continue past M (§4.3, §7); M does not bound them. |
| 12 | 4 | Block count | uint32 LE. Number of blocks (`B`). MUST equal the value derived in §5. |
| 16 | 32 | File SHA-256 | SHA-256 of the entire file, raw 32 bytes. |
| 48 | 1 | File name length | uint8 (`N`). |
| 49 | N | File name | UTF-8. The sender MUST strip any path components. |
| 49+N | 1 | MIME length | uint8 (`T`). |
| 50+N | T | MIME type | UTF-8. MAY be empty (length 0). |

Total META frame length = 7 + (50 + N + T) + 4 = **61 + N + T** bytes.
With N, T ≤ 255 the maximum is 571 bytes. Senders SHOULD keep
N + T ≤ 180 so that a META frame is at most 241 bytes (this keeps META on
a small, easily recognised symbol; see the QR figures in §9.3).

If the file name's UTF-8 encoding exceeds 255 bytes, the sender MUST
truncate it to at most 255 bytes, cutting only at a UTF-8 character
boundary (N is then the length of the truncated string); the same rule
applies to the MIME type. Receivers treat the name and MIME type as
display strings only: they are shown to the user and used as the
download's name and type, and for nothing else.

A receiver MUST ignore a META frame if any of the following holds:
K = 0, K > 32, M > 32, chunk payload size = 0, or the block count differs
from `ceil(ceil(fileSize / P) / K)` as derived in §5 (with the empty-file
case of §5.4). A second META for the same session with different content
MUST be ignored (the first valid META wins); a sender MUST NOT emit two
different META contents under one session ID.

For the QR carrier, META MUST be encoded at error-correction level **Q**
regardless of the active profile (§9.3). For other carriers, META MUST be
encoded at a robustness setting at least as strong as the profile's DATA
setting, as defined for that carrier in `06-carrier-evaluation.md`.

### 4.2 DATA (type 2)

| Offset | Size | Field | Notes |
|-------:|-----:|-------|-------|
| 0 | 4 | Block index | uint32 LE, 0-based. MUST be < B. |
| 4 | 2 | Frame index | uint16 LE. Index of this chunk within the block, 0 ≤ i < K. |
| 6 | — | Payload | One file chunk (§5). |

Total DATA frame length = 7 + 6 + payload + 4 = **17 + payload** bytes.

The payload is the raw chunk bytes — no base64, no text encoding. Payload
length is determined by the frame length (payload = frameLength − 17) and
MUST match the expected length of §5.3 once META is known.

### 4.3 PARITY (type 3)

| Offset | Size | Field | Notes |
|-------:|-----:|-------|-------|
| 0 | 4 | Block index | uint32 LE, 0-based. MUST be < B. |
| 4 | 2 | Parity index | uint16 LE. Cycle 1 uses 0 ≤ j < M; from cycle 2 the sender emits extended parity with j continuing upward from M (§7). Any j with K + j ≤ 255 is valid. |
| 6 | — | Payload | Reed–Solomon parity over the block's chunks (§6). |

Total PARITY frame length = **17 + P** bytes: the parity payload is
always exactly `P` (the chunk payload size from META) bytes long, in
every block including the last (§5.3, §6.2).

Parity indices are per block: each block's index sequence starts at 0
in cycle 1 and continues across cycles (§7). A block has at most
256 − K parity frames in total (indices 0 … 255 − K), because the
coefficient rule of §6.2 requires K + j ≤ 255. META's M (§4.1)
describes cycle 1 only; it is not a bound on the parity indices a
receiver accepts (§8.2).

### 4.4 STATUS (type 4) — optional back-channel

STATUS is an **optional** extension; it is NOT required for conformance.
It lets a receiver that can also display symbols (e.g. a phone that
alternates roles) tell the sender which blocks are already reconstructed,
using the same envelope, magic, and CRC, with the session ID of the
transfer it reports on.

Body layout:

| Offset | Size | Field | Notes |
|-------:|-----:|-------|-------|
| 0 | 4 | Block count | uint32 LE. MUST equal B of the reported session. |
| 4 | ceil(B/8) | Block bitmap | Bit b (byte b/8, bit b mod 8, LSB-first) is 1 iff block b is fully reconstructed on the reporting receiver. |

A sender that implements the back-channel MAY, on capturing a valid
STATUS for its active session, restrict subsequent cycles to blocks whose
bit is 0 (META display per §7 is unaffected). A sender MUST NOT treat
STATUS as authoritative for anything else, and MUST resume showing all
blocks if the user requests a full cycle. Senders without a camera simply
never see STATUS; the base protocol does not depend on it.

---

## 5. Segmentation: chunks, blocks, and the last block

### 5.1 Chunks

The file is split into consecutive chunks of `P` bytes (the chunk payload
size from META). The chunk count is

```
C = ceil(fileSize / P)        (C = 0 iff fileSize = 0)
```

Chunk `c` (0-based, global) covers file bytes `[c·P, min((c+1)·P, fileSize))`.
Every chunk except the last has length exactly `P`. The last chunk has
length `fileSize − (C−1)·P`, which is in `1..P`.

### 5.2 Blocks

Chunks are grouped into consecutive blocks of K chunks. The block count is

```
B = ceil(C / K)               (B = 0 iff C = 0)
```

Block `b` contains global chunks `[b·K, min((b+1)·K, C))`. Blocks
`0..B−2` contain exactly K chunks. The last block contains
`K' = C − (B−1)·K` chunks, with `1 ≤ K' ≤ K`.

Each block is erasure-coded independently (§6). In the first
transmission cycle the sender shows K DATA frames and M PARITY frames
per block; from the second cycle on it shows fresh PARITY frames only
(§7). The sender transmits DATA frames only for chunks that exist; the
missing chunk positions of the last block are *virtual chunks* (§5.3).

### 5.3 Payload lengths, zero padding, and virtual chunks

Erasure coding operates on fixed-length strings. Within every block, the
coding length is exactly `P`:

- A DATA frame's payload is the chunk's true bytes. This is `P` bytes for
  every chunk except the file's last chunk, whose payload is its true
  (possibly shorter) length.
- For coding purposes, a chunk shorter than `P` is **zero-padded on the
  right** to `P` bytes. Only the file's last chunk can be short, so this
  affects at most one chunk, in the last block.
- In the last block, chunk positions `K'..K−1` are **virtual chunks**:
  chunks of `P` zero bytes that are never transmitted as DATA frames. The
  receiver MUST treat a virtual chunk as a DATA frame already received
  with known (all-zero) content. Consequently the receiver needs any
  **K′ distinct real frames** (DATA and/or PARITY) of the last block to
  reconstruct it: K′ real frames plus the K−K′ virtual frames make the K
  frames §6 requires. For all other blocks it needs any K distinct real
  frames.
- PARITY payloads are computed over the padded chunks and are always
  exactly `P` bytes, in every block (§4.3).
- After reconstruction, the receiver concatenates the K data chunks of
  each block in index order (using true chunk lengths — equivalently, the
  padded concatenation trimmed at the file end) and MUST trim the total
  to `fileSize` bytes before the integrity check of §8.4. The zero
  padding and virtual chunks therefore never appear in the output file.

All of these quantities (C, B, K′, the last chunk's length) are derivable
from the META fields `fileSize`, `P`, and `K`; nothing about the last
block needs a separate field.

### 5.4 Empty files

A file of size 0 has C = 0 and B = 0. The sender transmits META frames
only (§7), and a receiver that has a valid META with fileSize = 0 and a
SHA-256 matching the empty input (§8.4) completes immediately.

---

## 6. Erasure coding: Reed–Solomon over GF(2^8)

### 6.1 Field

All coding arithmetic is in GF(2^8) with:

- Irreducible polynomial `x^8 + x^4 + x^3 + x^2 + 1`, i.e. `0x11D`.
- Generator element α = 2. Implementations SHOULD use log/exp tables:
  `exp[0] = 1`, `exp[i+1] = exp[i] · 2` (multiply by x, reducing by
  `0x11D` — i.e. XOR with `0x1D` on carry out of bit 7), with `exp`
  extended periodically to at least 512 entries and `log[exp[i]] = i`
  for `0 ≤ i ≤ 254`. Multiplication of non-zero elements is
  `a·b = exp[log[a] + log[b]]`; `a⁻¹ = exp[255 − log[a]]` for a ≠ 0.

Addition in GF(2^8) is bitwise XOR.

### 6.2 Encoding (normative)

Fix a block with parameters K, M and coding length P. Let
`d_0, …, d_{K−1}` be the block's data chunks after §5.3 (true chunks
zero-padded to P; virtual chunks all-zero). In cycle 1 the block has
K + M frames; later cycles add further PARITY frames (§7):

- DATA frame `i` (0 ≤ i < K) carries `d_i` — except that the file's last
  chunk is transmitted unpadded (§5.3); the padding is a coding-side
  convention only.
- PARITY frame `j` (0 ≤ j < M in cycle 1; any j ≤ 255 − K for extended
  parity) carries `p_j`, defined byte-wise: for
  every byte position `t` in `0..P−1`,

```
p_j[t] = Σ_{i=0}^{K−1} coef[j][i] · d_i[t]
coef[j][i] = (x_j ⊕ y_i)⁻¹        (inverse in GF(2^8))
y_i = the field element whose integer representation is i
x_j = the field element whose integer representation is K + j
```

That is, the parity coefficients form a **Cauchy matrix**. The two
index sets are `y_i ∈ {0, …, K−1}` and `x_j = K + j` (integers
interpreted as GF(2^8) elements). The rule is defined for every `j`
with `K + j ≤ 255`, i.e. `j ≤ 255 − K`; cycle 1 uses `j < M` and later
cycles use the extended indices (§7). The sets are disjoint — every
`y_i < K ≤` every `x_j` — and the elements within each set are
pairwise distinct, so `x_j ⊕ y_i ≠ 0` for all `i, j` and every inverse
above exists (computed via the §6.1 tables:
`a⁻¹ = exp[255 − log[a]]`). Nothing in this argument depends on how
many parity rows are generated: the MDS property below needs only the
pairwise distinctness of the `x_j`, of the `y_i`, and `x_j ≠ y_i`,
which the index ranges guarantee for all `j ≤ 255 − K`. The bound
is exact: the field has 256 elements, K of them are used by the
`y_i`, and the remaining 256 − K are exactly the available `x_j`
values — `j ≤ 255 − K` exhausts the field, and no further distinct
Cauchy row exists. The coefficients depend only on `K`, which is
constant for a whole session
(it is carried in META), so an implementation computes the
coefficients for a given `j` once per session and reuses them for
every block.

The full generator matrix of a block is the (K+J)×K matrix **G**,
where J is the number of parity frames generated for the block (at
most 256 − K), whose first K rows are the identity rows
`e_0, …, e_{K−1}` (DATA frames are the systematic part) and whose
remaining rows are the Cauchy rows
`c_j = (coef[j][0], …, coef[j][K−1])` (PARITY frames). Encoding is
`c = G · d` applied independently at every byte position.

**MDS property (normative).** *Every* set of K rows of **G** is linearly
independent, so any K distinct frames of a block reconstruct it — this
is the standard Cauchy Reed–Solomon property. In brief: for a selection
mixing identity rows `e_i` (`i ∈ S`) with Cauchy rows (`j ∈ J`), the
determinant of the selected K×K submatrix reduces, by expanding along
the identity rows, to the determinant of the square Cauchy submatrix
on rows `J` and the complementary columns; every square submatrix of a
Cauchy matrix is nonsingular, because the Cauchy determinant is a
product of the nonzero pairwise differences of the `x_j` and of the
`y_i`, divided by products of the nonzero terms `x_j ⊕ y_i`. (A
Vandermonde parity construction in the systematic form used here does
*not* have this property — some mixed data/parity subsets are singular
— which is why the Cauchy form is specified.)

### 6.3 Decoding (normative)

A block is reconstructed from any K distinct valid frames of the block
(real frames plus, in the last block, the virtual chunks of §5.3):

1. Select K distinct received frames of the block. Implementations
   SHOULD prefer received DATA frames (each selected DATA frame makes
   one output chunk available without arithmetic) and fill the remaining
   slots with PARITY frames.
2. Build the K×K matrix **A** whose rows are the **G**-rows of the
   selected frames, in the order selected: identity row `e_i` for DATA
   frame i, Cauchy row `c_j` for PARITY frame j. Let **c** be the
   corresponding K payloads (each P bytes; a selected short DATA payload
   is zero-padded to P first).
3. Solve `A · d = c` over GF(2^8) by Gaussian elimination (any non-zero
   pivot is acceptable; there is no numerical-stability concern in a
   finite field), obtaining all K data chunks `d_0, …, d_{K−1}`.
   Implementations MAY instead invert **A** once and compute only the
   missing chunks: missing chunk `i` is
   `Σ_row (A⁻¹)[i][row] · c_row`, byte-wise.
4. Elimination always succeeds: by the MDS property of §6.2, **A** is
   nonsingular for *every* selection of K distinct frames, so there is
   no singular-subset case and no retry rule. A receiver holding more
   than K distinct frames of the block simply uses any K of them
   (DATA preferred, per step 1).

Recovered chunks that correspond to already-received DATA frames are
identical to them by construction; a receiver MAY assert this as a
self-check but MUST NOT treat a mismatch as recoverable input — a
mismatch indicates an implementation bug, since every frame passed
CRC-32.

### 6.4 Cost, and why K, M ≤ 32

Per block, with coding length P:

- Encoding: `M · K · P` field multiplications for a block's cycle-1
  parity (worst case 32 · 32 · 1200 ≈ 1.2 · 10^6; Balanced profile:
  8 · 32 · 800 ≈ 2 · 10^5). Each extended parity frame (§7) costs a
  further `K · P` multiply-adds (≤ 32 · 1200 ≈ 3.8 · 10^4), plus the
  Cauchy coefficients of §6.2: `K` field inverses per parity index
  `j`, computed **once per session** for each `j` used (the
  coefficients depend only on `K`), negligible next to even one
  block's encoding.
- Decoding: Gaussian elimination costs O(K^3) field operations —
  at most 32^3 ≈ 3.3 · 10^4, independent of P — plus applying the
  solution at O(K · P) per missing chunk, at most
  32 · 32 · 1200 ≈ 1.2 · 10^6 multiply-adds if every chunk is missing.

The K ≤ 32 cap keeps the cubic term trivial for JavaScript or WASM
and bounds the latency granularity of the transfer: a block completes
as soon as any K of its frames have been captured, so smaller blocks
finish earlier and more evenly. (Per-block receiver bookkeeping is
bounded separately, by the slot cap of §8.2.) Larger K would grow
decode cost cubically, delay every block's completion, and buy
nothing: loss recovery is already governed by the parity ratio, not
by block size. The M ≤ 32 bound applies to META — to cycle 1; the
extended parity of §7 needs no larger M because its indices are
implied by position in the cycle stream, not carried in META.

---

## 7. Sender transmission cycle

The channel is one-way. The sender therefore repeats a fixed cycle until
the user stops it; there is no sender-side notion of completion (the
optional STATUS extension of §4.4 aside).

### Cycle 1

Within the first cycle, frames MUST be displayed in this default
order:

1. One META frame (start of cycle).
2. For each block `b = 0, 1, …, B−1`, in order:
   - the block's DATA frames in frame-index order (for the last block,
     only the K′ real chunks), then
   - the block's PARITY frames in parity-index order (j = 0 … M−1).

Within a block, the sender MAY permute the block's frame order
independently in each cycle; the order above is the default order
from which the permutation is drawn. Block order is not permuted,
and the META interleaving below is unaffected. Receivers are
order-agnostic (§8.1) and need no change to accept permuted cycles.
(The permutation is insurance against position-correlated loss — a
fixed glare spot hiding the same schedule positions every cycle can
otherwise starve the same frames indefinitely; with a dead window
wider than M, fixed order never completes at all.)

### Cycles 2 and later: extended parity

From the second cycle on, the sender displays **no DATA frames**.
For each block `b = 0, 1, …, B−1`, in order, it displays
`K_b + M` fresh PARITY frames — the same number of showings the
block had in cycle 1 (`K_b` is K, or K′ for the last block) — with
the block's parity indices continuing from where cycle 1 stopped:
`j = M, M+1, …`, advancing modulo the block's index space (defined
below). Each such frame is new coding output over the same
chunks (§6.2), so any K distinct frames of a block — DATA, cycle-1
parity, and extended parity in any mix — reconstruct it, whenever
they were captured (§6.3). A receiver that is a few frames short of
several blocks therefore gains from every showing it captures in
later cycles, instead of re-photographing frames it already holds.

Parity indices are bounded by §6.2's coefficient rule: `j ≤ 255 − K`.
A block's **index space** is the `256 − K` indices `0 … 255 − K`.
The extended-parity advance is defined **modulo the index space**,
per block: a block's next index runs `M, M+1, …, 255 − K`, then
wraps to `0` and continues upward. The wrap happens wherever the
running index reaches the end of the space — including **inside** a
cycle's `K_b + M` batch, when the indices remaining in the space
run out mid-batch — so every batch still contains exactly
`K_b + M` frames and the cycle length `S` is unchanged by wrapping.
No index past `255 − K` is ever generated. Wrapping is routine, not
an exhaustion failure: the whole space is cycled in (index-space
size ÷ per-cycle consumption) cycles — a one-block Balanced
transfer (space 224 indices, consumption `K_b + M` = 40 per cycle)
wraps in about 6 cycles. A wrapped index regenerates the
byte-identical frame for that index (the coefficients depend only
on `j`, §6.2), so receivers treat post-wrap frames under
already-held indices as ordinary duplicates (§8.2), and frames
under not-yet-held indices as the fresh parity they are.

Within a block, extended parity is displayed by increasing j; the
sender MAY permute a cycle's extended-parity order within the block
as in cycle 1.

### META interleaving (all cycles)

Additionally, META MUST be interleaved as follows: whenever at least
**2 seconds of display time** have elapsed since a META frame was last
shown, the next frame displayed MUST be a META frame, after which the
cycle continues where it left off. (The cycle-start META is the
special case of this rule.) A receiver joining mid-cycle therefore
sees a META within at most 2 seconds plus one frame time.

Each frame is displayed for the frame interval of the active profile
(§9): `1000 / fps` milliseconds. For an empty file (B = 0) every cycle
is just the META frame, repeated.

Pseudocode:

```
session = random32()
meta = META(file, profile)            # fixes P, K, M for the session
nextJ[b] = M for all b                # next extended parity index,
                                      # per block, modulo 256 − K
cycle = 1
loop until user stops:
    show(meta); lastMeta = now()
    for b in 0 .. B-1:
        frames = (cycle == 1)
            ? data[b] ++ parity[b][0 .. M-1]
            : fresh parity at indices (nextJ[b] + t) mod (256 − K)
              for t = 0 .. K_b + M - 1,   # wraps inside the batch
              nextJ[b] = (nextJ[b] + K_b + M) mod (256 − K)
        for each frame f in frames:   # within-block order may be
            if now() - lastMeta >= 2000 ms:   # permuted per cycle
                show(meta); lastMeta = now()
            show(f)                   # for 1000/fps ms
    cycle += 1
```

---

## 8. Receiver processing rules

### 8.1 Self-describing frames

Frames are self-describing: the envelope and body headers fully identify
a frame's session, type, block, and index without any prior state. A
receiver MUST be able to collect DATA and PARITY frames **before** any
META of the session arrives (§8.2).

### 8.2 Collection and buffering

The receiver keeps, per session ID, a *session buffer*: the first valid
META (if any) and a set of captured frames keyed by
`(blockIndex, kind, index)` where kind ∈ {DATA, PARITY}.

- A captured frame that passes §3.4 validation is stored under the
  session ID in its prefix, whether or not META is known yet. (Payload
  lengths cannot be checked until META is known; frames are stored raw.)
- A frame whose key is already present is a duplicate and MUST be
  ignored; the first copy is kept, full stop. If a duplicate key
  arrives with *different* bytes that also pass CRC-32, the first copy
  still wins. (Two different valid-CRC payloads under one key indicate
  a session collision or a sender bug; §8.4 still protects the output.)
- When META arrives, buffered frames are validated against it: frames
  with blockIndex ≥ B, DATA index ≥ K, PARITY index > 255 − K, or a
  payload length different from §5.3 MUST be dropped. The same checks
  apply to frames captured after META. (PARITY indices are **not**
  bounded by M: M describes cycle 1 only, and extended parity from
  later cycles (§7) carries indices up to 255 − K.)
- Per-block storage is capped at 256 slots in total: K DATA slots
  plus (256 − K) PARITY slots — the full index space of §4.3. The
  cap is a bound on distinct indices, not an eviction policy: a frame whose slot is
  already filled is a duplicate under the rule above.
- A session buffer for a session that is never adopted (§8.3) MUST be
  bounded; a receiver MAY discard the oldest unadopted session buffer
  when a third session ID appears.

### 8.3 Session switching

- If no transfer is in progress, the first valid frame of a new session
  starts a new transfer: its frames are collected, and its META, when it
  arrives, defines the transfer.
- If a transfer **is** in progress, frames of a different session ID
  MUST NOT be merged into the active session's state. They are held in
  the pending session buffer (§8.2) while the user is asked whether to
  abandon the current transfer and switch (the prompt itself is a UI
  concern, specified in `04-ui-design.md`). If the user declines, the
  pending buffer for that session is discarded. If the user accepts, the
  pending session becomes the active one and the old session's state is
  discarded.
- A session is identified by its session ID alone; two senders choosing
  the same ID is a collision handled by §8.4, not by merging heuristics.

### 8.4 Completion and integrity

A transfer is *complete* when all of the following hold:

1. A valid META for the session has been received.
2. Every block `0..B−1` has been reconstructed (§6.3) — for B = 0 this
   is vacuous (§5.4).
3. The reassembled file (blocks in order, chunks in index order, trimmed
   to `fileSize` per §5.3) hashes with SHA-256 to exactly the value in
   META.

Only when a transfer is complete MAY the receiver offer the file for
download, under the name and MIME type from META. Partial reconstructions
MUST NOT be offered.

If every block is reconstructed but the SHA-256 does not match, the
receiver MUST NOT offer the file. This state means frames of two
different files were mixed under one session ID (collision) or a sender
is non-conforming; the receiver MUST discard the session's state and
treat subsequent frames of that session as a fresh transfer.

### 8.5 Progress accounting

Receiver progress SHOULD be reported in reconstructed bytes:
`(sum over blocks of reconstructed chunk bytes) / fileSize`, with a
block counted when §6.3 succeeds for it. This replaces the current
implementation's counting, in which duplicated frames inflate the
"total frames scanned" figure while contributing nothing.

---

## 9. Speed profiles

A *speed profile* fixes the protocol parameters `P` (chunk payload size)
and the parity ratio M/K, the sender frame rate, and — for the QR
carrier — the error-correction level. K and M are carried in META, so a
receiver needs no profile knowledge; profiles are sender-side presets.

### 9.1 Profile definitions

| Profile | P (bytes) | K | M | Parity M/K | Frame rate | QR EC level |
|---------|----------:|--:|--:|-----------:|-----------:|:-----------:|
| Reliable | 500 | 16 | 8 | 50 % | 6 fps | Q |
| Balanced (default) | 800 | 32 | 8 | 25 % | 8 fps | M |
| Fast | 1200 | 32 | 4 | 12.5 % | 12 fps | L |

The EC level column is a property of the QR carrier (§2.2); other
carriers map each profile to the robustness setting defined for them in
`06-carrier-evaluation.md`. P, K, M, and the frame rate are
carrier-independent.

### 9.2 Frame lengths and throughput bounds

DATA/PARITY frame length is `17 + P` (§4.2):

| Profile | Frame length | Raw frame throughput | Unique-data bound |
|---------|-------------:|---------------------:|------------------:|
| Reliable | 517 B | 517 · 6 = 3,102 B/s | 500 · 6 · 16/24 = **2,000 B/s** |
| Balanced | 817 B | 817 · 8 = 6,536 B/s | 800 · 8 · 32/40 = **5,120 B/s** |
| Fast | 1,217 B | 1,217 · 12 = 14,604 B/s | 1,200 · 12 · 32/36 = **12,800 B/s** |

The unique-data bound is the rate at which *new file bytes* arrive if the
receiver captures every displayed frame exactly once: payload per frame,
times frame rate, times the fraction K/(K+M) of frames that carry data.
Captures are never perfect; §10 of `00-overview.md` states the planning
estimates (50–70 % of the bound). For comparison, the current
implementation's theoretical unique throughput is ≈ 750 B/s
(525 raw bytes per frame at 2 fps, deflated by its duplication scheme).

### 9.3 QR carrier worked example

This section is specific to the QR carrier (§2). It derives, for each
profile, the smallest QR version that holds one frame in **byte mode**
at the profile's EC level, from the standard byte-mode capacity table.
The capacity rows used (bytes, byte mode) are:

| Version | EC L | EC M | EC Q | EC H | Modules per side |
|--------:|-----:|-----:|-----:|-----:|-----------------:|
| 13 | 425 | 331 | **241** | 177 | 69 |
| 21 | 929 | 711 | **509** | 403 | 101 |
| 22 | 1,003 | **779** | **565** | 439 | 105 |
| 23 | 1,091 | **857** | **611** | 461 | 109 |
| 24 | **1,171** | 911 | 661 | 511 | 113 |
| 25 | **1,273** | 997 | 715 | 535 | 117 |

(MODULES per side = 21 + 4 · (version − 1). The full capacity table is
normative in the QR Code 2005 specification, ISO/IEC 18004.)

Version selection (smallest version whose capacity at the profile's EC
level is ≥ the frame length):

- **Reliable** — 517 B at EC Q: version 21-Q holds 509 < 517;
  version **22**-Q holds 565 ≥ 517. → **Version 22**, 105 modules.
- **Balanced** — 817 B at EC M: version 22-M holds 779 < 817;
  version **23**-M holds 857 ≥ 817. → **Version 23**, 109 modules.
- **Fast** — 1,217 B at EC L: version 24-L holds 1,171 < 1,217;
  version **25**-L holds 1,273 ≥ 1,217. → **Version 25**, 117 modules.
- **META** — at EC Q always (§4.1). A META frame kept to ≤ 241 bytes
  (§4.1 recommendation) fits version **13**-Q (241 ≥ 241), 69 modules.
  Even the largest possible META (571 B) needs only version 23-Q
  (611 ≥ 571; version 22-Q's 565 is not enough), 109 modules — no
  denser than a Balanced data frame.

Rendered size and modules per pixel. The sender renders the symbol —
**including** its 4-module quiet zone on each side, so the rendered
square spans `modules + 8` module units — at
`R = min(90vw, 90vh)`, with a floor of 640 px where the screen allows
(`R = 640` if `min(90vw, 90vh) < 640 ≤ ` the available display area; on
smaller screens `R = min(90vw, 90vh)`). Pixels per module at the 640 px
floor:

| Profile | Symbol span | px/module at R = 640 |
|---------|------------:|---------------------:|
| META (typical, V13) | 69 + 8 = 77 | 640 / 77 ≈ **8.3** |
| Reliable (V22) | 105 + 8 = 113 | 640 / 113 ≈ **5.7** |
| Balanced (V23) | 109 + 8 = 117 | 640 / 117 ≈ **5.5** |
| Fast (V25) | 117 + 8 = 125 | 640 / 125 ≈ **5.1** |

A QR symbol in this system MUST be rendered at **≥ 4 px/module**. All
profiles satisfy this at the 640 px floor, and larger renders only
improve it. If on a small screen the computed value would fall below 4
for the active profile, the sender SHOULD fall back to the next more
robust profile (Fast → Balanced → Reliable) rather than render below
4 px/module. (The current implementation renders ≈ 3.1 px/module —
480 px across a ≈ version-32–34 symbol at EC H — one of the causes of
its poor recognition rate; see `00-overview.md`.)

---

## 10. Worked example

A 10,000-byte file sent with the Balanced profile (P = 800, K = 32,
M = 8):

- C = ceil(10000 / 800) = 13 chunks (12 of 800 B, last of 400 B).
- B = ceil(13 / 32) = 1 block, with K′ = 13 real chunks and 19 virtual
  zero chunks.
- Frames per cycle: 1 META + 13 DATA + 8 PARITY = 22 frames
  (plus META interleaves under the 2-second rule: a cycle lasts
  22 / 8 fps ≈ 2.75 s, so one extra META appears mid-cycle).
- Cycle 2 displays no DATA: the block gets 13 + 8 = 21 fresh PARITY
  frames (j = 8 … 28), so a receiver still missing, say, 3 chunks
  after cycle 1 needs any 3 of those 21 showings.
- The receiver needs any 13 distinct real frames of the block
  (e.g. 10 DATA + 3 PARITY) to reconstruct, then verifies SHA-256 over
  the 10,000 reassembled bytes.
- Minimum possible transfer time at the unique-data bound:
  10000 / 5120 ≈ 2.0 s; one full cycle is ≈ 2.9 s including interleaved
  META, so a receiver that starts with the sender typically completes
  within one cycle, and a receiver that misses frames completes in a
  later cycle without any sender interaction.

---

## 11. Versioning and compatibility

- The version nibble (byte 2, high) governs parsing. This document
  defines version **1**. A receiver MUST ignore frames whose version
  nibble is not 1 (after the CRC check of §3.4, which applies to all
  versions so that future versions remain detectable as well-formed
  envelopes), and MUST ignore frames with a reserved type nibble.
- Future versions may change body layouts; the envelope (magic,
  version|type, session ID, CRC-32 trailer) is intended to remain
  stable so mixed-version environments degrade to "frames ignored",
  never to misparsed data.
- **No compatibility with the current JSON format is attempted or
  required.** The JSON format has no magic, no version field, and no
  integrity fields to negotiate with; senders and receivers are updated
  together, and a version-1 receiver simply never validates a JSON text
  as a frame (it fails the magic and CRC checks).
- **Extended parity vs. the original §8.2 bound.** A receiver that
  validates PARITY indices against M drops every extended-parity frame
  (§7) as an erasure and can complete only from frames captured during
  cycle 1. It is never misled — dropped frames are erasures, not bad
  data — but it loses the later cycles' benefit. Senders and receivers
  are updated together (the stance taken throughout this section), so
  no negotiation is provided for this either.
