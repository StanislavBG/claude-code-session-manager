// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { Choice } from '../Choice'

let root: Root | null = null
let c: HTMLDivElement
function mount(props: Record<string, unknown>) {
  c = document.createElement('div'); document.body.appendChild(c); root = createRoot(c)
  act(() => root!.render(createElement(Choice, { options: ['a', 'b'], value: 'a', onChange: () => {}, ...props })))
}
afterEach(() => { act(() => root?.unmount()); c.remove() })

describe('Choice', () => {
  it('defaults: no testid, pills enabled', () => {
    mount({})
    expect(c.querySelector('[data-testid]')).toBeNull()
    c.querySelectorAll('button').forEach((b) => { expect(b.disabled).toBe(false); expect(b.className).not.toContain('opacity-40') })
  })
  it('testId on wrapper; disabled disables every pill', () => {
    mount({ testId: 'pick', disabled: true })
    expect(c.querySelector('[data-testid="pick"]')).toBe(c.firstElementChild)
    const bs = c.querySelectorAll('button')
    expect(bs.length).toBe(2)
    bs.forEach((b) => { expect(b.disabled).toBe(true); expect(b.className).toContain('opacity-40'); expect(b.className).toContain('cursor-not-allowed') })
  })
  it('role=group with aria-label; pills carry aria-pressed', () => {
    mount({ ariaLabel: 'Pick one' })
    const g = c.firstElementChild!
    expect(g.getAttribute('role')).toBe('group')
    expect(g.getAttribute('aria-label')).toBe('Pick one')
    const bs = c.querySelectorAll('button')
    expect(bs[0].getAttribute('aria-pressed')).toBe('true')
    expect(bs[1].getAttribute('aria-pressed')).toBe('false')
  })
})
