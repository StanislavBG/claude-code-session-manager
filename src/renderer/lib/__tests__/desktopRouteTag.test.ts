import { describe, it, expect, vi, beforeEach } from 'vitest'

const info = vi.hoisted(() => vi.fn())
vi.mock('../logger', () => ({ log: { info, warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
vi.mock('../../state/toast', () => ({ toast: { info: vi.fn(), error: vi.fn() } }))

function install() {
  vi.stubGlobal('window', {
    api: {
      desktop: {
        getSettings: vi.fn().mockResolvedValue({ ok: true, settings: { enabled: true, defaultMode: 'auto' } }),
        runTask: vi.fn().mockResolvedValue({ ok: true }),
      },
    },
  })
}

describe('routeDesktopTask log tag', () => {
  beforeEach(() => { info.mockClear(); vi.unstubAllGlobals(); install() })

  it("typed composer path ('refuse') logs under 'desktop'", async () => {
    const { routeDesktopTask } = await import('../desktopRoute')
    await routeDesktopTask('open notes', { onDisabled: 'refuse', tag: 'desktop' })
    expect(info).toHaveBeenCalledWith('desktop', 'desktop-task', { task: 'open notes' })
    expect(info).not.toHaveBeenCalledWith('voice', expect.anything(), expect.anything())
  })

  it("voice path logs under 'voice'", async () => {
    const { routeDesktopTask } = await import('../desktopRoute')
    await routeDesktopTask('open notes', { onDisabled: 'fallthrough', tag: 'voice' })
    expect(info).toHaveBeenCalledWith('voice', 'desktop-task', { task: 'open notes' })
  })
})
