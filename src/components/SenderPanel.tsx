import { useEffect, useMemo, useState } from 'react'
import type { SenderEngine, SenderState } from '../engines/senderEngine'
import { buildBlockPlan } from '../engines/schedule'
import { PROFILES, type ProfileId } from '../protocol/format'
import {
  CARRIER_INFOS,
  listAvailableCarriers,
  type CarrierInfo,
} from '../carrier/carrier'
import CodeStage, { type CodeRenderable } from './CodeStage'
import { useEngineState } from './useEngineState'
import { formatBytes, formatDuration } from './format'

const PROFILE_ORDER: ProfileId[] = ['reliable', 'balanced', 'fast']

/** Profile card copy (04-ui-design.md §4.3): plain-language line plus
 *  the trade-off numbers. Payload/fps figures come from the shared
 *  profile table, never from UI-side constants. */
const PROFILE_LINES: Record<ProfileId, { name: string; line: string; trade: string }> = {
  reliable: {
    name: 'Reliable',
    line: 'Slowest, hardest to lose frames. For bright rooms, small screens, or a shaky camera.',
    trade: 'Small frames, most parity: any 16 of 24 frames per block.',
  },
  balanced: {
    name: 'Balanced',
    line: 'Good default for most transfers.',
    trade: 'Medium frames: any 32 of 40 frames per block.',
  },
  fast: {
    name: 'Fast',
    line: 'Fastest. Needs a large, bright screen and a steady camera at close range.',
    trade: 'Large frames, least parity: any 32 of 36 frames per block.',
  },
}

function senderErrorText(state: SenderState): string | null {
  if (!state.error) return null
  if (state.error.message) return state.error.message
  if (state.error.kind === 'file-too-large') {
    return 'This file is too large to send (limit 64 MB).'
  }
  return 'The file could not be read. Try loading it again.'
}

interface SenderPanelProps {
  engine: SenderEngine
}

export default function SenderPanel({ engine }: SenderPanelProps) {
  const state = useEngineState(engine)
  const [dragOver, setDragOver] = useState(false)
  const [hintDismissedFor, setHintDismissedFor] = useState<string | null>(null)
  const [renderable, setRenderable] = useState<CodeRenderable | null>(null)
  const [carrierInfos, setCarrierInfos] = useState<CarrierInfo[]>(() =>
    CARRIER_INFOS.filter((info) => info.id !== 'grid' && info.id !== 'grid-color'),
  )

  /* The Code-type setting lists only carriers the build actually
   * ships (04 §4.3.1): Grid drops out if its module fails to load. */
  useEffect(() => {
    let cancelled = false
    listAvailableCarriers()
      .then((infos) => {
        if (!cancelled) setCarrierInfos(infos)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])

  /* The stage shows the engine's current frame (META preview while
   * ready/stopped). While the next frame's encoding is still
   * resolving, the previous renderable stays up — a frame held one
   * extra slot is safe by protocol (02 §5.3). */
  useEffect(() => {
    const frame = engine.getCurrentFrame()
    if (!frame) {
      setRenderable(null)
    } else if (frame.renderable) {
      setRenderable(frame.renderable)
    }
  }, [engine, state])

  const status = state.state
  const sending = status === 'sending'
  const paused = status === 'paused'
  const running = sending || paused
  const intakeEnabled = status === 'idle' || status === 'ready' || status === 'stopped'
  const settingsEnabled = intakeEnabled
  const hasFile = state.fileName !== null

  /* Total unique DATA frames, from the same pure plan function the
   * engine plans with (04 §4.2: engine-computed, read from the plan —
   * never recomputed from UI-side arithmetic of a different kind). */
  const dataFrames = useMemo(() => {
    if (!hasFile) return null
    const profile = PROFILES[state.profileId]
    return buildBlockPlan(
      state.fileSize,
      profile.payloadSize,
      profile.k,
      profile.m,
      profile.fps,
    ).chunkCount
  }, [hasFile, state.fileSize, state.profileId])

  const currentCycle = state.cycle + 1
  const currentFrame = state.positionInCycle + 1

  const fileKey = hasFile ? `${state.fileName}:${state.fileSize}` : null
  const showBrightnessHint = running && fileKey !== null && hintDismissedFor !== fileKey

  const errorText = senderErrorText(state)

  const loadFile = (file: File | undefined) => {
    if (!file || !intakeEnabled) return
    void engine.loadFile(file).catch(() => undefined)
  }

  const statusText = sending
    ? `Transmitting — cycle ${currentCycle}, frame ${currentFrame} of ${state.cycleLength}, ${state.measuredFps.toFixed(1)} fps`
    : paused
      ? `Paused — cycle ${currentCycle}, frame ${currentFrame} of ${state.cycleLength}`
      : status === 'preparing'
        ? `Preparing — ${Math.round(state.prepareProgress * 100)}%`
        : null

  return (
    <div className="panel-inner">
      <h2 id="send-panel-heading" tabIndex={-1} className="panel-heading">
        Send
      </h2>
      <div className="panel-grid sender-grid">
        <div className="sender-intake">
          <div
            className={`drop-zone${dragOver ? ' over' : ''}${intakeEnabled ? '' : ' disabled'}`}
            onDragOver={(e) => {
              e.preventDefault()
              if (intakeEnabled) setDragOver(true)
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault()
              setDragOver(false)
              loadFile(e.dataTransfer.files?.[0])
            }}
          >
            {intakeEnabled ? (
              <>
                <span>{dragOver ? 'Drop to load the file' : 'Drop a file here, or'}</span>{' '}
                <label className="btn file-browse-btn">
                  Browse…
                  <input
                    type="file"
                    hidden
                    onChange={(e) => {
                      loadFile(e.target.files?.[0])
                      e.target.value = ''
                    }}
                  />
                </label>
              </>
            ) : (
              <span>Stop the current transfer to load a different file.</span>
            )}
          </div>
          {errorText && (
            <p className="intake-error" role="alert">
              {errorText}
            </p>
          )}
          {status === 'preparing' && (
            <div
              className="progress-track"
              role="progressbar"
              aria-label="Preparing file"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(state.prepareProgress * 100)}
            >
              <div
                className="progress-fill"
                style={{ width: `${Math.round(state.prepareProgress * 100)}%` }}
              />
            </div>
          )}
        </div>

        {hasFile && (
          <section className="card sender-summary" aria-label="File summary">
            <dl className="summary-table">
              <div>
                <dt>File name</dt>
                <dd>{state.fileName}</dd>
              </div>
              <div>
                <dt>Size</dt>
                <dd>
                  {formatBytes(state.fileSize)} ({state.fileSize.toLocaleString()}{' '}
                  bytes)
                </dd>
              </div>
              <div>
                <dt>Profile in effect</dt>
                <dd>{PROFILE_LINES[state.profileId].name}</dd>
              </div>
              {dataFrames != null && (
                <div>
                  <dt>Data frames</dt>
                  <dd>{dataFrames.toLocaleString()}</dd>
                </div>
              )}
              <div>
                <dt>Total frames per cycle</dt>
                <dd>{state.cycleLength.toLocaleString()}</dd>
              </div>
              <div>
                <dt>Blocks</dt>
                <dd>{state.blockCount.toLocaleString()}</dd>
              </div>
              <div>
                <dt>Estimated cycle time</dt>
                <dd>≈ {formatDuration(state.estimatedCycleSeconds)} per full cycle</dd>
              </div>
            </dl>
            {state.fileSize === 0 && (
              <p className="hint">Empty file — the transfer sends its metadata only.</p>
            )}
            {!running && status !== 'preparing' && (
              <button
                type="button"
                className="btn"
                onClick={() => engine.removeFile()}
              >
                Remove file
              </button>
            )}
          </section>
        )}

        <div className="sender-settings">
          <fieldset className="radio-fieldset" disabled={!settingsEnabled}>
            <legend>Profile</legend>
            <div className="radio-cards" role="radiogroup" aria-label="Profile">
              {PROFILE_ORDER.map((id) => {
                const profile = PROFILES[id]
                /* Grid Color × Fast exclusion (04 §4.3.1): with
                 * Grid Color active the Fast card is disabled, with
                 * the deck's reason inline (profile.disabled.color). */
                const disabledByColor =
                  id === 'fast' && state.carrierId === 'grid-color'
                return (
                  <label key={id} className="radio-card">
                    <input
                      type="radio"
                      name="profile"
                      value={id}
                      checked={state.profileId === id}
                      disabled={disabledByColor}
                      onChange={() => engine.setProfile(id)}
                    />
                    <span className="radio-card-text">
                      <span className="radio-card-title">{PROFILE_LINES[id].name}</span>
                      <span>{PROFILE_LINES[id].line}</span>
                      <span className="radio-card-trade">{PROFILE_LINES[id].trade}</span>
                      <span className="radio-card-trade">
                        {formatBytes(profile.payloadSize)} per frame · {profile.fps}{' '}
                        fps
                      </span>
                      {disabledByColor && (
                        <span className="radio-card-trade">
                          Not available with Grid Color — it carries the Reliable
                          and Balanced frame sizes only.
                        </span>
                      )}
                    </span>
                  </label>
                )
              })}
            </div>
          </fieldset>

          {carrierInfos.length > 1 && (
            <fieldset className="radio-fieldset" disabled={!settingsEnabled}>
              <legend>Code type</legend>
              <div className="radio-cards" role="radiogroup" aria-label="Code type">
                {carrierInfos.map((info) => {
                  /* Grid Color × Fast exclusion (04 §4.3.1): with
                   * Fast active the Grid Color option is disabled,
                   * with the deck's reason inline
                   * (carrier.disabled.fast). */
                  const disabledByFast =
                    info.id === 'grid-color' && state.profileId === 'fast'
                  return (
                    <label key={info.id} className="radio-card">
                      <input
                        type="radio"
                        name="carrier"
                        value={info.id}
                        checked={state.carrierId === info.id}
                        disabled={disabledByFast}
                        onChange={() => engine.setCarrier(info.id)}
                      />
                      <span className="radio-card-text">
                        <span className="radio-card-title">{info.label}</span>
                        {disabledByFast && (
                          <span className="radio-card-trade">
                            Not available with the Fast profile — Grid Color has
                            no symbol for a Fast frame.
                          </span>
                        )}
                        {info.id === 'grid-color' && (
                          <span className="radio-card-trade">
                            Colour conditions decide: night shift / blue-light
                            filters or tinted lighting can make this slower than
                            plain Grid.
                          </span>
                        )}
                      </span>
                    </label>
                  )
                })}
              </div>
            </fieldset>
          )}
        </div>

        <div className="sender-stage">
          <CodeStage renderable={renderable} />
          {hasFile && state.cycleLength > 0 && (
            <p className="frame-readout">
              Cycle {currentCycle} · Frame {currentFrame} of {state.cycleLength}
              {state.currentFrameKind !== 'data'
                ? ` · ${state.currentFrameKind.toUpperCase()}`
                : ''}
              {state.blockCount > 0
                ? ` · Block ${Math.min(state.currentBlock + 1, state.blockCount)} of ${state.blockCount}`
                : ''}
            </p>
          )}
          {running && (
            <p className="hint">
              The receiver may need more than one full cycle. Keep cycling until the
              receiver reports completion.
            </p>
          )}
        </div>

        <div className="sender-controls">
          <div className="action-bar">
            <button
              type="button"
              className="btn btn-primary"
              disabled={!hasFile || running || status === 'preparing'}
              onClick={() => engine.start()}
            >
              Start
            </button>
            <button
              type="button"
              className="btn"
              disabled={!sending}
              onClick={() => engine.pause()}
            >
              Pause
            </button>
            <button
              type="button"
              className="btn"
              disabled={!paused}
              onClick={() => engine.resume()}
            >
              Resume
            </button>
            <button
              type="button"
              className="btn"
              disabled={!running}
              onClick={() => engine.stop()}
            >
              Stop
            </button>
          </div>
          {hasFile && (
            <p className="hint">
              {state.fps} fps · {Math.round(1000 / state.fps)} ms per frame
            </p>
          )}
        </div>

        <div className="sender-status">
          <p className="status-line" aria-live="polite">
            {statusText ?? ''}
          </p>
          {state.notice && <p className="notice">{state.notice}</p>}
          {showBrightnessHint && (
            <p className="hint hint-dismissible">
              <span>
                Tip: raise screen brightness and turn off night shift on this
                device — the camera reads the code more reliably.
              </span>{' '}
              <button
                type="button"
                className="btn btn-small"
                onClick={() => setHintDismissedFor(fileKey)}
              >
                Dismiss
              </button>
            </p>
          )}
        </div>
      </div>
    </div>
  )
}
