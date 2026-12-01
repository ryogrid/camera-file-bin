# camera-file-bin (Camera File Transfer)

## Overview
Transfer a file between two devices with no network, cable, or shared
account: one device displays a rapid sequence of 2D codes on its
screen, the other points its camera at the screen and reconstructs
the file. Sender and receiver are a single Single Page Application —
open the same page on both devices.

The transfer is one-way and fountain-style: the sender loops its
frames continuously, and the receiver reconstructs each block from
**any K of its K+M frames**, so missed, blurred, or duplicated frames
never need a re-send or a back-channel.

## How It Works
- The file is sent as **binary frames** (no base64, no JSON): a
  7-byte prefix (magic, version/type, random session ID), a typed
  body, and a **CRC-32** trailer. A frame that fails its CRC is
  treated as an erasure and simply ignored.
- A **META** frame carries the file name, MIME type, size, and the
  **SHA-256** of the whole file; the receiver only offers the file
  for saving after every block is reconstructed *and* the hash
  verifies.
- The file is split into blocks of K data chunks. For each block the
  sender also shows M parity chunks computed with a **Cauchy
  Reed–Solomon code over GF(2⁸)**, so any K of the K+M frames of a
  block — data and parity in any mix — reconstruct the block.
- Three speed profiles trade frame size and parity for robustness:

  | Profile | Payload / frame | K + M per block | Display rate |
  |---|---|---|---|
  | Reliable | 500 B | 16 + 8 | 6 fps |
  | Balanced (default) | 800 B | 32 + 8 | 8 fps |
  | Fast | 1200 B | 32 + 4 | 12 fps |

- The on-screen **carrier** is selectable on the sender; the receiver
  tries every shipped carrier automatically:
  - **QR Code** (default) — encoded with the `qrcode` npm package in
    byte mode, EC level Q/M/L per profile.
  - **Aztec Code** — encoded/decoded by zxing-wasm at a fixed
    EC level of 23%; no quiet zone, central finder.
  - **Grid** (experimental) — a custom grid code designed for this
    channel: TypeScript encoder, and a decoder written in Rust and
    compiled to WebAssembly (`src/decoder/grid/`).
- Decoding uses **zxing-wasm** (ZXing-C++) for QR and Aztec, with the
  native `BarcodeDetector` API as a fast path where available. All
  WASM assets are bundled with the app and self-hosted — nothing is
  loaded from a CDN, so the page works fully offline once loaded.

Files up to 64 MiB are accepted (the whole file is held in memory on
both sides).

The full design — wire format, carrier evaluation, sender/receiver
internals, UI — is documented in
[enhanche-design/](./enhanche-design/).

## Technology Stack
- Frontend: React 18, TypeScript, Vite
- QR encode: `qrcode`; Aztec encode + QR/Aztec decode: `zxing-wasm`
- Grid decode: custom Rust → WebAssembly module
- Error correction: Cauchy Reed–Solomon over GF(2⁸), custom
  implementation
- Tests: Vitest

## Setup

### Requirements
- Node.js 18 or higher
- npm
- (Only for rebuilding the Grid decoder) a Rust toolchain with the
  `wasm32-unknown-unknown` target — see DEVELOPMENT.md. The built
  `grid_decoder.wasm` is committed, so this is not needed for normal
  development.

### Installation
```bash
npm install
```

### Start Development Server
```bash
npm run dev
```

The application will be available at `http://localhost:5173`.

### Build
```bash
npm run build
npm run preview
```

### Tests
```bash
npm test                                       # unit + round-trip suite
node src/decoder/grid/roundtrip.mjs            # Grid codec round-trip
npm run lint
```

## Usage

### Sending Files
1. Open the web app in a browser and select **Send**.
2. Drop a file (or browse for one), pick a profile and a code type.
3. Press **Start** and keep the code visible to the receiving device.
   The sender loops until you stop it; its status shows cycles and
   measured frame rate — delivery progress lives on the receiver.

### Receiving Files
1. Open the web app on the other device and select **Receive**.
2. Press **Start camera** and point the camera at the sender's
   screen. Progress is shown per block.
3. When the file is complete and its SHA-256 has verified, press
   **Save file** to download it under its original name.

Camera access requires HTTPS or localhost.

## Browser Compatibility
- Chrome/Edge 90+
- Firefox 88+
- Safari 14+
- Mobile browsers with camera access

## Troubleshooting
For details, see [DEVELOPMENT.md](./DEVELOPMENT.md).
