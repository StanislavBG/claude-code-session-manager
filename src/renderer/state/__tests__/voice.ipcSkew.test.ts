// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest'

const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }

async function load(err: Error) {
  vi.resetModules()
  ;(window as unknown as { api: unknown }).api = { ambient: { status: vi.fn().mockRejectedValue(err) } }
  const toastMod = await import('../toast')
  toastMod.useToast.setState({ toasts: [] } as never)
  const skew = await import('../../lib/ipcSkew')
  const logger = await import('../../lib/logger')
  const warn = vi.spyOn(logger.log, 'warn')
  await import('../voice')
  await flush()
  const restart = () => toastMod.useToast.getState().toasts.filter((t) => t.message === skew.RESTART_REQUIRED_MESSAGE).length
  return { restart, warn, skew, toastMod }
}

describe('voice ambient.status IPC skew', () => {
  beforeEach(() => { vi.restoreAllMocks() })
  it('no-handler rejection raises the restart toast once', async () => {
    const { restart, warn, skew } = await load(new Error('No handler registered for ambient:status'))
    expect(restart()).toBe(1)
    expect(warn).not.toHaveBeenCalledWith('voice', 'ambient.status failed', expect.anything())
    skew.handleIpcSkew(new Error('No handler registered for ambient:status'))
    expect(restart()).toBe(1)
  })
  it('other rejection only warns', async () => {
    const { restart, warn, toastMod } = await load(new Error('boom'))
    expect(restart()).toBe(0)
    expect(toastMod.useToast.getState().toasts.length).toBe(0)
    expect(warn).toHaveBeenCalledWith('voice', 'ambient.status failed', { error: 'boom' })
  })
})
