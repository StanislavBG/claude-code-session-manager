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
    expect(el.querySelector('[data-testid="chat-live-step-stop"]')!.className).toContain('ml-auto')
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
