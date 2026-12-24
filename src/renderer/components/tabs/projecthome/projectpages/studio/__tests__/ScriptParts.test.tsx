/** @vitest-environment jsdom */
import { describe, it, expect, afterEach, vi } from 'vitest'
import type { ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { ScriptLineList } from '../ScriptParts'
import type { VideoScript } from '../videoScript'

const LONG = 'A long line that would once have asked for several rows. '.repeat(8)
const SCRIPT: VideoScript = {
  contract: 'video-script/v1',
  claims: [{ id: 'c1', text: 'It runs sessions', source: 'README.md', ref: '' }],
  lines: [
    { id: 'l1', text: 'One window.', claimId: 'c1', keystone: 'Hook', seconds: 1 },
    { id: 'l2', text: LONG, claimId: 'c1', keystone: 'Reveal', seconds: 2 },
  ],
}

let root: Root | null = null
let container: HTMLDivElement | null = null
afterEach(() => {
  act(() => root?.unmount())
  root = null
  container?.remove()
  container = null
})

const tids = (id: string) => Array.from(document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`))
const areas = () => tids('script-line-text') as HTMLTextAreaElement[]

function mount(over: Partial<ComponentProps<typeof ScriptLineList>> = {}) {
  const onChange = vi.fn<(script: VideoScript) => void>()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() =>
    root!.render(
      <ScriptLineList script={SCRIPT} readOnly={false} size="stage" focusClaim={null} onChange={onChange} onHear={vi.fn()} hearingId={null} canHear {...over} />,
    ),
  )
  return onChange
}

const EDIT_BUTTONS = ['script-line-up', 'script-line-down', 'script-line-delete', 'script-line-add']

describe('ScriptLineList', () => {
  it('editing a line calls onChange with the new text', () => {
    const onChange = mount()
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    act(() => {
      set.call(areas()[0], 'Two windows.')
      areas()[0].dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange.mock.calls[0][0].lines.map((l) => l.text)).toEqual(['Two windows.', LONG])
  })

  it('shows the edit buttons when editable; readOnly hides them and locks the text', () => {
    mount()
    for (const id of EDIT_BUTTONS) expect(tids(id), id).toHaveLength(2)
    expect(areas().every((t) => !t.readOnly)).toBe(true)
    act(() => root!.unmount())
    container!.remove()

    mount({ readOnly: true })
    for (const id of EDIT_BUTTONS) expect(tids(id), id).toHaveLength(0)
    expect(areas()).toHaveLength(2)
    expect(areas().every((t) => t.readOnly)).toBe(true)
  })

  it.each([
    ['stage', 'text-[14px]', 'text-[18px]'],
    ['review', 'text-[18px]', 'text-[14px]'],
  ] as const)('size=%s sets the reading size and lets the box grow with its text', (size, has, hasNot) => {
    mount({ size })
    for (const t of areas()) {
      expect(t.classList.contains(has)).toBe(true)
      expect(t.classList.contains(hasNot)).toBe(false)
      expect(t.classList.contains('[field-sizing:content]')).toBe(true)
      expect(t.rows).toBe(1)
    }
  })

  it('an empty script offers the first line only when editable', () => {
    const empty = { ...SCRIPT, lines: [] }
    const onChange = mount({ script: empty })
    expect(tids('script-line-add').map((b) => b.textContent)).toEqual(['+ Add the first line'])
    act(() => tids('script-line-add')[0].click())
    expect(onChange.mock.calls[0][0].lines).toHaveLength(1)
    act(() => root!.unmount())
    container!.remove()

    mount({ script: empty, readOnly: true })
    expect(tids('script-line-add')).toHaveLength(0)
  })
})
