// @vitest-environment jsdom
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { describe, expect, it, afterEach } from 'vitest'
import type { PromptSession } from '../../../state/promptSessions'
import { inboundSeriesSiblings } from '../../../lib/epicOrigin'

let container: HTMLDivElement | null = null
let root: Root | null = null

afterEach(() => {
  if (root && container) {
    act(() => root!.unmount())
    container.remove()
  }
  container = null
  root = null
})

const PROPOSAL = {
  motivation: 'Contract drift between A and B.',
  originAsk: 'wiring the D2D flow',
  plan: ['Step one', 'Step two'],
  acceptanceCriteria: ['AC one', 'AC two'],
  outOfScope: ['Not this'],
  series: { key: 'k', title: 'Series T', index: 2, total: 3 },
}

function epic(over: Record<string, unknown> = {}, proposal: unknown = PROPOSAL): PromptSession {
  return {
    id: 'e2',
    status: 'proposed',
    goalText: 'Title two',
    openingPrompt: 'FULL OPENING PROMPT BODY',
    source: { producer: 'cross-project-feedback', fromCwd: '/home/u/Projects/sender', proposal },
    ...over,
  } as unknown as PromptSession
}

async function mount(e: PromptSession, siblings: ReturnType<typeof inboundSeriesSiblings> = []) {
  const { InboundProposalCard } = await import('../epic-primitives')
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root!.render(createElement(InboundProposalCard, { epic: e, siblings })))
  return container
}

const q = (el: HTMLElement, id: string) => el.querySelector(`[data-testid="${id}"]`)

describe('InboundProposalCard', () => {
  it('renders nothing for a non-inbound Epic', async () => {
    const el = await mount({ id: 'x', status: 'proposed', goalText: 't' } as unknown as PromptSession)
    expect(q(el, 'inbound-proposal-card')).toBeNull()
  })

  it('renders every section in order', async () => {
    const el = await mount(epic())
    const ids = ['from', 'series', 'why', 'plan', 'criteria', 'out-of-scope'].map((s) => `inbound-proposal-${s}`)
    const nodes = ids.map((id) => q(el, id))
    nodes.forEach((n) => expect(n).not.toBeNull())
    for (let i = 1; i < nodes.length; i++) {
      expect(nodes[i - 1]!.compareDocumentPosition(nodes[i]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    }
    const from = q(el, 'inbound-proposal-from')!
    expect(from.textContent).toContain('sender')
    expect(from.textContent).not.toContain('raised while working on')
    expect(from.querySelector('[title="/home/u/Projects/sender"]')).not.toBeNull()
    expect(q(el, 'inbound-proposal-series')!.textContent).toBe('Part 2 of 3 · Series T')
    expect(q(el, 'inbound-proposal-why')!.textContent).toContain('Contract drift')
    expect(q(el, 'inbound-proposal-plan')!.querySelectorAll('ol > li').length).toBe(2)
    expect(q(el, 'inbound-proposal-criteria')!.querySelectorAll('li').length).toBe(2)
  })

  it('hides out-of-scope when empty', async () => {
    const el = await mount(epic({}, { ...PROPOSAL, outOfScope: [] }))
    expect(q(el, 'inbound-proposal-out-of-scope')).toBeNull()
  })

  it('renders the siblings strip for a series', async () => {
    const sibs = [
      { id: 'e1', index: 1, status: 'active', goalText: 'Title one' },
      { id: 'e2', index: 2, status: 'proposed', goalText: 'Title two' },
    ] as ReturnType<typeof inboundSeriesSiblings>
    const el = await mount(epic(), sibs)
    const strip = q(el, 'inbound-proposal-siblings')!
    expect(strip.textContent).toContain('1/3 Title one active')
    expect(strip.textContent).toContain('2/3 Title two proposed')
    expect(strip.querySelectorAll('[aria-current="true"]').length).toBe(1)
  })

  it('omits the siblings strip for a single sibling', async () => {
    const el = await mount(epic(), [{ id: 'e2', index: 2, status: 'proposed', goalText: 'x' }])
    expect(q(el, 'inbound-proposal-siblings')).toBeNull()
  })

  it('legacy: shows the report text from sections, else openingPrompt', async () => {
    const withSections = await mount(
      epic({ sections: [{ kind: 'goal', label: 'Goal', text: 'SECTION GOAL TEXT' }] }, null),
    )
    expect(q(withSections, 'inbound-proposal-from')).not.toBeNull()
    expect(q(withSections, 'inbound-proposal-why')).toBeNull()
    expect(q(withSections, 'inbound-proposal-report')!.textContent).toBe('SECTION GOAL TEXT')
    act(() => root!.unmount())
    container!.remove()
    const el = await mount(epic({}, null))
    expect(q(el, 'inbound-proposal-report')!.textContent).toBe('FULL OPENING PROMPT BODY')
  })

  it('AIM: reads the report from a { kind: mission, part: goal } section', async () => {
    const el = await mount(
      epic({ sections: [{ kind: 'mission', part: 'goal', label: 'Goal', text: 'AIM GOAL TEXT' }] }, null),
    )
    expect(q(el, 'inbound-proposal-report')!.textContent).toBe('AIM GOAL TEXT')
  })

  const NEW = { ...PROPOSAL, ask: 'Add a retry to fetchX', where: ['src/a.ts', 'src/b.ts'], ownerQuote: 'please fix it' }

  it('new shape: ask first, then why, where, done when, not asking', async () => {
    const el = await mount(epic({}, NEW))
    const ids = ['ask', 'why', 'where', 'criteria', 'out-of-scope', 'plan', 'owner-quote', 'report'].map((s) => `inbound-proposal-${s}`)
    const nodes = ids.map((id) => q(el, id))
    nodes.forEach((n) => expect(n).not.toBeNull())
    for (let i = 1; i < nodes.length; i++) {
      expect(nodes[i - 1]!.compareDocumentPosition(nodes[i]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    }
    expect(q(el, 'inbound-proposal-ask')!.textContent).toContain('Add a retry to fetchX')
    expect(q(el, 'inbound-proposal-where')!.querySelectorAll('li').length).toBe(2)
    expect(q(el, 'inbound-proposal-criteria')!.textContent).toContain('Done when')
    expect(q(el, 'inbound-proposal-out-of-scope')!.textContent).toContain('Not asking')
    expect(q(el, 'inbound-proposal-from')!.textContent).not.toContain('raised while working on')
  })

  it('new shape: plan, owner quote and report collapsed by default, expand on click', async () => {
    const el = await mount(epic({}, NEW))
    for (const id of ['plan', 'owner-quote', 'report']) {
      expect(q(el, `inbound-proposal-${id}-body`)).toBeNull()
      act(() => (q(el, `inbound-proposal-${id}-toggle`) as HTMLButtonElement).click())
      expect(q(el, `inbound-proposal-${id}-body`)).not.toBeNull()
    }
    expect(q(el, 'inbound-proposal-owner-quote-body')!.textContent).toContain('please fix it')
    expect(q(el, 'inbound-proposal-report-body')!.textContent).toContain('FULL OPENING PROMPT BODY')
  })

  it('new shape: empty ownerQuote hides owner words', async () => {
    const el = await mount(epic({}, { ...NEW, ownerQuote: '' }))
    expect(q(el, 'inbound-proposal-owner-quote')).toBeNull()
  })

  it('legacy proposal (no ask) keeps the old layout', async () => {
    const el = await mount(epic())
    expect(q(el, 'inbound-proposal-ask')).toBeNull()
    expect(q(el, 'inbound-proposal-plan-toggle')).toBeNull()
    expect(q(el, 'inbound-proposal-criteria')!.textContent).toContain('Acceptance criteria')
    expect(q(el, 'inbound-proposal-out-of-scope')!.textContent).toContain('Out of scope')
  })

  it('new shape: empty plan hides the plan toggle', async () => {
    const el = await mount(epic({}, { ...NEW, plan: [] }))
    expect(q(el, 'inbound-proposal-plan')).toBeNull()
    expect(q(el, 'inbound-proposal-plan-toggle')).toBeNull()
  })

  it('new shape: non-empty plan toggle expands to the steps', async () => {
    const el = await mount(epic({}, NEW))
    expect(q(el, 'inbound-proposal-plan-body')).toBeNull()
    act(() => (q(el, 'inbound-proposal-plan-toggle') as HTMLButtonElement).click())
    expect(q(el, 'inbound-proposal-plan-body')!.querySelectorAll('li').length).toBe(2)
  })

  it('legacy: empty plan hides the plan section', async () => {
    const el = await mount(epic({}, { ...PROPOSAL, plan: [] }))
    expect(q(el, 'inbound-proposal-plan')).toBeNull()
    expect(q(el, 'inbound-proposal-criteria')).not.toBeNull()
  })

  it('legacy: non-empty plan renders the plan section uncollapsed', async () => {
    const el = await mount(epic())
    expect(q(el, 'inbound-proposal-plan')!.querySelectorAll('ol > li').length).toBe(2)
    expect(q(el, 'inbound-proposal-plan-toggle')).toBeNull()
  })
  it('sender name uses readable honey-dark', async () => {
    const el = await mount(epic())
    const name = q(el, 'inbound-proposal-from')!.querySelector('span[title="/home/u/Projects/sender"]')!
    expect(name.className).toContain('text-honey-dark')
    expect(el.innerHTML).not.toContain('text-amber-300')
  })
})

describe('InboundProposalCard layout', () => {
  it.each([
    ['structured', PROPOSAL],
    ['legacy', null],
  ])('%s card fills its column', async (_name, proposal) => {
    const el = await mount(epic({}, proposal))
    const card = q(el, 'inbound-proposal-card')!
    expect(q(el, 'inbound-proposal-report') !== null).toBe(proposal === null)
    expect(card.className).not.toContain('max-w-')
  })
})
