// @vitest-environment jsdom
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { ToolTable, toolRowsFromTraces, type ToolTableRow } from '../ToolTable'
import type { ToolUseTrace } from '../../../state/chat'

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const LONG = 'grep -rn "something very long" src/renderer/components/chat/and/a/deep/path/that/keeps/going.tsx'
const rows: ToolTableRow[] = [
  { id: 'a', name: 'Read', arg: 'chat.ts', result: '120 lines', output: 'export const x = 1' },
  { id: 'b', name: 'Bash', arg: LONG },
]

function render(props: Parameters<typeof ToolTable>[0]) {
  act(() => root.render(createElement(ToolTable, props)))
}

describe('ToolTable', () => {
  it('renders one grid row per call with name, arg and result', () => {
    render({ rows, showOutputs: false })
    const els = host.querySelectorAll('[data-testid="chat-tool-row"]')
    expect(els).toHaveLength(2)
    expect(els[0].textContent).toContain('Read')
    expect(els[0].textContent).toContain('chat.ts')
    expect(els[0].textContent).toContain('120 lines')
    expect(els[0].className).toContain('grid-cols-[130px_1fr_auto]')
  })

  it('truncates a long arg and keeps the full text in title', () => {
    render({ rows, showOutputs: false })
    const arg = host.querySelectorAll('[data-testid="chat-tool-row"]')[1].querySelector(`[title]`)!
    expect(arg.getAttribute('title')).toBe(LONG)
    expect(arg.className).toContain('truncate')
    expect(arg.className).toContain('font-mono')
  })

  it('renders outputs only when showOutputs is true and the row has output', () => {
    render({ rows, showOutputs: false })
    expect(host.querySelectorAll('[data-testid="chat-tool-row-output"]')).toHaveLength(0)
    render({ rows, showOutputs: true })
    const outs = host.querySelectorAll('[data-testid="chat-tool-row-output"]')
    expect(outs).toHaveLength(1)
    expect(outs[0].textContent).toBe('export const x = 1')
  })

  it('calls onPick with the row id; rows are buttons only with onPick', () => {
    render({ rows, showOutputs: false })
    expect(host.querySelectorAll('button')).toHaveLength(0)
    const onPick = vi.fn()
    render({ rows, showOutputs: false, onPick })
    const btns = host.querySelectorAll('button[data-testid="chat-tool-row"]')
    expect(btns).toHaveLength(2)
    act(() => (btns[1] as HTMLButtonElement).click())
    expect(onPick).toHaveBeenCalledWith('b')
  })
})

describe('toolRowsFromTraces', () => {
  it('maps traces to rows using toolChipLabel for arg', () => {
    const traces: ToolUseTrace[] = [
      { id: 't1', kind: 'tool', label: 'Read', detail: '/x/y/chat.ts' },
      { id: 't2', kind: 'mcp', label: 'mcp__foo__bar' },
    ]
    expect(toolRowsFromTraces(traces)).toEqual([
      { id: 't1', name: 'Read', arg: 'Read chat.ts' },
      { id: 't2', name: 'mcp__foo__bar', arg: 'mcp__foo__bar' },
    ])
  })
  it('maps result, output and ref', () => {
    const ref = { filePath: '/f.jsonl', byteOffset: 1, byteLength: 2 }
    const long = 'y'.repeat(120)
    const rows = toolRowsFromTraces([
      { id: 't1', kind: 'tool', label: 'Bash', result: '\n' + long + '\nsecond', ref },
    ])
    expect(rows[0].result).toBe('y'.repeat(80))
    expect(rows[0].output).toBe('\n' + long + '\nsecond')
    expect(rows[0].ref).toEqual(ref)
  })
})
