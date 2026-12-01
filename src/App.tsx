import { useEffect, useRef, useState } from 'react'
import { SenderEngine } from './engines/senderEngine'
import { ReceiverEngine } from './engines/receiverEngine'
import type { SessionState } from './engines/receiverEngine'
import SenderPanel from './components/SenderPanel'
import ReceiverPanel from './components/ReceiverPanel'
import { useEngineState } from './components/useEngineState'

type Mode = 'send' | 'receive'

const MODES: Mode[] = ['send', 'receive']

/** Background-receiving percentage for the header badge, from the
 *  session's reconstructed-bytes progress (01 §8.5 accounting). */
function receivingPercent(session: SessionState | null): number | null {
  if (!session || session.phase === 'complete' || session.phase === 'hash-mismatch') {
    return null
  }
  return Math.floor(session.progress * 100)
}

/**
 * App shell (04-ui-design.md §2). Owns one SenderEngine and one
 * ReceiverEngine for the whole page lifetime; both panels stay mounted
 * and are toggled by visibility, so switching modes never destroys a
 * transfer, a receive session, or the camera stream.
 */
export default function App() {
  const [engines] = useState(() => ({
    sender: new SenderEngine(),
    receiver: new ReceiverEngine(),
  }))
  const [mode, setMode] = useState<Mode>('send')

  const senderState = useEngineState(engines.sender)
  const receiverState = useEngineState(engines.receiver)

  const tabRefs = useRef<Record<Mode, HTMLButtonElement | null>>({
    send: null,
    receive: null,
  })
  const panelRefs = useRef<Record<Mode, HTMLElement | null>>({
    send: null,
    receive: null,
  })
  const scrollTops = useRef<Record<Mode, number>>({ send: 0, receive: 0 })
  const keyboardSwitch = useRef(false)

  /* Per-panel scroll preservation + focus-to-heading on keyboard
   * switches only (04 §6.1). */
  useEffect(() => {
    const panel = panelRefs.current[mode]
    if (panel) {
      panel.scrollTop = scrollTops.current[mode]
    }
    if (keyboardSwitch.current) {
      keyboardSwitch.current = false
      document
        .getElementById(
          mode === 'send' ? 'send-panel-heading' : 'receive-panel-heading',
        )
        ?.focus({ preventScroll: true })
    }
  }, [mode])

  const switchMode = (next: Mode, viaKeyboard: boolean) => {
    if (next === mode) return
    const current = panelRefs.current[mode]
    if (current) scrollTops.current[mode] = current.scrollTop
    keyboardSwitch.current = viaKeyboard
    setMode(next)
  }

  const onTabKeyDown = (e: React.KeyboardEvent) => {
    const index = MODES.indexOf(mode)
    let next: Mode | null = null
    if (e.key === 'ArrowRight') next = MODES[(index + 1) % MODES.length]
    else if (e.key === 'ArrowLeft') {
      next = MODES[(index - 1 + MODES.length) % MODES.length]
    } else if (e.key === 'Home') next = MODES[0]
    else if (e.key === 'End') next = MODES[MODES.length - 1]
    if (next) {
      e.preventDefault()
      switchMode(next, true)
      tabRefs.current[next]?.focus()
    }
  }

  /* Header badges (04 §2.1, §5.1): the camera indicator whenever the
   * stream is live, and the background side's activity when the user
   * is looking at the other panel. */
  const cameraLive =
    receiverState.camera === 'on' || receiverState.camera === 'starting'
  const receivingPct = receivingPercent(receiverState.session)
  const senderActive =
    senderState.state === 'sending' || senderState.state === 'paused'

  return (
    <div className="app">
      <header className="app-header">
        <div className="header-row">
          <h1 className="app-title">Camera File Transfer</h1>
          <span className="badge">No network needed</span>
          {cameraLive && <span className="badge badge-camera">Camera on</span>}
          {mode === 'send' && receivingPct != null && (
            <span className="badge">Receiving in background — {receivingPct}%</span>
          )}
          {mode === 'receive' && senderActive && (
            <span className="badge">
              Sending in background — cycle {senderState.cycle + 1}
            </span>
          )}
        </div>
        <div
          className="tablist"
          role="tablist"
          aria-label="Mode"
          onKeyDown={onTabKeyDown}
        >
          <button
            type="button"
            role="tab"
            id="tab-send"
            aria-selected={mode === 'send'}
            aria-controls="panel-send"
            tabIndex={mode === 'send' ? 0 : -1}
            ref={(el) => {
              tabRefs.current.send = el
            }}
            className={`tab${mode === 'send' ? ' active' : ''}`}
            onClick={() => switchMode('send', false)}
          >
            Send
          </button>
          <button
            type="button"
            role="tab"
            id="tab-receive"
            aria-selected={mode === 'receive'}
            aria-controls="panel-receive"
            tabIndex={mode === 'receive' ? 0 : -1}
            ref={(el) => {
              tabRefs.current.receive = el
            }}
            className={`tab${mode === 'receive' ? ' active' : ''}`}
            onClick={() => switchMode('receive', false)}
          >
            Receive
          </button>
        </div>
      </header>

      <main className="panels">
        <section
          id="panel-send"
          role="tabpanel"
          aria-labelledby="tab-send"
          className="panel"
          hidden={mode !== 'send'}
          ref={(el) => {
            panelRefs.current.send = el
          }}
        >
          <SenderPanel engine={engines.sender} />
        </section>
        <section
          id="panel-receive"
          role="tabpanel"
          aria-labelledby="tab-receive"
          className="panel"
          hidden={mode !== 'receive'}
          ref={(el) => {
            panelRefs.current.receive = el
          }}
        >
          <ReceiverPanel engine={engines.receiver} />
        </section>
      </main>

      <footer className="app-footer">
        <span>
          Files move as a stream of on-screen codes, captured by a camera — no
          network, no cables, no pairing.
        </span>{' '}
        <a
          href="https://github.com/ryogrid/camera-file-bin#readme"
          target="_blank"
          rel="noreferrer"
        >
          README
        </a>
      </footer>
    </div>
  )
}
