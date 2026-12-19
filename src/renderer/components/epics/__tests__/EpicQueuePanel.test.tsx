// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest'
import { useChat } from '../../../state/chat'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { EpicQueuePanel } from '../EpicQueuePanel'
import type { PromptTicket, TabChat } from '../../../state/chat'

let container: HTMLDivElement | null = null
let root: Root | null = null

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  container = null
  root = null
})

function mount(el: React.ReactElement) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root!.render(el))
  return container
}

function makeTicket(overrides: Partial<PromptTicket>): PromptTicket {
  return {
    id: overrides.id ?? 't-1',
    tabId: 'epic-1',
    sessionId: 'sess-1',
    cwd: '/proj',
    text: 'do the thing',
    status: 'queued',
    createdAt: Date.now(),
    ...overrides,
  }
}

function baseChat(overrides: Partial<TabChat> = {}): TabChat {
  return {
    turns: [],
    running: false,
    queuedPosition: 0,
    started: false,
    stream: '',
    liveToolUses: [],
    queue: [],
    activeTicket: null,
    ticketHistory: [],
    ...overrides,
  }
}

describe('EpicQueuePanel', () => {
  it('renders nothing when chat state is empty', () => {
    const el = mount(<EpicQueuePanel chat={baseChat()} />)
    expect(el.querySelector('[data-testid="epic-queue-panel"]')).toBeNull()
  })

  it('renders nothing when chat is undefined', () => {
    const el = mount(<EpicQueuePanel chat={undefined} />)
    expect(el.querySelector('[data-testid="epic-queue-panel"]')).toBeNull()
  })

  it('hides a running active ticket; running-only renders null', () => {
    const chat = baseChat({ activeTicket: makeTicket({ id: 'active-1', text: 'active work', status: 'running' }) })
    const el = mount(<EpicQueuePanel chat={chat} />)
    expect(el.querySelector('[data-testid="epic-queue-panel"]')).toBeNull()
    expect(el.textContent).not.toContain('active work')
  })

  it('renders a classifying active ticket as a Sending… bubble', () => {
    const chat = baseChat({ activeTicket: makeTicket({ id: 'active-1', text: 'active work', status: 'queued' }) })
    const el = mount(<EpicQueuePanel chat={chat} />)
    const active = el.querySelector('[data-testid="epic-queue-panel-active"]')!
    expect(active.textContent).toContain('Sending…')
    expect(active.textContent).toContain('active work')
    expect(active.className).toContain('border-dashed')
  })

  it('queued bubble is right-aligned, width-capped, sentence-case label', () => {
    const chat = baseChat({
      activeTicket: makeTicket({ id: 'a-1', status: 'running', text: 'running work' }),
      queue: [makeTicket({ id: 'q-1', text: 'next up' })],
    })
    const el = mount(<EpicQueuePanel chat={chat} />)
    expect(el.textContent).not.toContain('running work')
    const item = el.querySelector('[data-testid="epic-queue-panel-item"]')!
    for (const c of ['ml-auto', 'min-w-0', 'max-w-[520px]', 'border-dashed']) expect(item.className).toContain(c)
    expect(item.innerHTML).not.toContain('uppercase')
    expect(item.textContent).toContain('Queued · sends when this step ends')
    expect(item.querySelector('span.truncate')!.textContent).toBe('next up')
  })

  it('history-only renders history rows and no queue items', () => {
    const chat = baseChat({ ticketHistory: [makeTicket({ id: 'h-1', status: 'done' })] })
    const el = mount(<EpicQueuePanel chat={chat} />)
    expect(el.querySelectorAll('[data-testid="epic-queue-panel-history-item"]')).toHaveLength(1)
    expect(el.querySelector('[data-testid="epic-queue-panel-item"]')).toBeNull()
  })

  it('renders queued tickets in FIFO order as dashed cards', () => {
    const chat = baseChat({
      queue: [
        makeTicket({ id: 'q-1', text: 'first queued' }),
        makeTicket({ id: 'q-2', text: 'second queued' }),
        makeTicket({ id: 'q-3', text: 'third queued' }),
      ],
    })
    const el = mount(<EpicQueuePanel chat={chat} />)
    const items = Array.from(el.querySelectorAll('[data-testid="epic-queue-panel-item"]'))
    expect(items).toHaveLength(3)
    expect(items[0].textContent).toContain('Queued · sends when this step ends')
    expect(items[0].className).toContain('border-dashed')
    expect(items[0].textContent).toContain('first queued')
    expect(items[1].textContent).toContain('Queued · sends when this step ends')
    expect(items[1].className).toContain('border-dashed')
    expect(items[1].textContent).toContain('second queued')
    expect(items[2].textContent).toContain('Queued · sends when this step ends')
    expect(items[2].className).toContain('border-dashed')
    expect(items[2].textContent).toContain('third queued')
  })

  it('renders recent ticketHistory entries, most recent first, with status labels', () => {
    const chat = baseChat({
      ticketHistory: [
        makeTicket({ id: 'h-1', text: 'oldest done', status: 'done' }),
        makeTicket({ id: 'h-2', text: 'middle failed', status: 'failed' }),
        makeTicket({ id: 'h-3', text: 'newest dispatched', status: 'dispatched-to-prd' }),
      ],
    })
    const el = mount(<EpicQueuePanel chat={chat} />)
    const items = Array.from(el.querySelectorAll('[data-testid="epic-queue-panel-history-item"]'))
    expect(items).toHaveLength(3)
    expect(items[0].textContent).toContain('newest dispatched')
    expect(items[0].textContent).toContain('dispatched to PRD')
    expect(items[1].textContent).toContain('middle failed')
    expect(items[1].textContent).toContain('failed')
    expect(items[2].textContent).toContain('oldest done')
    expect(items[2].textContent).toContain('completed')
  })

  it('caps ticketHistory display to the most recent 5 entries', () => {
    const chat = baseChat({
      ticketHistory: Array.from({ length: 8 }, (_, i) => makeTicket({ id: `h-${i}`, text: `entry ${i}`, status: 'done' })),
    })
    const el = mount(<EpicQueuePanel chat={chat} />)
    const items = el.querySelectorAll('[data-testid="epic-queue-panel-history-item"]')
    expect(items).toHaveLength(5)
    expect(el.textContent).toContain('entry 7')
    expect(el.textContent).not.toContain('entry 2')
  })

  it('truncates long ticket text to ~80 chars', () => {
    const longText = 'a'.repeat(200)
    const chat = baseChat({ queue: [makeTicket({ id: 'q-1', text: longText })] })
    const el = mount(<EpicQueuePanel chat={chat} />)
    const item = el.querySelector('[data-testid="epic-queue-panel-item"]')!
    expect(item.textContent!.length).toBeLessThan(150)
    expect(item.textContent).toContain('…')
  })

  it('remove button on each queued ticket calls removeQueued; active ticket has none', () => {
    const spy = vi.fn()
    const orig = useChat.getState().removeQueued
    useChat.setState({ removeQueued: spy })
    try {
      const chat = baseChat({
        activeTicket: makeTicket({ id: 'a-1', status: 'running' }),
        queue: [makeTicket({ id: 'q-1' }), makeTicket({ id: 'q-2' })],
      })
      const el = mount(<EpicQueuePanel chat={chat} />)
      expect(el.querySelector('[data-testid="epic-queue-remove-a-1"]')).toBeNull()
      const btn = el.querySelector('[data-testid="epic-queue-remove-q-2"]') as HTMLButtonElement
      expect(btn.getAttribute('aria-label')).toBe('Remove queued prompt')
      expect(el.querySelector('[data-testid="epic-queue-remove-q-1"]')).not.toBeNull()
      act(() => btn.click())
      expect(spy).toHaveBeenCalledWith('epic-1', 'q-2')
    } finally {
      useChat.setState({ removeQueued: orig })
    }
  })
})

describe('EpicQueuePanel sizes (PRD 5913)', () => {
  it('queued text is text-sm and label text-[12px]', () => {
    const el = mount(<EpicQueuePanel chat={baseChat({ queue: [makeTicket({ id: 'q1' })] })} />)
    const item = el.querySelector('[data-testid="epic-queue-panel-item"]')!
    const label = Array.from(item.querySelectorAll('div')).find((d) => d.textContent === 'Queued · sends when this step ends')!
    expect(label.className.split(' ')).toContain('text-[12px]')
    const body = item.querySelector('span')!
    expect(body.className.split(' ')).toEqual(expect.arrayContaining(['text-sm', 'truncate', 'min-w-0']))
  })
})
