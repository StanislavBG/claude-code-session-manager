// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { DesktopControlSection, reasonText, isLocalProvider } from '../DesktopControlSection'
import { useToast } from '../../state/toast'

let container: HTMLDivElement
let root: Root
const settings = { enabled: false, provider: '', defaultMode: 'dry-run', hostedConsent: false }

function mkApi(over: Record<string, unknown> = {}, statusOver: Record<string, unknown> = {}) {
  const api = {
    status: vi.fn().mockResolvedValue({ ok: true, enabled: false, installed: false, tag: 'v1.2.3', brainRunning: false, taskRunning: false, platform: 'linux', modes: ['dry-run', 'guide'], ...statusOver }),
    getSettings: vi.fn().mockResolvedValue({ ok: true, settings }),
    setSettings: vi.fn().mockResolvedValue({ ok: true, settings: { ...settings, enabled: true } }),
    install: vi.fn().mockResolvedValue({ ok: true }),
    runTask: vi.fn(),
    stopTask: vi.fn().mockResolvedValue({ ok: true }),
    remove: vi.fn().mockResolvedValue({ ok: true, removed: ['/h/.freefall'], failed: [] }),
    ...over,
  }
  ;(window as unknown as { api: unknown }).api = { desktop: api }
  return api
}
const q = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null
const flush = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve() })
async function mountOpen() {
  act(() => root.render(createElement(DesktopControlSection)))
  act(() => q('desktop-control-toggle')!.click())
  await flush()
}

let show: ReturnType<typeof vi.fn>
beforeEach(() => {
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container)
  show = vi.fn(); useToast.setState({ show } as never)
})
afterEach(() => { act(() => root.unmount()); container.remove() })

describe('DesktopControlSection', () => {
  it('is collapsed by default and does not call the api', () => {
    const api = mkApi()
    act(() => root.render(createElement(DesktopControlSection)))
    expect(q('desktop-control-section')).not.toBeNull()
    expect(q('desktop-control-body')).toBeNull()
    expect(api.status).not.toHaveBeenCalled()
  })
  it('expanding shows tag and status', async () => {
    mkApi({}, { reason: 'unsupported-platform', pinnedTag: 'v1.2.3' })
    await mountOpen()
    expect(q('desktop-control-tag')!.textContent).toBe('Pinned release v1.2.3')
    expect(q('desktop-control-installed')).toBeNull()
    expect(q('desktop-control-status')!.textContent).toContain('Not installed')
    expect(q('desktop-control-status')!.textContent).toContain('not supported')
    expect(container.textContent).toContain('Off by default. Runs on this computer only; agents in scheduled jobs can never use it.')
    expect(container.textContent).toContain('Local models (ollama:, lmstudio:, vllm:) keep screen images on this computer; any other provider receives them.')
    expect(container.textContent).toContain('ollama pull qwen3-vl:4b-instruct')
    expect(container.textContent).toContain('qwen3-vl:8b-instruct')
    expect(container.textContent).toContain('far slower without a GPU')
  })
  it('no pinned line without pinnedTag; installed tag when installed', async () => {
    mkApi({}, { installed: true })
    await mountOpen()
    expect(q('desktop-control-tag')).toBeNull()
    expect(q('desktop-control-installed')!.textContent).toBe('Installed v1.2.3')
  })
  it('isLocalProvider', () => {
    expect(isLocalProvider('ollama:qwen3-vl:4b-instruct')).toBe(true)
    expect(isLocalProvider('lmstudio:x')).toBe(true)
    expect(isLocalProvider('vllm:qwen')).toBe(true)
    expect(isLocalProvider('openai:gpt-5')).toBe(false)
    expect(isLocalProvider('')).toBe(false)
  })
  it('consent row not rendered while settings are loading', async () => {
    mkApi({ getSettings: vi.fn().mockReturnValue(new Promise(() => {})) })
    await mountOpen()
    expect(q('desktop-control-consent')).toBeNull()
  })
  it('every toggle has an accessible name', async () => {
    mkApi()
    await mountOpen()
    const sw = Array.from(container.querySelectorAll('[role="switch"]'))
    expect(sw.length).toBeGreaterThanOrEqual(2)
    sw.forEach((b) => expect(b.getAttribute('aria-label') || '').not.toBe(''))
  })
  it('consent hidden for a local provider', async () => {
    mkApi({ getSettings: vi.fn().mockResolvedValue({ ok: true, settings: { ...settings, provider: 'ollama:m' } }) })
    await mountOpen()
    expect(q('desktop-control-consent')).toBeNull()
  })
  it('status says Idle when installed and not running, never Stopped', async () => {
    mkApi({}, { installed: true })
    await mountOpen()
    expect(q('desktop-control-status')!.textContent!.startsWith('Installed')).toBe(true)
    expect(q('desktop-control-status')!.textContent).toContain('Idle')
    expect(q('desktop-control-status')!.textContent).not.toContain('Stopped')
  })
  it('reasonText maps codes to plain sentences', () => {
    expect(reasonText('port-in-use')).toBe('Another program is using the port desktop control needs.')
    expect(reasonText('hosted-provider-needs-consent')).toContain('hosted provider')
    expect(reasonText('weird-code')).not.toContain('weird-code')
  })
  it('port-in-use toast is plain text', async () => {
    mkApi({ stopTask: vi.fn().mockResolvedValue({ ok: false, reason: 'port-in-use' }) })
    await mountOpen()
    act(() => q('desktop-control-stop')!.click())
    await flush()
    expect(show).toHaveBeenCalledWith('error', 'Another program is using the port desktop control needs.')
  })
  it('enabling calls setSettings', async () => {
    const api = mkApi()
    await mountOpen()
    act(() => q('desktop-control-enable')!.click())
    await flush()
    expect(api.setSettings).toHaveBeenCalledWith({ enabled: true })
  })
  it('install failure toasts', async () => {
    mkApi({ install: vi.fn().mockResolvedValue({ ok: false, reason: 'download-failed' }) })
    await mountOpen()
    act(() => q('desktop-control-install')!.click())
    await flush()
    expect(show).toHaveBeenCalledWith('error', reasonText('download-failed'))
    expect(show.mock.calls[0][1]).not.toContain('download-failed')
  })
  it('status rejection shows Unavailable + Retry, toasts once', async () => {
    const api = mkApi({ status: vi.fn().mockRejectedValue(new Error('x')) })
    await mountOpen()
    expect(q('desktop-control-unavailable')!.textContent).toContain('Desktop control unavailable')
    act(() => q('desktop-control-retry')!.click())
    await flush()
    expect(api.status).toHaveBeenCalledTimes(2)
    expect(show).toHaveBeenCalledTimes(1)
  })
  it('empty modes disables the select', async () => {
    mkApi({}, { modes: [] })
    await mountOpen()
    const sel = q('desktop-control-mode')!
    expect(sel.getAttribute('aria-disabled')).toBe('true')
    expect(sel.textContent).toContain('Not available on this computer')
  })
  describe('on a Mac', () => {
    const on = { getSettings: vi.fn().mockResolvedValue({ ok: true, settings: { ...settings, enabled: true } }) }
    const button = (id: string) => q(id) as HTMLButtonElement
    const typeTask = () => act(() => {
      const el = q('desktop-control-run-text') as HTMLInputElement
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, 'open the calculator')
      el.dispatchEvent(new Event('input', { bubbles: true }))
    })

    it('not installed: Install works, Run waits for it', async () => {
      const api = mkApi(on, { platform: 'darwin', tag: null, ready: false, reason: 'not-installed' })
      await mountOpen(); typeTask()
      expect(q('desktop-control-status')!.textContent).toContain('Not installed')
      expect(q('desktop-control-problems')).toBeNull()
      expect(button('desktop-control-run').disabled).toBe(true)
      expect(q('desktop-control-run-disabled')!.textContent).toBe('Install first')
      expect(button('desktop-control-install').disabled).toBe(false)
      act(() => button('desktop-control-install').click())
      await flush()
      expect(api.install).toHaveBeenCalledTimes(1)
    })
    it('installed with two missing permissions: lists both sentences', async () => {
      mkApi(on, { platform: 'darwin', installed: true, ready: false, readiness: { problems: [{ code: 'screen-recording-off' }, { code: 'accessibility-off' }] } })
      await mountOpen(); typeTask()
      expect(Array.from(q('desktop-control-problems')!.querySelectorAll('li')).map((li) => li.textContent))
        .toEqual([reasonText('screen-recording-off'), reasonText('accessibility-off')])
      expect(q('desktop-control-problem-accessibility-off')!.textContent).toContain('Privacy & Security > Accessibility')
      // Run stays on: a refused run is what makes macOS show its permission prompts.
      expect(button('desktop-control-run').disabled).toBe(false)
    })
    it('installed and ready: Run starts the task, no problems listed', async () => {
      const api = mkApi({ ...on, runTask: vi.fn().mockResolvedValue({ ok: true, outcome: 'done' }) }, { platform: 'darwin', installed: true, ready: true, readiness: { problems: [] } })
      await mountOpen(); typeTask()
      expect(q('desktop-control-status')!.textContent).toBe('Installed · Idle')
      expect(q('desktop-control-problems')).toBeNull()
      expect(q('desktop-control-run-disabled')).toBeNull()
      act(() => button('desktop-control-run').click())
      await flush()
      expect(api.runTask).toHaveBeenCalledWith({ text: 'open the calculator', mode: 'dry-run' })
    })
    it.each(['mac-embedded-kernel-pending', 'mac-intel-unsupported', 'mac-os-too-old'])('unsupported (%s): says why, Install and Run disabled, Stop stays', async (reason) => {
      mkApi(on, { platform: 'darwin', installed: false, tag: null, ready: false, modes: [], reason })
      await mountOpen(); typeTask()
      expect(q('desktop-control-status')!.textContent).toBe(reasonText(reason))
      expect(button('desktop-control-install').disabled).toBe(true)
      expect(button('desktop-control-run').disabled).toBe(true)
      expect(q('desktop-control-run-disabled')).toBeNull()
      expect(button('desktop-control-stop').disabled).toBe(false)
    })
  })
  it('unknown codes never leak', () => {
    expect(reasonText('macos-use-freefall-app')).not.toContain('macos-use')
    expect(reasonText('zz-code')).not.toContain('zz-code')
  })
  it('Remove asks to confirm, calls remove, toasts what was removed', async () => {
    const api = mkApi()
    await mountOpen()
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    act(() => q('desktop-control-remove')!.click())
    await flush()
    expect(api.remove).not.toHaveBeenCalled()
    confirm.mockReturnValue(true)
    act(() => q('desktop-control-remove')!.click())
    await flush()
    expect(api.remove).toHaveBeenCalledTimes(1)
    expect(show).toHaveBeenCalledWith('info', 'Removed: /h/.freefall')
    confirm.mockRestore()
  })
  it('Remove lists failures as an error toast', async () => {
    mkApi({ remove: vi.fn().mockResolvedValue({ ok: false, removed: [], failed: [{ path: '/h/.freefall', error: 'EBUSY' }] }) })
    await mountOpen()
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    act(() => q('desktop-control-remove')!.click())
    await flush()
    expect(show).toHaveBeenCalledWith('error', 'Nothing to remove. Could not remove: /h/.freefall')
    confirm.mockRestore()
  })

  describe('Run a task row', () => {
    const on = { ...settings, enabled: true }
    const mkRun = (runTask: unknown, sOver: Record<string, unknown> = {}, stOver: Record<string, unknown> = {}) =>
      mkApi({ getSettings: vi.fn().mockResolvedValue({ ok: true, settings: { ...on, ...sOver } }), runTask }, { installed: true, ...stOver })
    const input = () => q('desktop-control-run-text') as HTMLInputElement
    const btn = () => q('desktop-control-run') as HTMLButtonElement
    const type = (v: string) => act(() => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      set.call(input(), v); input().dispatchEvent(new Event('input', { bubbles: true }))
    })

    it('renders after Enable with hint', async () => {
      mkRun(vi.fn())
      await mountOpen()
      const row = q('desktop-control-run-row')!
      expect(row.textContent).toContain('Run a task')
      expect(row.textContent).toContain('Default mode')
      expect(row.textContent).toContain('computer, …')
      expect(row.textContent).toContain('by voice')
      expect(input().placeholder).toBe('open the calculator')
      expect(btn().textContent).toBe('Run')
      expect(row.previousElementSibling!.contains(q('desktop-control-enable'))).toBe(true)
    })
    it('Run calls runTask and clears the input', async () => {
      const api = mkRun(vi.fn().mockResolvedValue({ ok: true, outcome: 'done' }))
      await mountOpen()
      type('open the calculator')
      act(() => btn().click())
      await flush()
      expect(api.runTask).toHaveBeenCalledWith({ text: 'open the calculator', mode: 'dry-run' })
      expect(input().value).toBe('')
    })
    it('Enter runs the same path', async () => {
      const api = mkRun(vi.fn().mockResolvedValue({ ok: true, outcome: 'done' }))
      await mountOpen()
      type('open the calculator')
      act(() => { input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
      await flush()
      expect(api.runTask).toHaveBeenCalledWith({ text: 'open the calculator', mode: 'dry-run' })
      expect(input().value).toBe('')
    })
    it('disabled when blank / enabled:false / installed:false, with reasons', async () => {
      mkRun(vi.fn())
      await mountOpen()
      expect(btn().disabled).toBe(true)
      type('x')
      expect(btn().disabled).toBe(false)
      expect(q('desktop-control-run-disabled')).toBeNull()
      act(() => root.unmount()); root = createRoot(container)
      mkRun(vi.fn(), { enabled: false })
      await mountOpen(); type('x')
      expect(btn().disabled).toBe(true)
      expect(q('desktop-control-run-disabled')!.textContent).toBe('Turn on desktop control first')
      act(() => root.unmount()); root = createRoot(container)
      mkRun(vi.fn(), {}, { installed: false })
      await mountOpen(); type('x')
      expect(btn().disabled).toBe(true)
      expect(q('desktop-control-run-disabled')!.textContent).toBe('Install first')
    })
    it('failure keeps text and toasts error', async () => {
      mkRun(vi.fn().mockResolvedValue({ ok: false, reason: 'busy' }))
      await mountOpen()
      type('open the calculator')
      act(() => btn().click())
      await flush()
      expect(input().value).toBe('open the calculator')
      expect(show.mock.calls.some((c) => c[0] === 'error')).toBe(true)
    })
    it('disabled while pending, re-enabled after resolve', async () => {
      let resolve!: (v: unknown) => void
      mkRun(vi.fn().mockReturnValue(new Promise((r) => { resolve = r })))
      await mountOpen(); type('x')
      act(() => btn().click()); await flush()
      expect(btn().disabled).toBe(true)
      await act(async () => { resolve({ ok: false, reason: 'busy' }) }); await flush()
      expect(btn().disabled).toBe(false)
    })
    it('re-enabled after reject', async () => {
      let reject!: (e: unknown) => void
      mkRun(vi.fn().mockReturnValue(new Promise((_r, j) => { reject = j })))
      await mountOpen(); type('x')
      act(() => btn().click()); await flush()
      expect(btn().disabled).toBe(true)
      await act(async () => { reject(new Error('boom')) }); await flush()
      expect(btn().disabled).toBe(false)
    })
  })
})
