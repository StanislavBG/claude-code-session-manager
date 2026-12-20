import { describe, it, expect, vi, beforeEach } from 'vitest'
import { refusalText } from '../desktopRefusals'

const error = vi.hoisted(() => vi.fn())
vi.mock('../logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
vi.mock('../../state/toast', () => ({ toast: { info: vi.fn(), error } }))

function install(runResult: unknown) {
  vi.stubGlobal('window', {
    api: {
      desktop: {
        getSettings: vi.fn().mockResolvedValue({ ok: true, settings: { enabled: true, defaultMode: 'auto' } }),
        runTask: vi.fn().mockResolvedValue(runResult),
      },
    },
  })
}

describe('routeDesktopTask refuse-mode failure text', () => {
  beforeEach(() => { error.mockClear(); vi.unstubAllGlobals() })

  it('no message → plain refusal sentence, not the raw code', async () => {
    install({ ok: false, reason: 'busy' })
    const { routeDesktopTask } = await import('../desktopRoute')
    await routeDesktopTask('open notes', { onDisabled: 'refuse', tag: 'desktop' })
    expect(error).toHaveBeenCalledWith(refusalText('busy'))
    expect(error.mock.calls[0][0]).not.toBe('busy')
  })

  it('message still wins', async () => {
    install({ ok: false, reason: 'busy', message: 'custom' })
    const { routeDesktopTask } = await import('../desktopRoute')
    await routeDesktopTask('open notes', { onDisabled: 'refuse', tag: 'desktop' })
    expect(error).toHaveBeenCalledWith('custom')
  })
})
