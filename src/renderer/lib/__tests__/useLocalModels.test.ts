// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { useLocalModels } from '../useLocalModels'
import { __resetIpcSkewForTests, RESTART_REQUIRED_MESSAGE } from '../ipcSkew'
import { useToast } from '../../state/toast'

let root: Root; let el: HTMLDivElement
let seen: { reachable: boolean } | null = null
function Probe() { seen = useLocalModels().result; return null }
const restart = () => useToast.getState().toasts.filter((t) => t.message === RESTART_REQUIRED_MESSAGE).length
async function run(err: Error) {
  ;(window as unknown as { api: unknown }).api = { localModels: { list: vi.fn().mockRejectedValue(err) } }
  el = document.createElement('div'); root = createRoot(el)
  await act(async () => { root.render(createElement(Probe)) })
  await act(async () => { await Promise.resolve() })
}
beforeEach(() => { __resetIpcSkewForTests(); useToast.setState({ toasts: [] } as never); seen = null })
afterEach(() => { act(() => root.unmount()) })

describe('useLocalModels IPC skew', () => {
  it('no-handler → restart toast, EMPTY result', async () => {
    await run(new Error('No handler registered for localModels:list'))
    expect(restart()).toBe(1)
    expect(seen?.reachable).toBe(false)
  })
  it('other error → silent EMPTY', async () => {
    await run(new Error('boom'))
    expect(useToast.getState().toasts.length).toBe(0)
    expect(seen?.reachable).toBe(false)
  })
})
