import { useEffect, useRef, useState } from 'react'
import type {
  LastFrameRecord,
  ReceiverEngine,
  SessionState,
} from '../engines/receiverEngine'
import BlockGrid, { type BlockCell } from './BlockGrid'
import { useEngineState } from './useEngineState'
import { saveBlob } from '../utils/download'
import { formatBytes, formatDuration, formatTimeAgo } from './format'

function missingSummary(session: SessionState): string | null {
  if (session.missingBlocks.length === 0) return null
  const ranges = session.missingBlocks.map((gap) =>
    gap.start === gap.end ? `${gap.start + 1}` : `${gap.start + 1}–${gap.end + 1}`,
  )
  let text = `Blocks ${ranges.join(', ')} missing`
  if (session.closestBlock) {
    const { block, framesNeeded } = session.closestBlock
    text += ` · closest: block ${block + 1} needs ${framesNeeded} more frame${framesNeeded === 1 ? '' : 's'}`
  }
  return text
}

/** Last-frame chip text (04 §5.4, copy deck keys last.new / last.dup).
 *  Block and frame numbers are shown 1-based, as everywhere else in
 *  this panel; META has neither and uses its own wording. */
function lastFrameText(last: LastFrameRecord | null, now: number): string {
  if (!last) return 'No frames yet'
  const ago = formatTimeAgo(last.at, now)
  if (last.type === 'META') {
    return last.wasDuplicate
      ? `Last frame: META — duplicate · ${ago}`
      : `Last frame: META — session started · ${ago}`
  }
  const what = `Last frame: ${last.type} · block ${(last.blockIndex ?? 0) + 1} · #${(last.frameIndex ?? 0) + 1}`
  return `${what} — ${last.wasDuplicate ? 'duplicate' : 'new'} · ${ago}`
}

interface ReceiverPanelProps {
  engine: ReceiverEngine
}

export default function ReceiverPanel({ engine }: ReceiverPanelProps) {
  const state = useEngineState(engine)
  const videoRef = useRef<HTMLVideoElement>(null)
  /* Engine timestamps (lastFrameAt, events) are performance.now()-based,
   * so the ticker runs on the same clock. */
  const [now, setNow] = useState(() => performance.now())
  const [flash, setFlash] = useState(false)
  const [confirmReset, setConfirmReset] = useState(false)
  const [selectedCamera, setSelectedCamera] = useState<string | null>(null)
  const cameraOnSinceRef = useRef<number | null>(null)
  const lastFlashAtRef = useRef<number | null>(null)

  const session = state.session
  const camera = state.camera
  const decoderFailed = state.error?.kind === 'decoder'

  /* Hand the view's <video> element to the engine. The engine owns the
   * stream (03 §5); the panel only owns the element. */
  useEffect(() => {
    const video = videoRef.current
    if (video) engine.attachVideo(video)
  }, [engine])

  /* One-second ticker while the camera runs: drives the relative
   * timestamp on the last-frame chip and the no-code hint. */
  useEffect(() => {
    if (camera !== 'on') return
    const timer = window.setInterval(() => setNow(performance.now()), 1000)
    return () => window.clearInterval(timer)
  }, [camera])

  useEffect(() => {
    if (camera === 'on' && cameraOnSinceRef.current === null) {
      cameraOnSinceRef.current = performance.now()
    }
    if (camera === 'off') cameraOnSinceRef.current = null
  }, [camera])

  /* Framing-guide flash for 600 ms when a new frame is accepted (§3.3):
   * the session's last-new-frame timestamp changes exactly then. */
  const lastFrameAt = session?.lastFrameAt ?? null
  useEffect(() => {
    if (lastFrameAt == null) return
    if (lastFlashAtRef.current === lastFrameAt) return
    lastFlashAtRef.current = lastFrameAt
    setFlash(true)
    const timer = window.setTimeout(() => setFlash(false), 600)
    return () => window.clearTimeout(timer)
  }, [lastFrameAt])

  useEffect(() => {
    if (!confirmReset) return
    const timer = window.setTimeout(() => setConfirmReset(false), 3000)
    return () => window.clearTimeout(timer)
  }, [confirmReset])

  const blocks: BlockCell[] = session
    ? session.blocks.map((block) => ({
        received: block.held,
        needed: block.needed,
        complete: block.decoded,
      }))
    : []

  const progressPct = session ? Math.floor(session.progress * 100) : 0
  const missing = session ? missingSummary(session) : null
  const sessionShortId =
    session != null
      ? session.sessionId.toString(16).padStart(8, '0').slice(0, 6)
      : null

  /* "No code in view" hint (§5.1): camera running, nothing decoded at
   * all yet (no session), for more than 3 s. */
  const noCodeHint =
    camera === 'on' &&
    session == null &&
    cameraOnSinceRef.current != null &&
    now - cameraOnSinceRef.current > 3000

  const prompt = state.pendingSessionPrompt

  const recentEvents = state.events.slice(-5).reverse()

  const stats = state.stats
  const statEntries: [string, string][] = [
    ['Sampling', `${stats.samplingFps.toFixed(1)} fps`],
    ['Sampled frames', `${stats.sampledFrames}`],
    ['Decode attempts', `${stats.decodeAttempts}`],
    ['Decoded', `${stats.decodedFrames}`],
    ['Accepted', `${stats.acceptedFrames}`],
    ['Duplicates', `${stats.duplicateFrames}`],
    ['Frames ignored (damaged)', `${stats.crcFailures}`],
    ['Invalid frames', `${stats.invalidFrames}`],
    ['Dropped frames', `${stats.droppedFrames}`],
  ]

  const handleSave = () => {
    if (!session?.result) return
    if (typeof engine.saveFile === 'function') {
      engine.saveFile()
      return
    }
    saveBlob(session.result.blob, session.result.name)
  }

  const handleResetClick = () => {
    if (!confirmReset) {
      setConfirmReset(true)
      return
    }
    setConfirmReset(false)
    engine.reset()
  }

  const showProgressCard =
    session != null &&
    session.meta != null &&
    (session.phase === 'collecting' || session.phase === 'verifying')

  return (
    <div className="panel-inner">
      <h2 id="receive-panel-heading" tabIndex={-1} className="panel-heading">
        Receive
      </h2>

      {/* Assertive completion announcement (04 §6.2). */}
      <div className="sr-only" role="alert">
        {session?.phase === 'complete' ? 'File received and verified' : ''}
      </div>

      <div className="panel-grid receiver-grid">
        {prompt && (
          <section className="prompt-panel receiver-prompt" role="alert">
            <h3>A different file is being sent</h3>
            <p>
              {prompt.fileName ?? 'A different file'}
              {prompt.fileSize != null && ` (${formatBytes(prompt.fileSize)})`}
              {`. Discard the current progress (${progressPct}%) and start it?`}
            </p>
            <div className="button-row">
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => engine.confirmSessionSwitch(true)}
              >
                Switch to new file
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => engine.confirmSessionSwitch(false)}
              >
                Keep current
              </button>
            </div>
          </section>
        )}

        <div className="receiver-view">
          <div className="camera-frame">
            <video
              ref={videoRef}
              className="camera-video"
              playsInline
              muted
              autoPlay
            />
            {camera === 'on' && (
              <>
                <div
                  className={`framing-guide${flash ? ' flash' : ''}`}
                  aria-hidden="true"
                >
                  <span className="guide-corner tl" />
                  <span className="guide-corner tr" />
                  <span className="guide-corner bl" />
                  <span className="guide-corner br" />
                </div>
                {noCodeHint && (
                  <p className="viewport-chip">
                    Point the camera at the code on the other device
                  </p>
                )}
                {state.torchSupported && (
                  <button
                    type="button"
                    className="torch-btn"
                    aria-pressed={state.torchOn}
                    onClick={() =>
                      void engine.setTorch(!state.torchOn).catch(() => undefined)
                    }
                  >
                    Torch
                  </button>
                )}
              </>
            )}
            {camera === 'off' && !decoderFailed && (
              <div className="camera-placeholder">
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => void engine.startCamera().catch(() => undefined)}
                >
                  Start camera
                </button>
              </div>
            )}
            {camera === 'starting' && (
              <div className="camera-placeholder">
                <span className="spinner" aria-hidden="true" />
                <span>Starting camera…</span>
              </div>
            )}
            {decoderFailed && (
              <div className="camera-overlay-panel" role="alert">
                <h3>The code decoder could not be loaded</h3>
                <p>
                  Reload the page to try again. Receiving is not possible until
                  the decoder loads.
                </p>
                <button
                  type="button"
                  className="btn"
                  onClick={() => window.location.reload()}
                >
                  Reload
                </button>
              </div>
            )}
            {!decoderFailed && camera === 'denied' && (
              <div className="camera-overlay-panel" role="alert">
                <h3>Camera access was blocked</h3>
                <p>
                  Allow camera access for this site in your browser settings,
                  then try again. The camera only works on HTTPS or localhost
                  pages.
                </p>
                <button
                  type="button"
                  className="btn"
                  onClick={() => void engine.startCamera().catch(() => undefined)}
                >
                  Try again
                </button>
              </div>
            )}
            {!decoderFailed && (camera === 'absent' || camera === 'error') && (
              <div className="camera-overlay-panel" role="alert">
                <h3>Camera is unavailable</h3>
                <p>
                  Another app may be using the camera, or this device has no
                  rear camera.
                </p>
                <button
                  type="button"
                  className="btn"
                  onClick={() => void engine.startCamera().catch(() => undefined)}
                >
                  Try again
                </button>
              </div>
            )}
          </div>

          <div className="button-row camera-controls">
            {camera === 'on' || camera === 'starting' ? (
              <button
                type="button"
                className="btn"
                onClick={() => engine.stopCamera()}
              >
                Stop camera
              </button>
            ) : (
              <button
                type="button"
                className="btn"
                onClick={() => void engine.startCamera().catch(() => undefined)}
              >
                Start camera
              </button>
            )}
            {state.cameras.length > 1 && (
              <label className="camera-select">
                <span className="sr-only">Camera</span>
                <select
                  value={selectedCamera ?? state.cameras[0].deviceId}
                  onChange={(e) => {
                    setSelectedCamera(e.target.value)
                    void engine.selectCamera(e.target.value).catch(() => undefined)
                  }}
                >
                  {state.cameras.map((c) => (
                    <option key={c.deviceId} value={c.deviceId}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>

          {state.cameraNotice && <p className="notice">{state.cameraNotice}</p>}

          {camera === 'on' && (
            <p className="last-frame-chip">{lastFrameText(state.lastFrame, now)}</p>
          )}
        </div>

        <section className="card receiver-session" aria-label="Session">
          {session && session.meta ? (
            <>
              <h3 className="card-title">Receiving {session.meta.fileName}</h3>
              <dl className="summary-table">
                <div>
                  <dt>File name</dt>
                  <dd>{session.meta.fileName}</dd>
                </div>
                <div>
                  <dt>Size</dt>
                  <dd>
                    {formatBytes(session.meta.fileSize)} (
                    {session.meta.fileSize.toLocaleString()} bytes)
                  </dd>
                </div>
                <div>
                  <dt>Profile</dt>
                  <dd>
                    K {session.meta.k} · M {session.meta.m} ·{' '}
                    {session.blockCount ?? session.meta.blockCount} blocks
                  </dd>
                </div>
                <div>
                  <dt>Session</dt>
                  <dd className="mono">{sessionShortId}</dd>
                </div>
              </dl>
              {session.phase === 'collecting' &&
                (session.framesHeld > 0 || session.blocksDone > 0) && (
                  <button
                    type="button"
                    className="btn"
                    onClick={handleResetClick}
                  >
                    {confirmReset
                      ? `Discard ${session.framesHeld} frames?`
                      : 'Reset session'}
                  </button>
                )}
            </>
          ) : session && session.framesHeld > 0 ? (
            <p>Receiving frames — waiting for transfer information…</p>
          ) : (
            <p>Waiting for the sender's first frame…</p>
          )}
        </section>

        <div className="receiver-progress">
          {session?.phase === 'complete' && session.result && (
            <section className="completion-panel" aria-label="Complete">
              <h3 className="completion-title">✓ Received and verified</h3>
              <p>
                {session.result.name} · {formatBytes(session.result.size)}
              </p>
              <p>
                <span className="verified-badge">SHA-256 verified</span>
              </p>
              <div className="button-row">
                <button type="button" className="btn btn-primary" onClick={handleSave}>
                  Save file
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => engine.reset()}
                >
                  Receive another
                </button>
              </div>
              {camera === 'off' && (
                <p className="hint">Camera stopped — file complete.</p>
              )}
            </section>
          )}

          {session?.phase === 'hash-mismatch' && (
            <section className="error-panel" role="alert" aria-label="Checksum mismatch">
              <h3>Checksum mismatch</h3>
              <p>
                The received data
                {state.mismatchFileName ? ` for ${state.mismatchFileName}` : ''}{' '}
                does not match the sender's checksum. Nothing was saved. Try
                again with better light and a shorter distance.
              </p>
              <button type="button" className="btn" onClick={() => engine.reset()}>
                Start over
              </button>
            </section>
          )}

          {showProgressCard && session && (
            <section className="card" aria-label="Progress">
              <div className="progress-head" aria-live="polite">
                <span>
                  {progressPct}% · {formatBytes(session.reconstructedBytes)} of{' '}
                  {formatBytes(session.meta?.fileSize ?? 0)}
                </span>
                <span>
                  Blocks complete: {session.blocksDone} of{' '}
                  {session.blockCount ?? blocks.length}
                </span>
              </div>
              <div
                className="progress-track"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={progressPct}
                aria-label="File reconstructed"
              >
                <div className="progress-fill" style={{ width: `${progressPct}%` }} />
              </div>
              <BlockGrid blocks={blocks} />
              {session.phase === 'verifying' ? (
                <p className="hint">Verifying…</p>
              ) : session.framesNeeded != null && session.framesNeeded > 0 ? (
                <p className="hint">
                  {session.etaSeconds != null
                    ? `Needs ≈ ${session.framesNeeded} more frames · about ${formatDuration(session.etaSeconds)} at the current rate`
                    : `Needs ≈ ${session.framesNeeded} more frames · estimating time…`}
                </p>
              ) : null}
              {missing && <p className="hint">{missing}</p>}
              {state.noFramesHint && (
                <p className="hint">
                  No frames for a while — check the sender is still transmitting.
                </p>
              )}
            </section>
          )}
        </div>

        <div className="receiver-log">
          {recentEvents.length > 0 && (
            <ol className="event-log" aria-label="Event log">
              {recentEvents.map((event, i) => (
                <li key={`${event.at}-${i}`}>{event.message}</li>
              ))}
            </ol>
          )}
          <details className="diagnostics">
            <summary>Diagnostics</summary>
            <dl className="summary-table">
              {statEntries.map(([label, value]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
          </details>
        </div>
      </div>
    </div>
  )
}
