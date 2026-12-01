import { useEffect, useState } from 'react'

/** The snapshot contract every engine exposes (02 §1, 03 §1). */
export interface EngineLike<S> {
  getState(): S
  subscribe(fn: (s: S) => void): () => void
}

/**
 * Subscribe a view to an engine's snapshots. The engine is the single
 * source of truth; the view holds no transfer state of its own
 * (04-ui-design.md §2.2).
 */
export function useEngineState<S>(engine: EngineLike<S>): S {
  const [state, setState] = useState<S>(() => engine.getState())
  useEffect(() => {
    setState(engine.getState())
    return engine.subscribe(setState)
  }, [engine])
  return state
}
