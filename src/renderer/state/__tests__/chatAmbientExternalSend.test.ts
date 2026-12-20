import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest'

/** chat:external-send with humanRelay 'ambient' is the owner's dictated words → origin 'human'. */
const h = vi.hoisted(() => {
  const state: { handler: ((e: any) => void) | null } = { handler: null }
  const anyFn = (): unknown => new Proxy(() => {}, {
    get: (_t, k) => (k === 'then' ? undefined : anyFn()),
    apply: () => Promise.resolve({ ok: true }),
  })
  const chat = new Proxy({} as Record<string, unknown>, {
    get: (_t, k) => (k === 'onExternalSend' ? (fn: (e: any) => void) => { state.handler = fn; return () => {} } : anyFn()),
  })
  const api = new Proxy({} as Record<string, unknown>, { get: (_t, k) => (k === 'chat' ? chat : anyFn()) })
  ;(globalThis as any).window = { api, addEventListener: () => {}, removeEventListener: () => {} }
  return state
})

// chat.ts registers onExternalSend once at module load. Under the shared-module
// 'pure' pool another file (toolTraceParity) could load chat first against its own
// window.api, leaving h.handler null. Reset + dynamic import binds it to this mock;
// vi.resetModules also keeps this file out of the pure (isolate:false) pool.
let useChat: typeof import('../chat').useChat
beforeAll(async () => {
  vi.resetModules()
  ;({ useChat } = await import('../chat'))
})

describe('onExternalSend humanRelay', () => {
  let send: ReturnType<typeof vi.fn>
  beforeEach(() => {
    send = vi.fn(() => ({ disposition: 'sent' }))
    useChat.setState({ send } as any)
  })
  it('ambient → send with origin human, no external flag', () => {
    h.handler!({ tabId: 't1', prompt: 'hi', sessionId: 's', cwd: '/c', humanRelay: 'ambient' })
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'hi', origin: 'human' }))
    expect(send.mock.calls[0][0].external).toBeUndefined()
  })
  it('absent → external: true', () => {
    h.handler!({ tabId: 't2', prompt: 'hi', sessionId: 's', cwd: '/c' })
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ external: true }))
    expect(send.mock.calls[0][0].origin).toBeUndefined()
  })
})
