/** @vitest-environment jsdom */
import { describe, it, expect, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { StoryboardViewer } from '../StoryboardViewer'

const IMGS = [
  { name: 'a', src: 'a.png' },
  { name: 'b', src: 'b.png' },
  { name: 'c', src: 'c.png' },
]

let root: Root | null = null
let container: HTMLDivElement | null = null
afterEach(() => {
  act(() => root?.unmount())
  root = null
  container?.remove()
  container = null
})

function render(images: { name: string; src: string }[]) {
  if (!container) {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  }
  act(() => root!.render(<StoryboardViewer images={images} />))
}
const tid = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)
const all = (id: string) => Array.from(document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`))
const btn = (label: string) =>
  Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((b) => b.textContent === label) ?? null
const click = (el: Element | null) => act(() => void el!.dispatchEvent(new MouseEvent('click', { bubbles: true })))
const mainSrc = () => tid('storyboard-main')!.getAttribute('src')

describe('StoryboardViewer', () => {
  it('walks next/previous within bounds', () => {
    render(IMGS)
    expect(mainSrc()).toBe('a.png')
    expect(btn('Previous')!.disabled).toBe(true)
    click(btn('Next'))
    click(btn('Next'))
    expect(mainSrc()).toBe('c.png')
    expect(btn('Next')!.disabled).toBe(true)
    click(btn('Previous'))
    expect(mainSrc()).toBe('b.png')
  })

  it('picks a thumbnail', () => {
    render(IMGS)
    const thumbs = all('storyboard-thumb')
    expect(thumbs).toHaveLength(3)
    click(thumbs[2])
    expect(mainSrc()).toBe('c.png')
    expect(all('storyboard-thumb')[2].getAttribute('aria-pressed')).toBe('true')
  })

  it('toggles zoom and resets on select', () => {
    render(IMGS)
    expect(tid('storyboard-main')!.className).toContain('w-full')
    expect(tid('storyboard-area')!.className).toContain('overflow-auto')
    click(tid('storyboard-zoom'))
    expect(tid('storyboard-main')!.className).toContain('max-w-none')
    click(tid('storyboard-main'))
    expect(tid('storyboard-main')!.className).toContain('w-full')
    click(tid('storyboard-zoom'))
    click(btn('Next'))
    expect(tid('storyboard-main')!.className).toContain('w-full')
  })

  it('single image has no strip or nav', () => {
    render([IMGS[0]])
    expect(tid('storyboard-main')).not.toBeNull()
    expect(all('storyboard-thumb')).toHaveLength(0)
    expect(btn('Next')).toBeNull()
    expect(btn('Previous')).toBeNull()
  })

  it('shows empty state', () => {
    render([])
    expect(tid('storyboard-empty')!.textContent).toBe('No storyboard pictures in this draft.')
  })

  it('drops a failed image and moves on; all failed shows empty', () => {
    render(IMGS.slice(0, 2))
    act(() => void tid('storyboard-main')!.dispatchEvent(new Event('error')))
    expect(mainSrc()).toBe('b.png')
    expect(btn('Next')).toBeNull()
    act(() => void tid('storyboard-main')!.dispatchEvent(new Event('error')))
    expect(tid('storyboard-empty')).not.toBeNull()
  })

  it('keeps selection in range when the list shrinks', () => {
    render(IMGS)
    click(btn('Next'))
    click(btn('Next'))
    render([IMGS[0]])
    expect(mainSrc()).toBe('a.png')
    expect(all('storyboard-thumb')).toHaveLength(0)
  })

  it('keeps selection and zoom on equal-content rerender', () => {
    render(IMGS)
    click(btn('Next'))
    click(tid('storyboard-zoom'))
    render(IMGS.map((i) => ({ ...i })))
    expect(mainSrc()).toBe('b.png')
    expect(tid('storyboard-main')!.className).toContain('max-w-none')
  })
})
