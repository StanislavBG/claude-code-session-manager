// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { CollapsibleColumn } from '../CollapsibleColumn'
import { useUiChromePrefs } from '../../../state/uiChromePrefs'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  ;(window as any).api = { config: { readJson: async () => ({ exists: false }), writeJson: async () => {} } }
  useUiChromePrefs.setState({ collapsedColumns: [], hydrated: true } as any)
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  delete (window as any).api
})

function col(id: string, testId: string) {
  return (
    <CollapsibleColumn id={id} label="Sessions" widthClass="w-72" testId={testId}>
      <div data-testid={`${testId}-child`}>kid</div>
    </CollapsibleColumn>
  )
}
const q = (s: string) => container.querySelector(`[data-testid="${s}"]`) as HTMLElement | null

describe('CollapsibleColumn', () => {
  it('expanded: exact flex classes, collapse button, no expand rail', () => {
    act(() => root.render(col('a', 'ca')))
    expect(q('ca-body')!.className).toBe('flex flex-col h-full min-h-0 min-w-0 flex-1')
    expect(q('ca-collapse')!.getAttribute('aria-label')).toBe('Collapse Sessions')
    expect(q('ca-expand')).toBeNull()
    expect(q('ca')!.className).toContain('w-72')
  })

  it('collapse shows rail, hides but keeps children; expand restores', () => {
    act(() => root.render(col('a', 'ca')))
    act(() => q('ca-collapse')!.click())
    const rail = q('ca-expand')!
    expect(rail.getAttribute('aria-label')).toBe('Show Sessions')
    expect(rail.getAttribute('title')).toBe('Show Sessions')
    expect(rail.getAttribute('aria-expanded')).toBe('false')
    expect(q('ca-body')!.className).toBe('hidden')
    expect(q('ca-child')).not.toBeNull()
    expect(q('ca')!.className).toContain('w-8')
    expect(useUiChromePrefs.getState().collapsedColumns).toEqual(['a'])
    act(() => rail.click())
    expect(q('ca-expand')).toBeNull()
    expect(q('ca-body')!.className).toBe('flex flex-col h-full min-h-0 min-w-0 flex-1')
  })

  it('two ids are independent', () => {
    act(() => root.render(createElement('div', null, col('a', 'ca'), col('b', 'cb'))))
    act(() => q('ca-collapse')!.click())
    expect(q('ca-expand')).not.toBeNull()
    expect(q('cb-expand')).toBeNull()
    expect(q('cb-collapse')).not.toBeNull()
  })

  it('surfaceClass rides the expanded wrapper only; gutter button uses text-current', () => {
    act(() =>
      root.render(
        <CollapsibleColumn id="s" label="S" widthClass="w-72" testId="cs" surfaceClass="bg-bg-elev border-r border-line">
          <div />
        </CollapsibleColumn>,
      ),
    )
    expect(q('cs')!.className).toContain('bg-bg-elev border-r border-line')
    const btn = q('cs-collapse')!
    expect(btn.className).toContain('text-current')
    expect(btn.className).not.toMatch(/hover:bg-|text-fg/)
    act(() => btn.click())
    expect(q('cs')!.className).not.toContain('bg-bg-elev')
  })
})
