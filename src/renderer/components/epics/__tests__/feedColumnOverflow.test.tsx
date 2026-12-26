// @vitest-environment jsdom
// Regression guard for fb_mxr85eyp: auto grid tracks let one long nowrap line widen the whole feed.
import { describe, it, expect } from 'vitest'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { EpicQueuePanel } from '../EpicQueuePanel'
import { EPIC_FEED_COLUMN_CLASS, SESSION_COLUMN_CLASS, SESSION_GUTTER_CLASS } from '../feedColumn'
import type { PromptTicket, TabChat } from '../../../state/chat'

const t = (id: string, status: PromptTicket['status']): PromptTicket =>
  ({ id, tabId: 'e', sessionId: 's', cwd: '/x', text: 'z'.repeat(320), status, createdAt: 1 })

describe('feed column sizing', () => {
  it('EPIC_FEED_COLUMN_CLASS uses a shrinkable minmax(0,1fr) track', () => {
    expect(EPIC_FEED_COLUMN_CLASS).toContain('grid-cols-[minmax(0,1fr)]')
    expect(EPIC_FEED_COLUMN_CLASS).toContain('min-w-0')
    expect(EPIC_FEED_COLUMN_CLASS).not.toContain('max-w-[900px]')
  })

  it('the session column follows the pane: centred, shrinkable, no fixed px cap', () => {
    expect(SESSION_COLUMN_CLASS).toBe('mx-auto w-full min-w-0 max-w-[max(75rem,80%)]')
    expect(SESSION_GUTTER_CLASS).toBe('px-6')
  })

  it('EpicQueuePanel root and inner grids use minmax(0,1fr) and min-w-0 truncation', () => {
    const el = document.createElement('div')
    document.body.appendChild(el)
    const root = createRoot(el)
    const chat = { activeTicket: t('a', 'running'), queue: [t('q', 'queued')], ticketHistory: [t('h', 'done')] } as unknown as TabChat
    act(() => root.render(<EpicQueuePanel chat={chat} />))
    const panel = el.querySelector('[data-testid=epic-queue-panel]')!
    expect(panel.className).toContain('grid-cols-[minmax(0,1fr)]')
    const grids = Array.from(panel.querySelectorAll('div.grid'))
    expect(grids).toHaveLength(2)
    for (const g of grids) expect(g.className).toContain('grid-cols-[minmax(0,1fr)]')
    const spans = Array.from(panel.querySelectorAll('span.truncate'))
    expect(spans).toHaveLength(2)
    for (const s of spans) expect(s.className).toContain('min-w-0')
    const bubble = panel.querySelector('[data-testid=epic-queue-panel-item]')!
    expect(bubble.className).toContain('min-w-0')
    expect(bubble.className).toContain('max-w-[75%]')
    const text = bubble.querySelector('span.truncate')!
    expect(text.textContent!.length).toBeLessThan(320)
    expect(text.textContent).toContain('…')
    act(() => root.unmount())
    el.remove()
  })
})
