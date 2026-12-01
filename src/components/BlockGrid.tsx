import { useEffect, useRef, useState } from 'react'

/** Per-block progress as the grid needs it (04-ui-design.md §5.3). */
export interface BlockCell {
  /** Distinct real frames held for this block. */
  received: number
  /** Frames that complete the block (K_b — K, or K′ for the last block). */
  needed: number
  /** True once the block has been reconstructed. */
  complete: boolean
}

interface BlockGridProps {
  blocks: BlockCell[]
}

/**
 * The receiver per-block grid of 04-ui-design.md §5.3: one cell per RS
 * block, complete / partial / missing. It is a picture of the transfer,
 * not a control — the container is `aria-hidden` and the text summary
 * rendered beside it by the receiver panel carries the information.
 * The received count is shown as tiny text inside a cell only when the
 * cell is at least 28 px wide.
 */
export default function BlockGrid({ blocks }: BlockGridProps) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const [cellPx, setCellPx] = useState(0)

  useEffect(() => {
    const wrap = wrapRef.current
    if (!wrap) return
    const measure = () => {
      const width = wrap.clientWidth
      if (width <= 0) return
      // Mirrors the CSS: repeat(auto-fill, minmax(26px, 1fr)), gap 4px.
      const columns = Math.max(1, Math.floor((width + 4) / 30))
      setCellPx((width - (columns - 1) * 4) / columns)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(wrap)
    return () => observer.disconnect()
  }, [])

  const showCounts = cellPx >= 28

  return (
    <div className="block-grid" ref={wrapRef} aria-hidden="true">
      {blocks.map((block, index) => {
        if (block.complete) {
          return (
            <div key={index} className="block-cell complete" title={`Block ${index}`}>
              {showCounts ? `${block.needed}/${block.needed}` : null}
            </div>
          )
        }
        if (block.received > 0) {
          const pct =
            block.needed > 0
              ? Math.min(100, Math.round((block.received / block.needed) * 100))
              : 0
          return (
            <div
              key={index}
              className="block-cell partial"
              title={`Block ${index}`}
              style={{
                background: `linear-gradient(to top, var(--warn) ${pct}%, var(--surface-2) ${pct}%)`,
              }}
            >
              {showCounts ? `${block.received}/${block.needed}` : null}
            </div>
          )
        }
        return (
          <div key={index} className="block-cell missing" title={`Block ${index}`}>
            {showCounts ? `0/${block.needed}` : null}
          </div>
        )
      })}
    </div>
  )
}
