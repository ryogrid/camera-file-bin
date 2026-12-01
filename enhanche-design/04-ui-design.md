# 04 — UI Design

Redesign of the camera-file-bin single-page UI: information architecture,
visual design, the sender and receiver views, interaction rules, and the
English copy deck.

Related documents:

- `01-transfer-format.md` — binary frame format, profiles, error control
  (the wire constants referenced here are owned by that document).
- `02-sender-design.md` — sender engine behaviour and frame schedule.
- `03-receiver-design.md` — camera pipeline, decoder, receiver engine.
- `06-carrier-evaluation.md` — which on-screen carriers exist (QR, Aztec,
  a custom grid code, …) and which one is the default.

The on-screen **carrier** — the symbology the frames are drawn as — is a
transfer-level choice, not a separate user workflow. This document
therefore speaks of "the code" and the "code stage" generically; the only
place the carrier surfaces in the UI is a single setting (§4.3.1).

This document owns everything the user sees and touches. It deliberately
contains no protocol details beyond what the UI must display (frame counts,
block counts, profile trade-offs), and no engine internals beyond the state
the views subscribe to.

---

## 1. Design principles

1. **The engines outlive the views.** The App owns one `SenderEngine` and
   one `ReceiverEngine` for the whole page lifetime. Switching between Send
   and Receive changes which panel is *visible*; it never unmounts an
   engine, never stops a transfer, and never releases the camera by itself.
   This fixes the headline defect of the current app, where `App.tsx`
   renders `{activeTab === 'send' ? <Sender /> : <Receiver />}` and every
   tab switch destroys the inactive side's state mid-transfer.
2. **Honest status.** Every number on screen is measured or derived from
   engine state (cycle count, frames actually shown, measured fps, bytes
   actually reconstructed). Nothing claims success that has not happened:
   no "✓ transferred" on the sender (the sender cannot know), no progress
   on the receiver that is not backed by decoded blocks.
3. **No `alert()`, no modal interruptions.** All feedback is inline, in
   status regions next to the control that caused it. The current
   `alert('Failed to process file…')` in `Sender.tsx` is removed.
4. **One hand, one thumb.** On a phone, every primary control is reachable
   in the lower half of the screen and at least 44×44 px.
5. **Offline and self-contained.** No web fonts, no CDN assets, no
   analytics. The page must work from GitHub Pages over a cold cache and
   keep working if the network drops after load.
6. **The code is the product.** On the sender, the code stage gets the
   largest share of the screen, a pure black surround, and nothing animated
   near it that could distract the receiving camera.

---

## 2. Information architecture

### 2.1 Page structure

Single page, no routing. Top to bottom:

```
┌──────────────────────────────────────────────┐
│ Header: app title · connection-free badge    │
│         [ Send | Receive ]  mode switch      │
├──────────────────────────────────────────────┤
│ Panel: Sender        (visible in Send mode)  │
│ Panel: Receiver      (visible in Receive)    │
├──────────────────────────────────────────────┤
│ Footer: one-line explainer · link to README  │
└──────────────────────────────────────────────┘
```

- Both panels are always present in the DOM. The inactive panel is hidden
  with the `hidden` attribute / `display: none` (visibility toggle), and
  its React component stays mounted, subscribed to its engine.
- The mode switch is a pair of radio-style buttons
  (`role="tablist"` / `role="tab"`, arrow-key navigation per the ARIA tabs
  pattern), not unmount triggers.
- The header also carries a small live badge when the *other* side is
  active, e.g. "Receiving in background — 62%". A user who switches away
  mid-transfer must be able to see that work continues.

### 2.2 Engine ownership and state flow

```
App (React)
 ├── useRef<SenderEngine>    ── created once, never disposed on switch
 ├── useRef<ReceiverEngine>  ── created once, never disposed on switch
 ├── <SenderPanel engine={senderEngine} />     (display toggled)
 └── <ReceiverPanel engine={receiverEngine} /> (display toggled)
```

- Engines are framework-free TypeScript classes (see
  `05-implementation-plan.md`). They expose a `getState()` snapshot and a
  `subscribe(listener)` change notification (throttled to animation-frame
  cadence for high-frequency fields such as fps).
- Panels are pure views over engine state: they render snapshots and call
  engine methods (`loadFile`, `start`, `pause`, `resume`, `stop`,
  `startCamera`, `stopCamera`, `saveFile`, `reset`, …). Panels hold no
  transfer state of their own — only ephemeral view state (e.g. whether
  the event log is expanded).
- Camera rule: switching to the Send panel does **not** stop the receiver's
  camera if a receive session is in progress; the camera stream belongs to
  the engine. The Receiver panel offers the explicit Stop control, and the
  engine stops the camera on completion, on explicit stop, or when the
  browser revokes the track. (See §6.6 for the privacy indicator rule.)

### 2.3 The two postures

The same page is used in two physical postures; the layout adapts by width,
not by user agent:

| Posture | Typical device | Primary side | Layout intent |
|---|---|---|---|
| **Stage posture** | Desktop / laptop / tablet in landscape | Sender | Code stage centred and as large as possible; controls in a side column that never shrinks the stage below its minimum. |
| **Handheld posture** | Phone in portrait | Receiver | Camera viewport first, controls under the thumb, progress always visible without scrolling during an active session. |

Breakpoints:

- `≥ 1024px`: two-column panel layout (stage/viewport left ≈ 60%,
  controls and status right ≈ 40%).
- `640–1023px`: single column, stage/viewport first, controls below.
- `< 640px`: single column, compact header, sticky primary action bar at
  the bottom of the active panel.

Neither posture hides functionality; only the arrangement changes.

---

## 3. Visual design

The stock Vite template CSS (`src/index.css` + `src/App.css` today:
centred `#root`, `#646cff` accents, `color-scheme: light dark` surprises)
is replaced wholesale by a small token-driven stylesheet.

### 3.1 Design tokens

Defined once as CSS custom properties on `:root` in `src/index.css`.
Dark theme only: the app is used in variable lighting, the code stage needs
a black surround in both postures, and a single theme removes the current
light/dark split-brain (today the QR tile is white-on-white in light
mode). Values:

| Token | Value | Use |
|---|---|---|
| `--bg` | `#0b0e13` | Page background |
| `--surface` | `#151a22` | Cards, panels |
| `--surface-2` | `#1d242f` | Raised elements, log background |
| `--border` | `#2b3542` | Card borders, dividers |
| `--text` | `#e8edf3` | Primary text |
| `--text-dim` | `#9aa7b5` | Secondary text, hints |
| `--accent` | `#4da3ff` | Primary actions, active tab |
| `--accent-ink` | `#06121f` | Text on accent |
| `--ok` | `#3ecf6f` | Verified / complete |
| `--warn` | `#ffb02e` | Partial progress, warnings |
| `--bad` | `#ff5d5d` | Errors, hash mismatch |
| `--stage-bg` | `#000000` | Code stage and camera surround |
| `--code-tile` | `#ffffff` | Tile behind the rendered code |
| `--focus-ring` | `#ffd166` | Keyboard focus outline (visible on dark) |
| `--space-1…6` | `4, 8, 12, 16, 24, 32px` | Spacing scale |
| `--radius` | `10px` | Cards and buttons |
| `--font` | system stack (below) | All text |
| `--font-mono` | system mono stack | Hashes, counters, log |

Typography: system stack only —
`-apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif` —
no downloads, identical rendering offline. Scale: 14px base, 12px small
(hints, log), 16px panel headings, 20px app title, tabular numerals
(`font-variant-numeric: tabular-nums`) for all counters so fps / frame
numbers do not jitter.

### 3.2 Code stage rules

- The code renders on a pure white tile (`--code-tile`) centred on the
  black stage (`--stage-bg`). The tile includes whatever margin the
  selected symbology requires (a ≥4-module quiet zone for QR; the carrier
  layer reports its requirement), guaranteed by construction (the
  renderer draws the margin; CSS padding is not relied on).
- The code is rendered to a `<canvas>` at an integer module scale (no
  fractional-pixel modules), sized by CSS to 01 §9.3's render rule —
  `R = min(90vw, 90vh)`, with `R = 640` px where the display area
  allows and the viewport formula gives less — with
  `image-rendering: pixelated` as a safety net.
- Nothing overlays the tile. Frame counters live *below* the stage, never
  on it. The stage area does not scroll while transmitting.
- Fullscreen button on the stage requests fullscreen on the stage element
  only (`requestFullscreen`), which also maximises module size on the
  receiver's camera. Esc / button again exits. Fullscreen is an
  enhancement; absence of the API hides the button.

### 3.3 Camera overlay rules

- The `<video>` fills its frame; outside the framing guide the picture is
  dimmed with a `rgba(0,0,0,0.55)` scrim so the guide pops in bright rooms.
- The framing guide is a centred square (78% of the smaller viewport
  dimension) drawn with 3px corner brackets in `--accent`, turning
  `--ok` for 600ms when a *new* frame is accepted (see §6.5) — a subtle
  edge flash, not a centre-screen banner.
- Overlay text (torch state, "no code in view") is white with a dark
  text-shadow / chip background, minimum contrast 4.5:1 against the
  scrimmed video.

---

## 4. Sender view

Top-to-bottom in single-column layout; two-column on ≥1024px with the
stage in the left column and everything else in the right column.

### 4.1 File intake

- **Drop zone**: a dashed-border region ("Drop a file here, or browse")
  accepting drag-and-drop and click-to-browse (hidden
  `<input type="file">`). Drag-over state: accent border + surface tint.
  Keyboard: the browse button is a real `<button>`; the drop zone itself
  is not a focus target.
- While a transfer is running or paused, intake is disabled (with the
  reason shown, §7) — changing the file means Stop first. This replaces
  today's behaviour of silently resetting state on file change.
- Oversize handling: files above the in-memory limit set by
  `02-sender-design.md` are refused at intake with an inline error naming
  the limit; nothing is partially loaded.

### 4.2 File summary card

Shown once a file is loaded, before and during transmission:

| Field | Source |
|---|---|
| File name | `File.name` |
| Size | human-readable (e.g. `1.8 MB`) and exact bytes |
| Profile in effect | selected profile name |
| Data frames | total unique DATA frames — engine-computed from the plan (01 §5), read from engine state, never recomputed UI-side |
| Total frames per cycle | engine-computed cycle length (02 §4), including META showings |
| Blocks | number of RS blocks |
| **Estimated cycle time** | frames per cycle ÷ profile fps, shown as `≈ 24 s per full cycle` |

The estimate is labelled an estimate and recomputed when the profile
changes. If the file is empty (0 bytes), the card says so — and the
transfer is still valid: it consists of META frames only (01 §5.4),
so Start stays enabled.

### 4.3 Profile selector

Three radio cards (Reliable / Balanced / Fast), one line of plain language
each, plus the numbers. The profile can be changed only while idle/ready
or stopped (02 §6): while running **or paused** the selector is disabled
— Stop first. A mid-run or paused re-plan would change the block plan
under the same session ID and invalidate the schedule position a receiver
may already be synced to.

| Profile | Plain-language line | Trade-off |
|---|---|---|
| **Reliable** | "Slowest, hardest to lose frames. For bright rooms, small screens, or a shaky camera." | Small frames, most parity: any 16 of 24 frames per block. |
| **Balanced** | "Good default for most transfers." | Medium frames: any 32 of 40 frames per block. |
| **Fast** | "Fastest. Needs a large, bright screen and a steady camera at close range." | Large frames, least parity: any 32 of 36 frames per block. |

(Frame payload sizes and fps per profile are the constants owned by
`01-transfer-format.md`; the selector reads them from the shared profile
table so UI and engine can never disagree. Where a profile's payload
exceeds what the selected carrier can hold, the carrier's capacity wins
and the summary card's frame counts reflect that — again from the shared
table, never from UI-side arithmetic.)

### 4.3.1 Code type (carrier) setting

One setting, next to the profile selector, labelled by effect rather
than by technology:

```
Code type:  (•) QR — most compatible
            ( ) Aztec — no margins, central finder
            ( ) Grid — fastest, experimental
            ( ) Grid Color — up to 3× in good light
```

- The option list and the default come from `06-carrier-evaluation.md`
  (the list above is the expected shape, not a decision). Only carriers
  the build actually ships are listed.
- It is a sender-side choice: it selects what the stage draws. The
  receiver has **no** corresponding control — its decoder attempts every
  shipped carrier and the session card (§5.2) simply reflects the META
  that arrives.
- Like the profile, it can be changed only while idle/ready or stopped
  (02 §6) and is disabled while running or paused.
- **Grid Color and Fast exclude each other.** Grid Color exists only
  at the two smaller grid sizes (06 §3.6), which carry the Reliable
  and Balanced frame sizes; there is no Grid Color symbol for a Fast
  frame. Selecting Grid Color therefore disables the Fast profile
  card, and selecting Fast disables the Grid Color option, each with
  the reason shown inline. The mono Grid option is unaffected and
  remains available at every profile.
- Under the Grid Color option, a caption states its condition
  honestly: `Colour conditions decide: night shift / blue-light
  filters or tinted lighting can make this slower than plain Grid.`
  The label's "up to 3×" is the good-light figure from 06 §3.6's
  evaluation, not a promise; in poor colour conditions the same
  transfer on mono Grid finishes sooner, and switching is one
  setting (Stop first, per the rule above).

### 4.4 Code stage

As §3.2. Below the stage, the **frame readout**: `Cycle 3 · Frame 41 of
156 · META` (frame type spelled out when it is not DATA), so a human can
confirm the loop is advancing and roughly where it is.

### 4.5 Transfer controls

| Control | Enabled when | Effect |
|---|---|---|
| **Start** | file loaded, not running | Plans the transfer, starts the frame clock, requests a wake lock. |
| **Pause** | running | Freezes on the current frame (the frame stays on screen, the clock stops). |
| **Resume** | paused | Continues the schedule from the frozen frame. |
| **Stop** | running or paused | Ends the session, releases the wake lock, returns to the summary card. The file stays loaded. |

Buttons are labelled with verbs, in that fixed order, in a sticky action
bar on small screens.

### 4.6 Status and hints

- Status line (aria-live polite, §7): `Transmitting — cycle 3, frame 41
  of 156, 8.0 fps`. The fps figure is the *measured* display rate over
  the last second, not the configured rate; if the browser throttles
  timers (background tab), the number drops and the hint below explains.
- **Wake lock**: while transmitting, the engine holds a screen wake lock
  if the API exists. The status area shows `Screen kept awake` or, when
  unavailable/denied, the hint `Keep this tab visible and the screen on —
  the display pauses when hidden.`
- **Brightness hint** (shown once per session, dismissible): `Tip: raise
  screen brightness and turn off dark mode / night shift on this device —
  the camera reads the code more reliably.`
- **Visibility honesty**: if the tab is hidden mid-transfer, on return the
  status notes `Paused by the browser while the tab was hidden — still on
  cycle 3.` The engine's clock is timestamp-based, so the schedule does
  not silently drift.

---

## 5. Receiver view

Top-to-bottom in handheld posture; two-column on ≥1024px with the viewport
left and session/progress right.

### 5.1 Camera viewport

- States: **off** (placeholder with Start Camera button), **starting**
  (spinner, ≤ a few seconds), **on**, **denied**, **error** (§5.6).
- The video element is `playsInline`, muted, autoplay; the engine owns the
  stream (see `03-receiver-design.md` for constraints and the decode
  loop). The view only renders state.
- **Framing overlay** per §3.3: dimmed surround, corner-bracket guide,
  centre hint text when no code has been seen for >3s: `Point the camera
  at the code on the other device`.
- **Torch button**: shown only when the active track reports torch
  capability; toggles `torch` on the track; state persists across
  stop/start of the decode loop within the session. Icon + text label
  ("Torch"), top-right of the viewport, ≥44px target.
- **Camera privacy indicator**: whenever the stream is live — including
  when the user has switched to the Send panel — the header badge shows
  `Camera on`. There is no state in which the camera runs invisibly.

### 5.2 Session card

Appears once the first META frame is accepted:

| Field | Notes |
|---|---|
| File name | from META |
| Size | human-readable + exact bytes |
| Profile | K / M / block count from META |
| Session | short session id (first 6 hex chars) so the user can confirm both devices agree |

Before META: the card area shows `Waiting for the sender's first frame…`.

### 5.3 Progress

Three levels, all from engine state:

1. **Overall**: percentage of file bytes **reconstructed**
   (`reconstructed bytes ÷ file size`, per 01 §8.5), a progress bar
   with `role="progressbar"` and the same figure as text (`62% ·
   1.1 MB of 1.8 MB`). A block contributes its bytes only when its
   reconstruction completes; partial holdings count nothing — the bar
   never overstates.
2. **Per-block grid**: one cell per RS block, in order, wrapping in a
   CSS grid. Cell states:
   - **complete** — filled `--ok`, block index on hover/long-press;
   - **partial** — `--warn` fill proportional or stepped by
     `received ÷ K_b` (K_b per 01 §5.3 — K′ for the last block), with
     the count as tiny text in the cell (`7/10`)
     when the cell is ≥28px;
   - **missing** — `--surface-2` with `--border` outline (0 frames).
   The grid is a picture of the transfer, not a control: it is
   `aria-hidden` visually duplicated info, with a text alternative
   summary beside it (`Blocks complete: 9 of 14`). For files with very
   many blocks the grid caps cell size at 14px minimum and scrolls
   within its card; the text summary stays authoritative.
3. **Frames needed & ETA**: `Needs ≈ 23 more frames · about 15 s at the
   current rate`. "Frames needed" = Σ over incomplete blocks of
   max(0, K_b − unique real frames held), where K_b is K for full
   blocks and K′ for the last block (01 §5.3), labelled approximate
   because parity and data frames are interchangeable. ETA divides
   frames needed by the measured accepted-frames-per-second over the
   trailing 60 s window (03 §7.6); when no rate can be measured yet
   (less than 10 s of data) it shows `estimating…` instead of a
   number.

### 5.4 Last-frame indicator and event log

This replaces the current "✓ QR Code Read!" centre flash (which fires on
any parse, says nothing, and is driven by a `Date.now()` render hack):

- **Last-frame chip** under the viewport, always present while scanning:
  `Last frame: DATA · block 4 · #7 — new` / `… — duplicate` /
  `Last frame: META — session started`, with a relative timestamp
  (`2 s ago`). Duplicates are normal (the sender loops) and are shown
  neutrally, not as errors.
- **Event log**: the last 5 session events, newest first, mono font, from
  the engine's event ring buffer. Event kinds: session started, block
  completed (`Block 4 complete`), camera started/stopped, frame rejected
  (CRC) counted in aggregate (`3 frames ignored (damaged)`) rather than
  one line each, hash verified, errors. A "Show all" expander is out of
  scope; five lines suffice to debug aim/lighting live.

### 5.5 Completion panel

On whole-file SHA-256 verification success:

- Panel replaces the progress card: green check, `Received and verified`,
  file name and size, and the badge **`SHA-256 verified`** — the badge
  text is only ever rendered after the hash comparison passes.
- **Save file** button (primary): triggers the download of the
  reconstructed file with its original name. Saving is explicit — the
  current auto-download on completion is removed, because mobile browsers
  variously block or bury automatic downloads and the user may want to
  re-save.
- **Receive another** button: resets the engine session (camera stays on,
  ready for the next META).
- The camera stops automatically 1s after completion unless the user
  presses Receive another first (status line explains: `Camera stopped —
  file complete.`)

### 5.6 Error panels

Inline panels in place of the viewport or progress card, each with what
happened, what to do, and a recovery action. No errors are reported by
`alert()` or only to the console.

| Error | Copy (short form, §8) | Recovery |
|---|---|---|
| Camera permission denied | Explains the browser setting to change; notes the app works over HTTPS/localhost only. | **Try again** button re-requests. |
| No camera / camera busy | Names the likely causes (other app using it, no rear camera). | Try again; on desktop, continue without camera is not offered (receiving is impossible). |
| Decoder (WASM) failed to load | States decoding is unavailable, suggests reload; offers the BarcodeDetector fallback automatically when present (status notes which decoder is active). | **Reload** button. |
| Hash mismatch at completion | `The received data does not match the sender's checksum. Nothing was saved.` The file bytes are discarded by the engine. | **Start over** resets the session; hint to improve lighting/distance and rescan. |
| Different session while receiving | A META with a new session id arrives mid-session: prompt panel — `A different file is being sent (name, size). Discard the current progress (62%) and start it?` | **Switch to new file** / **Keep current** buttons. Keeping current makes the engine ignore the other session until reset. |
| Sender stopped / no frames for 30s | Not an error panel; a hint in the status line: `No frames for a while — check the sender is still transmitting.` | — |

---

## 6. Interaction rules

### 6.1 Mode switching

- Switching panels never unmounts engines, never resets progress, never
  stops the camera or the frame clock (subject to browser timer
  throttling, which the sender status reports honestly, §4.6).
- The switch is instant (no animation over 150ms), preserves scroll
  position per panel, and moves focus to the newly shown panel's heading
  only when invoked by keyboard.

### 6.2 No `alert()` — feedback inventory

Every user-visible outcome maps to an inline region:

| Outcome | Region |
|---|---|
| File load failure / oversize | Sender intake error line |
| Transfer state changes | Sender status line (aria-live polite) |
| Frame accepted / duplicate | Receiver last-frame chip (not live-announced per frame — too chatty) |
| Block complete, session events | Receiver event log + progress summary (aria-live polite, throttled to changes in the % figure and block completions) |
| Completion | Completion panel + assertive live announcement `File received and verified` |
| Errors (§5.6) | Error panel + aria-live assertive |

### 6.3 Keyboard and focus

- All controls are native buttons/inputs; the profile selector is a
  `radiogroup`; the mode switch follows the tabs pattern (←/→ move,
  activation on focus).
- Visible focus ring (`--focus-ring`, 2px offset) on every interactive
  element; no `outline: none` anywhere.
- The code stage and block grid are not focusable and contain no controls
  except Fullscreen (stage) — reachable in tab order after the stage.

### 6.4 Touch and target sizes

- Minimum target 44×44px; primary actions full-width on <640px.
- No hover-dependent functionality anywhere (the block grid's per-block
  detail is decorative; the text summary carries the information).
- Drag-and-drop is an enhancement only; the file input path is complete
  without it.

### 6.5 State survival matrix

| Event | Sender | Receiver |
|---|---|---|
| Switch to other panel and back | Transfer continues; cycle/frame/fps intact | Session, blocks, log intact; camera keeps running |
| Camera stopped then started | — | Session and blocks retained; scanning resumes into the same session |
| Profile change attempted while paused | Not possible — the selector is disabled while paused (02 §6); Stop first, then change | — (profile comes from META) |
| Page hidden → visible | Clock is timestamp-based; status notes browser throttling | Decode loop resumes; gap noted in log |
| Reset / Receive another | File stays loaded (Stop ≠ unload; separate **Remove file** in the summary card unloads) | Session cleared; camera state unchanged |

### 6.6 Reduced motion and contrast

- `prefers-reduced-motion`: disables the guide flash animation and any
  transitions; nothing in the app animates information-bearing content
  regardless.
- All text meets WCAG AA on its background token pair; the block grid's
  partial state is conveyed by the count text as well as colour.

---

## 7. Copy deck (English UI strings)

Short, plain, no exclamation marks. `{…}` are interpolated values.

**Global**

| Key | String |
|---|---|
| app.title | `Camera File Transfer` |
| tab.send | `Send` |
| tab.receive | `Receive` |
| badge.receiving | `Receiving in background — {pct}%` |
| badge.sending | `Sending in background — cycle {n}` |
| badge.cameraOn | `Camera on` |

**Sender**

| Key | String |
|---|---|
| drop.idle | `Drop a file here, or` + button `Browse…` |
| drop.over | `Drop to load the file` |
| drop.disabled | `Stop the current transfer to load a different file.` |
| file.remove | `Remove file` |
| summary.cycle | `≈ {t} per full cycle` |
| profile.reliable | `Reliable — slowest, most forgiving of missed frames` |
| profile.balanced | `Balanced — good default for most transfers` |
| profile.fast | `Fast — needs a large bright screen and a steady camera` |
| carrier.label | `Code type` |
| carrier.qr | `QR — most compatible` |
| carrier.aztec | `Aztec — no margins, central finder` |
| carrier.grid | `Grid — fastest, experimental` |
| carrier.gridcolor | `Grid Color — up to 3× in good light` |
| carrier.gridcolor.note | `Colour conditions decide: night shift / blue-light filters or tinted lighting can make this slower than plain Grid.` |
| carrier.disabled.fast | `Not available with the Fast profile — Grid Color has no symbol for a Fast frame.` |
| profile.disabled.color | `Not available with Grid Color — it carries the Reliable and Balanced frame sizes only.` |
| btn.start | `Start` |
| btn.pause | `Pause` |
| btn.resume | `Resume` |
| btn.stop | `Stop` |
| btn.fullscreen | `Fullscreen` |
| status.transmitting | `Transmitting — cycle {n}, frame {i} of {total}, {fps} fps` |
| status.paused | `Paused — cycle {n}, frame {i} of {total}` |
| status.wakelock.on | `Screen kept awake while transmitting` |
| status.wakelock.off | `Keep this tab visible and the screen on — the display pauses when hidden.` |
| hint.brightness | `Tip: raise screen brightness and turn off night shift on this device — the camera reads the code more reliably.` |
| summary.empty | `Empty file — the transfer sends its metadata only.` |
| err.fileTooBig | `This file is too large to send (limit {limit}).` |
| err.fileRead | `The file could not be read. Try loading it again.` |

**Receiver**

| Key | String |
|---|---|
| cam.start | `Start camera` |
| cam.stop | `Stop camera` |
| cam.torch | `Torch` |
| cam.waiting | `Point the camera at the code on the other device` |
| cam.waitingMeta | `Waiting for the sender's first frame…` |
| session.label | `Receiving {name}` |
| progress.summary | `Blocks complete: {done} of {blocks}` |
| progress.needed | `Needs ≈ {n} more frames · about {t} at the current rate` |
| progress.estimating | `Needs ≈ {n} more frames · estimating time…` |
| last.new | `Last frame: {type} · block {b} · #{i} — new` |
| last.dup | `Last frame: {type} · block {b} · #{i} — duplicate` |
| log.blockDone | `Block {b} complete` |
| log.rejected | `{n} frames ignored (damaged)` |
| status.noFrames | `No frames for a while — check the sender is still transmitting.` |
| done.title | `Received and verified` |
| done.badge | `SHA-256 verified` |
| done.save | `Save file` |
| done.another | `Receive another` |
| done.cameraStopped | `Camera stopped — file complete.` |
| err.camDenied.title | `Camera access was blocked` |
| err.camDenied.body | `Allow camera access for this site in your browser settings, then try again. The camera only works on HTTPS or localhost pages.` |
| err.camBusy.title | `Camera is unavailable` |
| err.camBusy.body | `Another app may be using the camera, or this device has no rear camera.` |
| err.decoder.title | `The code decoder could not be loaded` |
| err.decoder.body | `Reload the page to try again. Receiving is not possible until the decoder loads.` |
| err.hash.title | `Checksum mismatch` |
| err.hash.body | `The received data does not match the sender's checksum. Nothing was saved. Try again with better light and a shorter distance.` |
| prompt.session.title | `A different file is being sent` |
| prompt.session.body | `{name} ({size}). Discard the current progress ({pct}%) and start it?` |
| prompt.session.switch | `Switch to new file` |
| prompt.session.keep | `Keep current` |
| btn.tryAgain | `Try again` |
| btn.reload | `Reload` |

---

## 8. Assumptions and open points

- **A1.** Sibling documents `01`–`03` were not yet written when this
  document was produced. Profile names (Reliable / Balanced / Fast),
  the any-K-of-(K+M) block semantics, and the META/DATA/PARITY frame
  types are taken from the project brief; the exact payload sizes, fps
  values, K/M per profile, header layout, and the in-memory file-size
  limit are owned by `01-transfer-format.md` / `02-sender-design.md`,
  and this UI reads them from the shared profile table at runtime
  rather than hard-coding them.
- **A2.** The receiver engine is assumed to expose an event ring buffer
  and a per-block state array (complete / received-count / K) — the
  minimum the progress UI in §5.3–5.4 needs. If `03-receiver-design.md`
  exposes a different shape, §5.3's rendering rules still apply to
  whatever per-block counts exist.
- **A3.** Wake Lock and fullscreen are progressive enhancements; both
  have specified fallbacks, so their absence on a given browser changes
  hints, never behaviour.
- **A4.** The carrier set (expected: QR, Aztec, a custom grid code, and
  its colour variant) and the default carrier are decided by
  `06-carrier-evaluation.md`,
  which had not been written when this document was produced. The UI
  depends only on the carrier layer's reported capabilities (display
  name, margin requirement, payload capacity); if the evaluation drops
  or adds a carrier, §4.3.1's option list changes and nothing else does.
