// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { PersonaUpgradeNotice } from '../PersonaUpgradeNotice'
import type { AgentPersona } from '../../../../../preload/api'
import { toast } from '../../../../state/toast'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const base = { name: 'architect', body: 'a\nb', upgrade: { installedVersion: 6, bundledVersion: 8, edited: true, bundledBody: 'a\nc' } } as unknown as AgentPersona
let host: HTMLElement
let root: Root
const take = vi.fn()
const dismiss = vi.fn()
const onDone = vi.fn()
const retireFn = vi.fn()
const dismissRetire = vi.fn()

const mount = async (p: AgentPersona) => {
  await act(async () => { root.render(createElement(PersonaUpgradeNotice, { persona: p, onDone })) })
}
const click = async (id: string) => {
  await act(async () => { (host.querySelector(`[data-testid="${id}"]`) as HTMLElement).click() })
}

beforeEach(() => {
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host)
  take.mockReset().mockResolvedValue({ backupPath: '/b/x.md', seedVersion: 8 })
  dismiss.mockReset().mockResolvedValue({ ok: true })
  onDone.mockReset()
  ;(window as unknown as { api: unknown }).api = { agents: { takeBundledPersona: take, dismissPersonaUpgrade: dismiss, retirePersona: retireFn, dismissPersonaRetire: dismissRetire } }
  retireFn.mockReset().mockResolvedValue({ backupPath: '/b' }); dismissRetire.mockReset().mockResolvedValue({ ok: true })
})
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks() })

describe('PersonaUpgradeNotice', () => {
  it('shows versions and kept-edits copy', async () => {
    await mount(base)
    const t = host.querySelector('[data-testid="persona-upgrade-notice"]')?.textContent ?? ''
    expect(t).toContain('v6')
    expect(t).toContain('v8')
    expect(t).toContain('edits were kept')
    expect(host.querySelector('details')).toBeTruthy()
  })
  it('Take calls takeBundledPersona then onDone', async () => {
    await mount(base)
    await click('persona-upgrade-take')
    expect(take).toHaveBeenCalledWith({ name: 'architect' })
    expect(onDone).toHaveBeenCalled()
  })
  it('Keep dismisses with bundledVersion', async () => {
    await mount(base)
    await click('persona-upgrade-keep')
    expect(dismiss).toHaveBeenCalledWith({ name: 'architect', bundledVersion: 8 })
    expect(onDone).toHaveBeenCalled()
  })
  it('toasts error on rejection', async () => {
    take.mockRejectedValue(new Error('boom'))
    const err = vi.spyOn(toast, 'error')
    await mount(base)
    await click('persona-upgrade-take')
    expect(err).toHaveBeenCalledWith('boom')
    expect(onDone).not.toHaveBeenCalled()
  })
  const isDisabled = (id: string) => (host.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement).disabled
  it.each([
    ['persona-upgrade-take', take, { backupPath: '/b/x.md', seedVersion: 8 }],
    ['persona-upgrade-keep', dismiss, { ok: true }],
  ] as const)('disables both buttons while %s is pending', async (id, fn, value) => {
    let resolve!: (v: unknown) => void
    fn.mockReturnValue(new Promise((r) => { resolve = r }))
    await mount(base)
    await click(id)
    expect(isDisabled('persona-upgrade-take')).toBe(true)
    expect(isDisabled('persona-upgrade-keep')).toBe(true)
    expect(onDone).not.toHaveBeenCalled()
    await act(async () => { resolve(value) })
    expect(onDone).toHaveBeenCalledTimes(1)
  })
  it('renders nothing when upgrade is null', async () => {
    await mount({ ...base, upgrade: null })
    expect(host.querySelector('[data-testid="persona-upgrade-notice"]')).toBeNull()
  })
  const ret = (r: object, up: unknown = null) => ({ ...base, upgrade: up, retire: { kind: 'retired', replacedBy: 'sm', edited: false, ...r } }) as unknown as AgentPersona
  it('upgrade wins over retire', async () => {
    await mount(ret({}, base.upgrade))
    expect(host.querySelector('[data-testid="persona-upgrade-notice"]')).toBeTruthy()
    expect(host.querySelector('[data-testid="persona-retire-notice"]')).toBeNull()
  })
  it('retire notice: Remove calls retirePersona, Keep calls dismissPersonaRetire', async () => {
    await mount(ret({}))
    const t = host.querySelector('[data-testid="persona-retire-notice"]')!.textContent
    expect(t).toContain('replaced by sm'); expect(t).toContain('backup')
    expect(host.querySelector('[data-testid="persona-retire-remove"]')!.textContent).toBe('Remove (backup kept)')
    await click('persona-retire-remove')
    expect(retireFn).toHaveBeenCalledWith({ name: 'architect' })
    await click('persona-retire-keep')
    expect(dismissRetire).toHaveBeenCalledWith({ name: 'architect' })
    expect(onDone).toHaveBeenCalledTimes(2)
  })
  it('an edited copy says sm replaced it and that it is kept; it has Keep mine but no Remove', async () => {
    await mount(ret({ edited: true }))
    expect(host.textContent).toContain('replaced by sm')
    expect(host.textContent).toContain('it is kept')
    expect(host.querySelector('[data-testid="persona-retire-remove"]')).toBeNull()
    expect(host.querySelector('[data-testid="persona-retire-keep"]')).toBeTruthy()
  })
  it('retire error toasts', async () => {
    retireFn.mockRejectedValue(new Error('nope'))
    const { useToast } = await import('../../../../state/toast')
    const sp = vi.spyOn(useToast.getState(), 'show')
    await mount(ret({}))
    await click('persona-retire-remove')
    expect(sp).toHaveBeenCalledWith('error', 'nope')
    expect(onDone).not.toHaveBeenCalled()
  })
})
