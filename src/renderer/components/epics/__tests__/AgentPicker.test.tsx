// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { AgentPicker, HIDDEN_FROM_PICKER, NO_AGENT } from '../AgentPicker'
import type { AgentPersona } from '../../../../preload/api'

function makeAgent(overrides: Partial<AgentPersona>): AgentPersona {
  return {
    name: 'architect',
    description: null,
    tools: [],
    model: null,
    effort: null,
    color: null,
    tags: [],
    projects: [],
    action: null,
    actionLabel: null,
    title: null,
    seedVersion: null,
    path: '/fake/architect.md',
    body: '',
    shadowedIn: [],
    ...overrides,
  }
}

const AGENTS: AgentPersona[] = [
  makeAgent({ name: 'sm', title: 'Engineering — Operator' }),
  makeAgent({ name: 'builder', title: 'Engineering — Builder' }),
  makeAgent({ name: 'designer', title: 'Design — Designer' }),
  makeAgent({ name: 'dev-lead', title: 'Engineering — Dev lead' }),
  makeAgent({ name: 'validator', title: 'Quality — Validator' }),
]
const ARCHITECT = makeAgent({ name: 'architect', title: 'Engineering — Architect' })

let container: HTMLDivElement | null = null
let root: Root | null = null

function mount(el: React.ReactElement) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root!.render(el))
  return container
}

afterEach(() => {
  if (root) act(() => root!.unmount())
  if (container) container.remove()
  root = null
  container = null
})

describe('AgentPicker', () => {
  const sel = (el: HTMLElement) => el.querySelector('[data-testid="new-epic-agent-select"]') as HTMLSelectElement
  const opts = (el: HTMLElement) => Array.from(sel(el).querySelectorAll('option')).map((o) => o.getAttribute('data-testid'))

  it('groups visible options by department', () => {
    const el = mount(<AgentPicker agents={AGENTS} value="sm" onChange={() => {}} />)
    const groups = Array.from(sel(el).querySelectorAll('optgroup'))
    expect(groups.map((g) => g.label)).toEqual(['Engineering', 'Design'])
    expect(groups[0].querySelectorAll('option')).toHaveLength(1)
  })

  it('marks the selected option data-selected=true', () => {
    const el = mount(<AgentPicker agents={AGENTS} value="builder" onChange={() => {}} />)
    expect(el.querySelector('[data-testid="new-epic-agent-builder"]')!.getAttribute('data-selected')).toBe('true')
    expect(el.querySelector('[data-testid="new-epic-agent-sm"]')!.getAttribute('data-selected')).toBe('false')
  })

  it('calls onChange with the picked name on change', () => {
    let picked: string | null = null
    const el = mount(<AgentPicker agents={AGENTS} value="sm" onChange={(name) => (picked = name)} />)
    act(() => {
      sel(el).value = 'designer'
      sel(el).dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(picked).toBe('designer')
  })

  it('renders an empty-library state with a disabled select', () => {
    const el = mount(<AgentPicker agents={[]} value="" onChange={() => {}} />)
    expect(el.textContent).toContain('No agents in library')
    expect(sel(el).disabled).toBe(true)
  })

  it('without allowNone (MacroEditor) pins sm first and offers no claude option', () => {
    const el = mount(<AgentPicker agents={AGENTS} value="sm" onChange={() => {}} />)
    expect(opts(el)).toEqual(['new-epic-agent-sm', 'new-epic-agent-builder', 'new-epic-agent-designer'])
  })

  it('with allowNone orders claude, sm, then groups; hidden workers absent', () => {
    const el = mount(<AgentPicker agents={AGENTS} value="sm" onChange={() => {}} allowNone />)
    expect(opts(el)).toEqual(['new-epic-agent-none', 'new-epic-agent-sm', 'new-epic-agent-builder', 'new-epic-agent-designer'])
    expect(el.querySelector('[data-testid="new-epic-agent-none"]')!.textContent).toBe('claude — no persona')
  })

  it('lists architect and the ten former shipped agents as hidden', () => {
    expect([...HIDDEN_FROM_PICKER].sort()).toEqual([
      'architect', 'blender-artist', 'competitive-analyst', 'competitive-researcher', 'demo-video-builder', 'dev-lead',
      'forma-artist', 'md-network-curator', 'plan-reviewer', 'project-home-builder', 'validator',
    ])
  })

  it('offers no former shipped agent but still offers an agent the user wrote', () => {
    const former = HIDDEN_FROM_PICKER.map((name) => makeAgent({ name }))
    const mine = makeAgent({ name: 'my-agent' })
    const el = mount(<AgentPicker agents={[...former, AGENTS[0], mine]} value="sm" onChange={() => {}} />)
    expect(opts(el)).toEqual(['new-epic-agent-sm', 'new-epic-agent-my-agent'])
  })

  it('hides architect with or without sm installed', () => {
    const el = mount(<AgentPicker agents={[ARCHITECT, ...AGENTS.slice(1)]} value="builder" onChange={() => {}} allowNone />)
    expect(opts(el)).toEqual(['new-epic-agent-none', 'new-epic-agent-builder', 'new-epic-agent-designer'])
  })

  it('a hidden current value still renders as a selected option', () => {
    const el = mount(<AgentPicker agents={AGENTS} value="validator" onChange={() => {}} allowNone />)
    expect(sel(el).value).toBe('validator')
    expect(el.querySelector('[data-testid="new-epic-agent-validator"]')!.getAttribute('data-selected')).toBe('true')
    expect(el.querySelectorAll('[data-testid="new-epic-agent-dev-lead"]')).toHaveLength(0)
  })

  it("value '' with only workers falls to claude", () => {
    const el = mount(<AgentPicker agents={AGENTS.slice(3)} value="" onChange={() => {}} allowNone />)
    expect(sel(el).value).toBe(NO_AGENT)
    expect(opts(el)).toEqual(['new-epic-agent-none'])
  })

  it('selecting claude calls onChange(NO_AGENT)', () => {
    let picked: string | null = null
    const el = mount(<AgentPicker agents={AGENTS} value="sm" onChange={(n) => (picked = n)} allowNone />)
    act(() => {
      sel(el).value = NO_AGENT
      sel(el).dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(picked).toBe(NO_AGENT)
  })

  it('value NO_AGENT renders the claude row', () => {
    const el = mount(<AgentPicker agents={AGENTS} value={NO_AGENT} onChange={() => {}} allowNone />)
    expect(el.textContent).toContain('Plain Claude — no persona')
    expect(el.innerHTML).toContain('rgb(138, 122, 96)')
    expect(sel(el).value).toBe(NO_AGENT)
    expect(el.querySelector('[data-testid="new-epic-agent-sm"]')!.getAttribute('data-selected')).toBe('false')
  })

  it('allowNone with an empty library is enabled with only claude', () => {
    const el = mount(<AgentPicker agents={[]} value="" onChange={() => {}} allowNone />)
    expect(sel(el).disabled).toBe(false)
    expect(opts(el)).toEqual(['new-epic-agent-none'])
  })
})
