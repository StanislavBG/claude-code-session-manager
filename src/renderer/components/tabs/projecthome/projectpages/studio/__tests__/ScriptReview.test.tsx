/** @vitest-environment jsdom */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { ScriptReview, type ScriptReviewProps } from '../ScriptReview'
import type { VideoScript } from '../videoScript'

const SCRIPT: VideoScript = {
  contract: 'video-script/v1',
  claims: [
    { id: 'c1', text: 'It runs sessions', source: 'README.md', ref: '' },
    { id: 'c2', text: 'Other', source: 'x', ref: '' },
  ],
  lines: [
    { id: 'l1', text: 'One window.', claimId: 'c1', keystone: 'Hook', seconds: 1 },
    { id: 'l2', text: 'Two.', claimId: 'c2', keystone: 'Reveal', seconds: 2 },
  ],
}

let root: Root | null = null
let container: HTMLDivElement | null = null
let opener: HTMLButtonElement | null = null
afterEach(() => {
  act(() => root?.unmount())
  root = null
  container?.remove()
  opener?.remove()
  container = opener = null
})

const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)!

function mount(over: Partial<ScriptReviewProps> = {}) {
  const onChange = vi.fn<(s: VideoScript) => void>()
  const onClose = vi.fn()
  opener = document.createElement('button')
  document.body.appendChild(opener)
  opener.focus()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() =>
    root!.render(
      <ScriptReview
        title="Demo"
        stateText="Ready"
        script={SCRIPT}
        readOnly={false}
        lengthS={30}
        showCaption={false}
        images={[]}
        onChange={onChange}
        onHear={vi.fn()}
        hearingId={null}
        canHear
        redraftOpen={false}
        onRedraftOpen={vi.fn()}
        note=""
        onNote={vi.fn()}
        status={<span>status</span>}
        actions={<button type="button" data-testid="act">Approve</button>}
        onClose={onClose}
        {...over}
      />,
    ),
  )
  return { onChange, onClose }
}

const key = (k: string, init: KeyboardEventInit = {}) =>
  act(() => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init }))
  })

describe('ScriptReview', () => {
  it('renders both panes in a labelled modal dialog', () => {
    mount()
    const d = q('script-review')
    expect(d.getAttribute('role')).toBe('dialog')
    expect(d.getAttribute('aria-modal')).toBe('true')
    expect(d.getAttribute('aria-label')).toContain('Demo')
    expect(d.parentElement).toBe(document.body)
    expect(q('script-review-left')).toBeTruthy()
    expect(q('script-review-right')).toBeTruthy()
    expect(q('act').textContent).toBe('Approve')
  })

  it('stacks with the script first below 900px', () => {
    mount()
    expect(q('script-review-right').className).toContain('order-first min-[900px]:order-none')
    expect(q('script-review-left').parentElement!.className).toContain('min-[900px]:grid-cols-2')
  })

  it('an edit calls onChange', () => {
    const { onChange } = mount()
    const ta = document.querySelector<HTMLTextAreaElement>('[data-testid="script-line-text"]')!
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    act(() => {
      set.call(ta, 'Changed')
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(onChange).toHaveBeenCalled()
  })

  it('the Claims tab shows claims and clicking one highlights its lines', () => {
    mount()
    act(() => q('script-review-tab-claims').click())
    const claims = document.querySelectorAll<HTMLElement>('[data-testid="script-claim"]')
    expect(claims).toHaveLength(2)
    const lit = (id: string) =>
      document.querySelector(`[data-testid="script-line"][data-line="${id}"]`)!.classList.contains('ring-accent')
    expect(lit('l1')).toBe(false)
    act(() => claims[0].click())
    expect(claims[0].getAttribute('aria-pressed')).toBe('true')
    expect(lit('l1')).toBe(true)
    expect(lit('l2')).toBe(false)
    act(() => claims[0].click())
    expect(lit('l1')).toBe(false)
  })

  it('pads the storyboard pane while it still fills the column', () => {
    mount()
    const wrapper = q('script-review-left').querySelector('[role="tablist"]')!.nextElementSibling!
    expect(Array.from(wrapper.classList)).toEqual(expect.arrayContaining(['min-h-0', 'flex-1', 'p-4']))
  })

  it('Escape and the exit button close; a composing Escape does not', () => {
    const { onClose } = mount()
    key('Escape', { isComposing: true })
    expect(onClose).not.toHaveBeenCalled()
    key('Escape')
    expect(onClose).toHaveBeenCalledTimes(1)
    act(() => q('script-review-close').click())
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('Tab wraps at both ends', () => {
    mount()
    const items = Array.from(
      q('script-review').querySelectorAll<HTMLElement>('button, textarea, input, select, a[href], [tabindex]:not([tabindex="-1"])'),
    ).filter((e) => !(e as HTMLButtonElement).disabled)
    const first = items[0]
    const last = items[items.length - 1]
    last.focus()
    key('Tab')
    expect(document.activeElement).toBe(first)
    first.focus()
    key('Tab', { shiftKey: true })
    expect(document.activeElement).toBe(last)
  })

  it('readOnly passes through to the lines', () => {
    mount({ readOnly: true })
    const areas = document.querySelectorAll<HTMLTextAreaElement>('[data-testid="script-line-text"]')
    expect(areas.length).toBeGreaterThan(0)
    expect(Array.from(areas).every((a) => a.readOnly)).toBe(true)
  })

  it('restores focus on unmount', () => {
    mount()
    expect(document.activeElement).toBe(q('script-review'))
    act(() => root!.unmount())
    root = null
    expect(document.activeElement).toBe(opener)
  })
})
