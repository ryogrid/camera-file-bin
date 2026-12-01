# Camera File Transfer — Development Guide

## Setup

### Prerequisites
- Node.js 18+ and npm
- Rust toolchain with the `wasm32-unknown-unknown` target — **only**
  if you change the Grid decoder (`src/decoder/grid/src/lib.rs`).
  The compiled `grid_decoder.wasm` is committed to the repository,
  so the app builds and runs without Rust installed.

### Installation

```bash
npm install
```

### Development

```bash
npm run dev        # http://localhost:5173
```

### Build for Production

```bash
npm run build      # tsc + vite build → dist/
npm run preview    # serve the production build locally
```

### Tests and Lint

```bash
npm test                                   # Vitest: protocol, carriers, engines
node src/decoder/grid/roundtrip.mjs        # Grid codec: TS encoder ↔ Rust WASM decoder
npm run lint                               # ESLint, zero warnings allowed
```

The Vitest suite includes the acceptance round-trips of
`enhanche-design/06-carrier-evaluation.md` §5.3: the largest frame of
each profile (517 / 817 / 1217 bytes) is encoded by each standard
carrier, rendered, decoded through the real zxing-wasm decoder, and
asserted byte-equal, plus end-to-end sender→receiver loopback tests
with dropped and corrupted frames.

## Architecture

The design documents in [enhanche-design/](./enhanche-design/) are
the specification; the code follows them module for module.

| Area | Contents |
|---|---|
| `src/protocol/` | Wire format (`01`): frame envelope + META/DATA/PARITY bodies, CRC-32, segmentation, the profile table, Cauchy Reed–Solomon over GF(2⁸), SHA-256. `rs.ts` exposes `rsParityForIndex` for the extended parity indices (≥ M) that cycles ≥ 2 emit. |
| `src/carrier/` | Sender-side encoders behind one registry: `qrCarrier.ts` (`qrcode`, byte mode), `aztecCarrier.ts` (zxing-wasm writer, EC level fixed at 23%), `gridCarrier.ts` + `gridCodec.ts` (custom Grid code), `gridColorCarrier.ts` (three Grid symbols composited into one tile's R/G/B channels; N = 72/88 only). |
| `src/decoder/` | Receiver-side decoders behind one pipeline (`03` §4.3): BarcodeDetector fast path → Grid → zxing-wasm restricted to `[QRCode, Aztec]`; every candidate is arbitrated by the frame CRC-32. |
| `src/decoder/grid/` | The Grid decoder as a Rust crate (`src/lib.rs`) compiled to `grid_decoder.wasm`; `build.sh` rebuilds it. |
| `src/engines/` | Framework-free `SenderEngine` / `ReceiverEngine` classes that own all transfer state; the React panels are views over engine snapshots, so switching panels never loses a transfer. `schedule.ts` computes the per-cycle frame order (fresh parity and the within-block shuffle from cycle 2) and, for Grid Color, tile grouping via `tileAt` / `tileCount`. On the receive side, `prefilter.ts` manages per-showing decode attempts (up to 3 materially different captures per showing) and `cameraController.ts` samples at up to 30/s with ROI cropping after first localization. |
| `src/components/` | `SenderPanel`, `ReceiverPanel`, `CodeStage`, `BlockGrid`. |

Key invariants (do not "simplify" these away):

- **Frames are binary.** Protocol frames are `Uint8Array`s end to
  end; carriers that take strings are not used for frame bytes.
- **WASM is self-hosted.** zxing-wasm loads its `.wasm` from the
  app's own bundled assets via a Vite `?url` import with an explicit
  `locateFile` override — never from the library's CDN default
  (`enhanche-design/05-implementation-plan.md`, risk R2). The same
  applies to the Grid decoder's WASM.
- **Any K distinct frames.** A block reconstructs from any K
  distinct frames of that block — data and parity in any mix,
  including the extended parity indices of cycles ≥ 2 (Cauchy
  Reed–Solomon, `01` §6). There is no "all unique shards required"
  path.
- **Completion means hash-verified.** The receiver exposes a file
  only after all blocks reconstruct and the SHA-256 from META
  matches; saving is an explicit user action.

## Rebuilding the Grid Decoder WASM

```bash
# One-time: rustup target add wasm32-unknown-unknown
src/decoder/grid/build.sh    # cargo build --release → grid_decoder.wasm
```

`build.sh` uses `RUSTUP_HOME`/`CARGO_HOME` from the environment when
set. Commit the rebuilt `grid_decoder.wasm` together with the Rust
change. The GitHub Pages workflow also rebuilds it in CI before
`npm run build`, so a stale committed artifact cannot ship.

## Deployment

Pushing to `master` runs `.github/workflows/deploy.yml`: it builds
the Grid WASM (pinned Rust toolchain), runs `npm ci` and
`npm run build`, and publishes `dist/` to GitHub Pages. The Grid
carrier is behind a registry feature flag
(`GRID_CARRIER_FEATURE_ENABLED` in `src/carrier/carrier.ts`): if its
module ever fails to load, the UI simply does not offer it and the
standard carriers ship alone.

## Troubleshooting

### Camera Not Starting
- Ensure camera permissions are granted in browser settings
- Use HTTPS or localhost (required for camera access)
- Check the camera is not used by another application

### File Not Reconstructing
- Watch the per-block grid: blocks still short of K frames need more
  passes of the sender's loop — leave the sender running
- Try a more robust profile (Reliable), a closer distance, or a
  larger/brighter sender stage (fullscreen)

### Codes Not Scanning
- Ensure the code is fully visible and in focus; raise the sender's
  screen brightness and turn off night-shift / blue-light filters
- Reduce the distance between camera and display, or switch the
  sender to the Reliable profile (larger modules)
- With the Grid carrier, keep the whole symbol inside the framing
  guide — its corner finders must all be visible
