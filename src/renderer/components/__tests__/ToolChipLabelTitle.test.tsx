// @vitest-environment jsdom
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { describe, expect, it } from 'vitest'
import { ToolUseTraceStrip, CollapsibleToolStrip } from '../ChatTranscriptTurn'

// fb_mxr85eyp: truncated tool chip labels must expose the full label via title.
const longDetail = 'mcp__session-manager-scheduler__' + 'src/renderer/components/some/very/deeply/nested/path/WithAnExtremelyLongFileName.tsx'
const items = [{ id: 'tu-1', kind: 'tool', label: longDetail, detail: 'x' }] as any

function mount(el: any) {
  const c = document.createElement('div')
  document.body.appendChild(c)
  const r = createRoot(c)
  act(() => r.render(el))
  return c
}

function labelSpans(root: Element): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>('span.min-w-0.truncate'))
}

describe('tool chip labels carry the full label as title', () => {
  it('ToolUseTraceStrip', () => {
    const c = mount(createElement(ToolUseTraceStrip, { items }))
    const spans = labelSpans(c)
    expect(spans.length).toBe(1)
    expect(spans[0].getAttribute('title')).toBe(spans[0].textContent)
    expect(spans[0].getAttribute('title')).toContain(longDetail)
  })

  it('CollapsibleToolStrip (expanded)', () => {
    const c = mount(createElement(CollapsibleToolStrip, { items }))
    act(() => (c.querySelector('[data-testid="tool-strip-toggle"]') as HTMLElement).click())
    const spans = labelSpans(c.querySelector('[data-testid="tool-strip-chips"]')!)
    expect(spans.length).toBe(1)
    expect(spans[0].getAttribute('title')).toBe(spans[0].textContent)
    expect(spans[0].getAttribute('title')).toContain(longDetail)
  })
})
