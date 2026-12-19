// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import { LiveStep } from '../LiveStep'

let root: Root | null = null
let container: HTMLDivElement | null = null
function mount(el: React.ReactElement) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root!.render(el))
  return container
}
afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  root = null
  vi.useRealTimers()
})

describe('LiveStep', () => {
  it.each([[undefined], [Date.now() - 5000]])('Stop stays right-aligned (startedAt=%s)', (startedAt) => {
    const el = mount(createElement(LiveStep, { label: 'Working', startedAt, onStop: () => {} }))
    const trail = el.querySelector('[data-testid="chat-live-step-trail"]')!
    expect(trail.className).toContain('ml-auto')
    expect(trail.contains(el.querySelector('[data-testid="chat-live-step-stop"]'))).toBe(true)
    const elapsed = el.querySelector('[data-testid="chat-live-step-elapsed"]')
    if (typeof startedAt === 'number') {
      expect(trail.contains(elapsed)).toBe(true)
      expect(elapsed!.nextElementSibling?.getAttribute('data-testid')).toBe('chat-live-step-stop')
    } else expect(elapsed).toBeNull()
    expect(el.querySelectorAll('.ml-auto').length).toBe(1)
  })

  it('dot is fg and label is regular weight (render 05)', () => {
    const el = mount(createElement(LiveStep, { label: 'Working' }))
    const dot = el.querySelector('[data-testid="chat-live-step"] > span[aria-hidden="true"]')!
    expect(dot.className).toContain('bg-fg')
    expect(dot.className).not.toContain('bg-accent')
    const label = el.querySelector('[data-testid="chat-live-step-label"]')!
    expect(label.className).toContain('font-normal')
    expect(label.className).not.toContain('font-semibold')
  })

  it('ticks the elapsed m:ss timer every second', () => {
    vi.useFakeTimers()
    vi.setSystemTime(100_000)
    const el = mount(createElement(LiveStep, { label: 'Running tests', command: 'npm test', startedAt: 100_000 - 59_000 }))
    const elapsed = () => el.querySelector('[data-testid="chat-live-step-elapsed"]')!.textContent
    expect(elapsed()).toBe('0:59')
    act(() => { vi.advanceTimersByTime(1000) })
    expect(elapsed()).toBe('1:00')
    expect(el.querySelector('[data-testid="chat-live-step-command"]')!.textContent).toBe('npm test')
    expect(el.querySelector('[data-testid="chat-live-step-stop"]')).toBeNull()
  })

  it('shows Stop only with onStop and calls it', () => {
    const onStop = vi.fn()
    const el = mount(createElement(LiveStep, { label: 'Running Bash', startedAt: Date.now(), onStop }))
    const stop = el.querySelector<HTMLButtonElement>('[data-testid="chat-live-step-stop"]')!
    act(() => { stop.click() })
    expect(onStop).toHaveBeenCalled()
  })

  it('renders the Working… state with no command', () => {
    const el = mount(createElement(LiveStep, { label: 'Working…', startedAt: Date.now() }))
    expect(el.querySelector('[data-testid="chat-live-step-label"]')!.textContent).toBe('Working…')
    expect(el.querySelector('[data-testid="chat-live-step-command"]')).toBeNull()
  })

  it('renders no elapsed timer when startedAt is absent', () => {
    const el = mount(createElement(LiveStep, { label: 'Working…' }))
    expect(el.querySelector('[data-testid="chat-live-step"]')).not.toBeNull()
    expect(el.querySelector('[data-testid="chat-live-step-elapsed"]')).toBeNull()
  })
})
