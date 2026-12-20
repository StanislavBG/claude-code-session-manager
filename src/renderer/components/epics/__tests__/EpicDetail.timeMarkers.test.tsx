// @vitest-environment jsdom
import { createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import { timeMarkerIdsFor, withTimeMarker } from '../timeMarkers'
import type { ChatTurn } from '../../../state/chat'

let host: HTMLDivElement | null = null
let root: Root | null = null
afterEach(() => { if (root) act(() => root!.unmount()); host?.remove(); host = null; root = null })

const day1 = new Date(2026, 11, 18, 10, 0).getTime()
const day2 = new Date(2026, 11, 19, 0, 5).getTime()
const turns: ChatTurn[] = [
  { id: 't1', role: 'user', text: 'a', at: day1 },
  { id: 't2', role: 'assistant', text: 'b', at: day1 + 60_000 },
  { id: 't3', role: 'user', text: 'c', at: day1 + 31 * 60_000 },
  { id: 't4', role: 'assistant', text: 'd', at: day1 + 32 * 60_000 },
  { id: 't5', role: 'user', text: 'e', at: day2 },
]

function Feed({ level }: { level: string }) {
  const ids = timeMarkerIdsFor(level, turns)
  return createElement(Fragment, null, ...turns.map((t) =>
    withTimeMarker(createElement('div', { key: t.id, 'data-testid': 'turn', 'data-id': t.id }), t, ids)))
}

function mount(level: string) {
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host)
  act(() => root!.render(createElement(Feed, { level })))
  return host
}

describe('Epic feed coarse time markers', () => {
  it('standard: markers before the first turn, a ≥30 min gap and a day change only', () => {
    const el = mount('standard')
    const before = Array.from(el.querySelectorAll('[data-testid="chat-time-marker"]'))
      .map((m) => (m.nextElementSibling as HTMLElement).dataset.id)
    expect(before).toEqual(['t1', 't3', 't5'])
  })
  it('summary: no markers', () => {
    const el = mount('summary')
    expect(el.querySelectorAll('[data-testid="turn"]')).toHaveLength(5)
    expect(el.querySelectorAll('[data-testid="chat-time-marker"]')).toHaveLength(0)
  })
})
