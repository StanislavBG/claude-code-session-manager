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
    expect(els[0].className).toContain('grid-cols-[minmax(0,min(130px,24cqw))_minmax(0,1fr)_auto]')
    expect(els[0].firstElementChild!.textContent).toBe('Read')
    expect(els[0].firstElementChild!.getAttribute('title')).toBe('Read')
  })

  it('caps the result at a share of the table width, and keeps an empty cell when there is no result', () => {
    render({ rows, showOutputs: false })
    expect(host.querySelector('[data-testid="chat-tool-table"]')!.className).toContain('[container-type:inline-size]')
    const results = host.querySelectorAll('[data-testid="chat-tool-row-result"]')
    expect(results).toHaveLength(2)
    expect(results[0].className.split(' ')).toEqual(expect.arrayContaining(['max-w-[40cqw]', 'truncate', 'whitespace-nowrap']))
    expect(results[0].className).not.toContain('240px')
    expect(results[0].getAttribute('title')).toBe('120 lines')
    expect(results[1].textContent).toBe('')
    expect(results[1].hasAttribute('title')).toBe(false)
  })

  it('truncates a long arg and keeps the full text in title', () => {
    render({ rows, showOutputs: false })
    const arg = host.querySelectorAll('[data-testid="chat-tool-row-arg"]')[1]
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
  it('maps traces to rows with the full detail arg, never the label', () => {
    const traces: ToolUseTrace[] = [
      { id: 't1', kind: 'tool', label: 'Read', detail: '/x/y/chat.ts' },
      { id: 't2', kind: 'mcp', label: 'mcp__foo__bar' },
      { id: 't3', kind: 'tool', label: 'Edit', diff: { filePath: '/a/b.ts' } },
    ]
    expect(toolRowsFromTraces(traces)).toEqual([
      { id: 't1', name: 'Read', arg: '/x/y/chat.ts' },
      { id: 't2', name: 'mcp__foo__bar', arg: '' },
      { id: 't3', name: 'Edit', arg: '/a/b.ts' },
    ])
  })
  it('renders the full arg with a title, and an empty arg cell has no title', () => {
    render({ showOutputs: false, rows: [{ id: 'a', name: 'Bash', arg: LONG }, { id: 'b', name: 'X', arg: '' }] })
    const args = host.querySelectorAll('[data-testid="chat-tool-row-arg"]')
    expect(args[0].getAttribute('title')).toBe(LONG)
    expect(args[0].textContent).toBe(LONG)
    expect(args[1].hasAttribute('title')).toBe(false)
  })
  it('maps result, output and ref', () => {
    const ref = { filePath: '/f.jsonl', byteOffset: 1, byteLength: 2 }
    const long = 'y'.repeat(120)
    const rows = toolRowsFromTraces([
      { id: 't1', kind: 'tool', label: 'Bash', result: '\n' + long + '\nsecond', ref },
    ])
    expect(rows[0].result).toBe(long)
    expect(rows[0].output).toBe('\n' + long + '\nsecond')
    expect(rows[0].ref).toEqual(ref)
  })
  it('bounds a huge first line to 500 characters and keeps the full output', () => {
    const huge = 'z'.repeat(5_000)
    const [row] = toolRowsFromTraces([{ id: 't1', kind: 'tool', label: 'Bash', result: huge }])
    expect(row.result).toBe('z'.repeat(500))
    expect(row.output).toBe(huge)
  })
})
