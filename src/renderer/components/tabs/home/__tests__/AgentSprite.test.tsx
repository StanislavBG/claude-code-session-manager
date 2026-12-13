// @vitest-environment jsdom
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentSprite } from '../AgentSprite'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let container: HTMLDivElement
let root: Root | null = null
function render(el: React.ReactElement) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root!.render(el))
  return container
}
afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
  container?.remove()
  vi.restoreAllMocks()
})

describe('AgentSprite', () => {
  it('shows the slot tag when slot is set', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    const c = render(<AgentSprite agentType="dev-lead" slot={1} />)
    expect(c.querySelector('[data-testid="agent-sprite"]')).toBeTruthy()
    expect(c.querySelector('[data-testid="agent-sprite-canvas"]')).toBeTruthy()
    expect(c.textContent).toContain('Slot 1')
  })
  it('hides the slot tag when slot is null', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    const c = render(<AgentSprite agentType="dev-lead" slot={null} />)
    expect(c.textContent).not.toContain('Slot')
  })
  it('renders tile and tag without throwing when getContext returns null', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    const c = render(<AgentSprite agentType="architect" slot={2} />)
    expect(c.querySelector('[data-testid="agent-sprite"]')).toBeTruthy()
    expect(c.textContent).toContain('Slot 2')
  })
  it('draws once with smoothing off and no rAF loop', () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame')
    const ctx = { imageSmoothingEnabled: true, clearRect: vi.fn(), drawImage: vi.fn(), fillRect: vi.fn(), fillStyle: '', beginPath: vi.fn(), ellipse: vi.fn(), fill: vi.fn() }
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as never)
    render(<AgentSprite agentType="architect" slot={null} />)
    expect(ctx.drawImage).not.toHaveBeenCalled()
    expect(ctx.fillRect).toHaveBeenCalled()
    expect(ctx.ellipse).toHaveBeenCalledWith(6 * 4, 13.6 * 4, 4.5 * 4, 0.6 * 4, 0, 0, Math.PI * 2)
    expect(ctx.fill.mock.invocationCallOrder[0]).toBeLessThan(ctx.fillRect.mock.invocationCallOrder[0])
    expect(ctx.fillRect.mock.calls.length).toBeLessThanOrEqual(12 * 14)
    expect(ctx.imageSmoothingEnabled).toBe(false)
    expect(raf).not.toHaveBeenCalled()
  })
  it('sizes the canvas 48×56 CSS px', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    const c = render(<AgentSprite agentType="dev-lead" slot={null} />)
    const cv = c.querySelector('[data-testid="agent-sprite-canvas"]') as HTMLCanvasElement
    expect(cv.style.width).toBe('48px')
    expect(cv.style.height).toBe('56px')
  })
})
