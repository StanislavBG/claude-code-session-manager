/** @vitest-environment jsdom */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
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

describe('StoryboardViewer zoom position', () => {
  // A 2880x2850 sheet fitted to a 600px wide, 400px high area at (100, 50).
  const AREA = { left: 100, top: 50, width: 600, height: 400 }
  const FITTED = { left: 100, top: 50, width: 600, height: 600 }
  let imageRect = FITTED

  beforeEach(() => {
    imageRect = FITTED
    vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(2880)
    vi.spyOn(HTMLImageElement.prototype, 'naturalHeight', 'get').mockReturnValue(2850)
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(AREA.width)
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(AREA.height)
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const r = this.getAttribute('data-testid') === 'storyboard-main' ? imageRect : AREA
      return new DOMRect(r.left, r.top, r.width, r.height)
    })
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  const clickAt = (clientX: number, clientY: number) =>
    act(() => void tid('storyboard-main')!.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX, clientY })))
  const scroll = () => [tid('storyboard-area')!.scrollLeft, tid('storyboard-area')!.scrollTop]

  it('centres the clicked point', () => {
    render(IMGS)
    clickAt(400, 200) // half across, a quarter down
    expect(scroll()).toEqual([1440 - 300, 712.5 - 200])
  })

  it('clamps a click near the top-left edge to 0', () => {
    render(IMGS)
    clickAt(110, 55)
    expect(scroll()).toEqual([0, 0])
  })

  it('keeps a click outside the picture within its far edge', () => {
    render(IMGS)
    clickAt(5000, 5000)
    expect(scroll()).toEqual([2880 - 300, 2850 - 200])
  })

  it('centres the zoom button on the visible part of the picture', () => {
    imageRect = { ...FITTED, top: -150 } // scrolled 200px: 200-600 of 600 is visible
    render(IMGS)
    click(tid('storyboard-zoom'))
    const [left, top] = scroll()
    expect(left).toBe(1440 - 300)
    expect(top).toBeCloseTo((400 / 600) * 2850 - 200)
  })

  it('resets on returning to fit', () => {
    render(IMGS)
    clickAt(400, 200)
    expect(scroll()).not.toEqual([0, 0])
    click(tid('storyboard-zoom'))
    expect(scroll()).toEqual([0, 0])
  })

  it('resets when another picture is selected in fit mode', () => {
    render(IMGS)
    tid('storyboard-area')!.scrollTop = 120
    click(btn('Next'))
    expect(scroll()).toEqual([0, 0])
  })

  it('does not move the scroll on an equal-content rerender', () => {
    render(IMGS)
    clickAt(400, 200)
    tid('storyboard-area')!.scrollLeft = 33
    tid('storyboard-area')!.scrollTop = 77
    render(IMGS.map((i) => ({ ...i })))
    expect(scroll()).toEqual([33, 77])
  })

  it.each(['storyboard-main', 'storyboard-zoom'])('%s stays at 0 when the picture has no size yet', (id) => {
    imageRect = { ...FITTED, width: 0, height: 0 }
    render(IMGS)
    if (id === 'storyboard-main') clickAt(400, 200)
    else click(tid(id))
    expect(tid('storyboard-main')!.className).toContain('max-w-none')
    expect(scroll()).toEqual([0, 0])
  })

  it('leaves the empty message margin to the pane', () => {
    render([])
    expect(tid('storyboard-empty')!.classList.contains('p-4')).toBe(false)
  })
})
