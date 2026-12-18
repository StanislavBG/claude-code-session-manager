// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { StatusPill, chatToneFor, CHAT_TONE_LABEL, type ChatTone } from '../StatusPill'
import type { EpicDisplayStatus } from '../../../lib/epicDerive'

const EXPECTED: Record<EpicDisplayStatus, ChatTone> = {
  needs: 'needs',
  running: 'working',
  attention: 'working',
  queued: 'working',
  refuted: 'problem',
  failed: 'problem',
  completed: 'done',
  proposed: 'waiting',
  active: 'waiting',
}

describe('chatToneFor', () => {
  for (const [status, tone] of Object.entries(EXPECTED) as [EpicDisplayStatus, ChatTone][]) {
    it(`${status} → ${tone}`, () => {
      expect(chatToneFor(status)).toBe(tone)
      expect(chatToneFor(status, 'idle')).toBe(tone)
    })
  }
  it('live needs-input overrides every status', () => {
    for (const s of Object.keys(EXPECTED) as EpicDisplayStatus[]) expect(chatToneFor(s, 'needs-input')).toBe('needs')
  })
  it('live running → working, except a needs status', () => {
    for (const s of Object.keys(EXPECTED) as EpicDisplayStatus[])
      expect(chatToneFor(s, 'running')).toBe(s === 'needs' ? 'needs' : 'working')
  })
})

describe('StatusPill', () => {
  let root: Root | null = null
  let host: HTMLDivElement | null = null
  afterEach(() => {
    act(() => root?.unmount())
    host?.remove()
    root = null
    host = null
  })
  it('each tone renders its label and testid', () => {
    expect(CHAT_TONE_LABEL).toEqual({ needs: 'Needs you', working: 'Working', waiting: 'Waiting', done: 'Done', problem: 'Problem' })
    for (const tone of Object.keys(CHAT_TONE_LABEL) as ChatTone[]) {
      host = document.createElement('div')
      document.body.appendChild(host)
      root = createRoot(host)
      act(() => root!.render(<StatusPill tone={tone} />))
      const el = host.querySelector(`[data-testid="chat-status-pill-${tone}"]`)
      expect(el?.textContent).toBe(CHAT_TONE_LABEL[tone])
      expect(el?.className).toContain('rounded-full')
      act(() => root!.unmount())
      host.remove()
      root = null
      host = null
    }
  })
})
