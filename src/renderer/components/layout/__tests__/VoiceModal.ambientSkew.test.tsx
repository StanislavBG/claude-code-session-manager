// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { AmbientToggle } from '../VoiceModal'
import { __resetIpcSkewForTests, RESTART_REQUIRED_MESSAGE } from '../../../lib/ipcSkew'
import { useToast } from '../../../state/toast'

let root: Root; let el: HTMLDivElement
const msgs = () => useToast.getState().toasts.map((t) => t.message)
async function press(err: Error) {
  ;(window as unknown as { api: unknown }).api = { ambient: {
    status: vi.fn().mockResolvedValue({ ok: true, status: { enabled: false } }),
    onState: vi.fn(() => () => {}),
    setEnabled: vi.fn().mockRejectedValue(err),
  } }
  el = document.createElement('div'); document.body.appendChild(el); root = createRoot(el)
  await act(async () => { root.render(createElement(AmbientToggle)) })
  const input = el.querySelector('[data-testid="voice-ambient-toggle"]') as HTMLElement
  await act(async () => { input.click(); await Promise.resolve(); await Promise.resolve() })
}
beforeEach(() => { __resetIpcSkewForTests(); useToast.setState({ toasts: [] } as never) })
afterEach(() => { act(() => root.unmount()); el.remove() })

describe('AmbientToggle set-enabled IPC skew', () => {
  it('no-handler → single restart toast', async () => {
    await press(new Error('No handler registered for ambient:set-enabled'))
    expect(msgs()).toEqual([RESTART_REQUIRED_MESSAGE])
  })
  it('other error → today\'s Ambient Agent toast', async () => {
    await press(new Error('boom'))
    expect(msgs()).toEqual(['Ambient Agent: boom'])
  })
})
