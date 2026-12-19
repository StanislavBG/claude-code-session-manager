import { describe, it, expect, vi } from 'vitest'

/** Only a human composer submit routes 'computer, …' to desktop control —
 *  useChat.send itself never does, whatever the origin. */
const desktop = vi.hoisted(() => ({
  getSettings: vi.fn(async () => ({ ok: true, settings: { enabled: true, defaultMode: 'local' } })),
  runTask: vi.fn(async () => ({ ok: true })),
}))
vi.hoisted(() => {
  const anyFn = (): unknown => new Proxy(() => {}, {
    get: (_t, k) => (k === 'then' ? undefined : anyFn()),
    apply: () => Promise.resolve({ ok: true }),
  })
  const api = new Proxy({} as Record<string, unknown>, {
    get: (_t, k) => (k === 'desktop' ? desktop : anyFn()),
  })
  ;(globalThis as any).window = { api, addEventListener: () => {}, removeEventListener: () => {} }
})
import { useChat } from '../chat'

describe('useChat.send never routes to desktop control', () => {
  it.each(['external', 'question-reply'] as const)('origin %s', async (origin) => {
    try {
      useChat.getState().send({ tabId: `t-${origin}`, sessionId: 's', cwd: '/x', prompt: 'computer, open gedit', origin } as any)
    } catch { /* stubbed api surface may be incomplete; only the desktop call matters */ }
    await new Promise((r) => setTimeout(r, 0))
    expect(desktop.runTask).not.toHaveBeenCalled()
    expect(desktop.getSettings).not.toHaveBeenCalled()
  })
})
