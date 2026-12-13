import { useEffect, useRef } from 'react'
import { drawHoodedCharacter, HOODED_GRID, paletteForAgentType } from '../../../lib/guildSprites'

const SCALE = 4
const CHAR_W = HOODED_GRID[0].length * SCALE // 48 CSS px
const CHAR_H = HOODED_GRID.length * SCALE // 56 CSS px
const CHECKER =
  'repeating-conic-gradient(#e6f2dc 0% 25%, #d7eac8 0% 50%) 0 0 / 16px 16px'

/** One agent's pixel character on a light-green checker tile. Draws once; never animates. */
export function AgentSprite({ agentType, slot }: { agentType: string; slot: number | null }) {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const canvas = ref.current
    if (!canvas) return
    const dpr = Math.max(1, Math.round(window.devicePixelRatio || 1))
    canvas.width = CHAR_W * dpr
    canvas.height = CHAR_H * dpr
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.imageSmoothingEnabled = false
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    const u = SCALE * dpr
    ctx.fillStyle = 'rgba(30,50,20,0.25)'
    ctx.beginPath()
    ctx.ellipse(6 * u, 13.6 * u, 4.5 * u, 0.6 * u, 0, 0, Math.PI * 2)
    ctx.fill()
    drawHoodedCharacter(ctx, 0, 0, SCALE * dpr, paletteForAgentType(agentType))
  }, [agentType])
  return (
    <div
      data-testid="agent-sprite"
      className="relative flex h-24 w-full items-center justify-center overflow-hidden rounded-md"
      style={{ background: CHECKER }}
    >
      {slot != null && (
        <span className="absolute left-2 top-2 rounded bg-white/80 px-1.5 py-0.5 text-[10px] font-medium text-emerald-900">
          Slot {slot}
        </span>
      )}
      <canvas
        ref={ref}
        data-testid="agent-sprite-canvas"
        width={CHAR_W}
        height={CHAR_H}
        style={{ width: CHAR_W, height: CHAR_H, imageRendering: 'pixelated' }}
      />
    </div>
  )
}
