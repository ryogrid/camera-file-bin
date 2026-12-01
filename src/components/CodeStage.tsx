import { useEffect, useRef, useState } from 'react'

/**
 * The drawable form of one frame, as produced by a carrier encoder
 * (02-sender-design.md §5.1). The carrier's own draw routine paints it;
 * `modules` counts modules across **including** the quiet zone, which
 * is what integer module scaling needs.
 */
export interface CodeRenderable {
  draw(ctx: CanvasRenderingContext2D, sizePx: number): void
  modules: number
  carrierId?: string
}

interface CodeStageProps {
  renderable: CodeRenderable | null
}

/**
 * Canvas renderer for the code stage (04-ui-design.md §3.2): a pure
 * white tile centred on a black stage, drawn at an integer module
 * scale so modules are hard-edged squares, with a fullscreen button
 * that requests fullscreen on the stage element only. Nothing overlays
 * the tile; the button sits in the black surround below it.
 */
export default function CodeStage({ renderable }: CodeStageProps) {
  const stageRef = useRef<HTMLDivElement>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  /* Painted module pitch in device px, from the latest draw (05 R6):
   * below 4 px/module the sender warns inline instead of silently
   * rendering mush. Null while no frame is on the stage. */
  const [pxPerModule, setPxPerModule] = useState<number | null>(null)
  const [fullscreenSupported] = useState(
    () =>
      typeof document !== 'undefined' &&
      typeof document.documentElement.requestFullscreen === 'function',
  )

  useEffect(() => {
    const box = boxRef.current
    const canvas = canvasRef.current
    if (!box || !canvas) return

    const draw = () => {
      const rect = box.getBoundingClientRect()
      const cssSize = Math.floor(Math.min(rect.width, rect.height))
      if (cssSize <= 0) return
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      const dpr = Math.min(window.devicePixelRatio || 1, 2)

      if (!renderable) {
        setPxPerModule((prev) => (prev === null ? prev : null))
        // No frame yet: hold the stage geometry with an empty white tile.
        const dev = Math.max(1, Math.floor(cssSize * dpr))
        canvas.width = dev
        canvas.height = dev
        canvas.style.width = `${dev / dpr}px`
        canvas.style.height = `${dev / dpr}px`
        ctx.fillStyle = '#ffffff'
        ctx.fillRect(0, 0, dev, dev)
        return
      }

      // Integer module scale in device pixels: every module is a whole
      // number of device pixels, centred in the available square.
      const modules = Math.max(1, renderable.modules)
      const scale = Math.max(1, Math.floor((cssSize * dpr) / modules))
      setPxPerModule((prev) => (prev === scale ? prev : scale))
      const devSize = modules * scale
      canvas.width = devSize
      canvas.height = devSize
      canvas.style.width = `${devSize / dpr}px`
      canvas.style.height = `${devSize / dpr}px`
      ctx.imageSmoothingEnabled = false
      renderable.draw(ctx, devSize)
    }

    draw()
    const observer = new ResizeObserver(draw)
    observer.observe(box)
    return () => observer.disconnect()
  }, [renderable])

  const toggleFullscreen = () => {
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined)
    } else {
      stageRef.current?.requestFullscreen().catch(() => undefined)
    }
  }

  return (
    <div className="code-stage" ref={stageRef}>
      <div className="code-stage-box" ref={boxRef}>
        <canvas ref={canvasRef} className="code-stage-canvas" aria-hidden="true" />
      </div>
      {renderable && pxPerModule !== null && pxPerModule < 4 && (
        <p className="stage-warning" role="note">
          Modules are small at this size — a larger screen or a more robust
          profile (Balanced or Reliable) will scan better.
        </p>
      )}
      {fullscreenSupported && (
        <div className="code-stage-bar">
          <button type="button" className="btn btn-stage" onClick={toggleFullscreen}>
            Fullscreen
          </button>
        </div>
      )}
    </div>
  )
}
