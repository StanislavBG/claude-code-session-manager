// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { ContextStructure } from '../ContextStructure'
import type { AgentContext } from '../../../../lib/agentContextLayers'

let root: Root | null = null
let host: HTMLDivElement | null = null
afterEach(() => { act(() => root?.unmount()); host?.remove() })

const model = (over: Partial<AgentContext> = {}): AgentContext => ({
  totalTokens: 12000, measuredAt: 'x', remainderTokens: 8000, errors: [],
  layers: [
    { key: 'anthropic', label: 'Anthropic', note: 'n', rows: [{ key: 'a', name: 'Claude Code', detail: 'd', tokens: 8000, warning: null, open: null }] },
    { key: 'system', label: 'Your system', note: 'n', rows: [{ key: 'sys-mcp', name: 'MCP servers', detail: '2', tokens: 3000, warning: '1 not connecting', open: { face: 'home', tab: 'mcp' } }] },
    { key: 'project', label: 'Project', note: 'n', rows: [{ key: 'p', name: 'CLAUDE.md', detail: 'd', tokens: 1000, warning: null, open: null }] },
  ],
  ...over,
})
function render(m: AgentContext, props: { agentName?: string; onOpen?: (o: any) => void } = {}) {
  host = document.createElement('div'); document.body.appendChild(host)
  root = createRoot(host)
  act(() => { root!.render(<ContextStructure model={m} onOpen={props.onOpen ?? (() => {})} agentName={props.agentName} />) })
  return host
}

describe('ContextStructure', () => {
  it('shows total, bar, text parts, layers and rows', () => {
    const h = render(model())
    expect(h.querySelector('[data-testid="context-structure"]')).toBeTruthy()
    expect(h.textContent).toContain('Starts a session here with about 12k tokens')
    expect(h.textContent).toContain('measured from the latest claude session in this project')
    expect(h.querySelector('[data-testid="context-bar"]')).toBeTruthy()
    expect(h.querySelector('[data-testid="context-part-system"]')!.textContent).toContain('3k')
    expect(h.querySelector('[data-testid="context-layer-project"]')).toBeTruthy()
    expect(h.querySelector('[data-testid="context-row-system-sys-mcp"]')).toBeTruthy()
  })
  it('uses the agent name', () => {
    expect(render(model(), { agentName: 'sm' }).textContent).toContain('latest sm session')
  })
  it('no total: no bar, no number', () => {
    const h = render(model({ totalTokens: null, remainderTokens: null }), { agentName: 'sm' })
    expect(h.textContent).toContain('No sm session measured here yet')
    expect(h.querySelector('[data-testid="context-bar"]')).toBeNull()
    expect(h.textContent).not.toContain('Starts a session')
  })
  it('null remainder: total but no bar', () => {
    const h = render(model({ remainderTokens: null }))
    expect(h.textContent).toContain('about 12k tokens')
    expect(h.querySelector('[data-testid="context-bar"]')).toBeNull()
  })
  it('Open button only with target, shows warning', () => {
    const onOpen = vi.fn()
    const h = render(model(), { onOpen })
    const btns = h.querySelectorAll('button')
    expect(btns.length).toBe(1)
    expect(btns[0].getAttribute('aria-label')).toContain('MCP servers')
    act(() => { btns[0].click() })
    expect(onOpen).toHaveBeenCalledWith({ face: 'home', tab: 'mcp' })
    expect(h.querySelector('[data-testid="context-warning-sys-mcp"]')!.textContent).toBe('1 not connecting')
  })
  it('names what the remainder part holds', () => {
    const h = render(model())
    expect(h.querySelector('[data-testid="context-part-remainder"]')!.textContent).toBe('Anthropic, tools and your message 8k')
    expect(h.textContent).not.toContain('Built-in')
  })
  it('numbers the layers shown, with and without a project', () => {
    const session = { key: 'session', label: 'This session', note: 'n', rows: [] } as AgentContext['layers'][number]
    const numbers = (h: HTMLElement) => Array.from(h.querySelectorAll('[data-testid^="context-layer-"]'))
      .map((l) => l.firstElementChild!.firstElementChild!.textContent)
    const all = [...model().layers, session]
    expect(numbers(render(model({ layers: all })))).toEqual(['1 Anthropic', '2 Your system', '3 Project', '4 This session'])
    act(() => root?.unmount()); host?.remove()
    expect(numbers(render(model({ layers: all.filter((l) => l.key !== 'project') })))).toEqual(['1 Anthropic', '2 Your system', '3 This session'])
  })
})
