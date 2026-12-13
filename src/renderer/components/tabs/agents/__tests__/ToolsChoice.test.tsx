// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { ToolsChoice } from '../ToolsChoice'
import { BLANK_DRAFT, type Draft } from '../AgentDetail'

let container: HTMLDivElement
let root: Root

function mount(d: Partial<Draft>) {
  const set = vi.fn()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => { root.render(createElement(ToolsChoice, { obj: { ...BLANK_DRAFT, ...d }, set })) })
  return set
}
const radio = (c: string) => container.querySelector(`[data-testid="agent-tools-choice"] [data-choice="${c}"]`) as HTMLButtonElement
const checked = () => [...container.querySelectorAll('[role="radio"][aria-checked="true"]')].map((e) => e.getAttribute('data-choice'))

afterEach(() => { act(() => root.unmount()); container.remove() })

describe('ToolsChoice', () => {
  it('renders a radiogroup with none/chosen/all', () => {
    mount({})
    expect(container.querySelector('[data-testid="agent-tools-choice"]')?.getAttribute('role')).toBe('radiogroup')
    expect(['none', 'chosen', 'all'].every((c) => radio(c)?.getAttribute('role') === 'radio')).toBe(true)
  })

  it('None patches bare + empty tools', () => {
    const set = mount({ loadout: 'equipped', tools: ['Read'] })
    act(() => radio('none').click())
    expect(set).toHaveBeenCalledWith({ loadout: 'bare', tools: [] })
  })

  it('All patches unbound + *', () => {
    const set = mount({ loadout: 'bare', tools: [] })
    act(() => radio('all').click())
    expect(set).toHaveBeenCalledWith({ loadout: 'unbound', tools: ['*'] })
  })

  it('Chosen patches equipped + tools without *', () => {
    const set = mount({ loadout: 'unbound', tools: ['*', 'Read', 'mcp__x__y'] })
    act(() => radio('chosen').click())
    expect(set).toHaveBeenCalledWith({ loadout: 'equipped', tools: ['Read', 'mcp__x__y'] })
  })

  it.each([
    [{ loadout: 'bare' as const, tools: [] }, 'none'],
    [{ loadout: 'equipped' as const, tools: ['Read'] }, 'chosen'],
    [{ loadout: 'unbound' as const, tools: ['*'] }, 'all'],
    [{ loadout: 'equipped' as const, tools: ['*'] }, 'all'],
  ])('checked follows loadout %o', (d, c) => {
    mount(d)
    expect(checked()).toEqual([c])
    expect(container.querySelector('[data-testid="agent-tools-undecided"]')).toBeNull()
  })

  it('undecided: nothing checked, hint shown', () => {
    mount({ loadout: 'undecided', tools: [] })
    expect(checked()).toEqual([])
    expect(container.querySelector('[data-testid="agent-tools-undecided"]')?.textContent).toMatch(/No choice saved.*every tool/)
  })
})
