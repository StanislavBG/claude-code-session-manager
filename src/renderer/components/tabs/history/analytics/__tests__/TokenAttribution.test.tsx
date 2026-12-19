// @vitest-environment jsdom
import { describe, it, expect, afterEach, afterAll, vi } from 'vitest'
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { TokenAttribution } from '../panels/TokenAttribution'
import { useToast } from '../../../../../state/toast'

const hadActEnv = Object.prototype.hasOwnProperty.call(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
const prevActEnv = (globalThis as any).IS_REACT_ACT_ENVIRONMENT
afterAll(() => {
  if (hadActEnv) (globalThis as any).IS_REACT_ACT_ENVIRONMENT = prevActEnv
  else delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT
})

let container: HTMLDivElement
let root: Root

const buckets = { lt5m: 0, lt1h: 0, gte1h: 0 }
function result(over: Record<string, unknown> = {}) {
  return {
    totals: { calls: 10, input: 1, cacheWrite: 2, cacheRead: 3, output: 4, costUsd: 5 },
    costShareByType: { input: 0.1, cacheWrite: 0.4, cacheRead: 0.3, output: 0.2 },
    costShareByKind: { job: 0.5, epic: 0.2, main: 0.1, task: 0.1, subagent: 0.1 },
    startupWriteShare: 0.25,
    coldTurns: { count: 3, costShare: 0.12, gapBuckets: buckets },
    gapBucketsByKind: { job: buckets, epic: buckets, main: buckets, task: buckets, subagent: buckets },
    findings: [
      { id: 'a', severity: 'warn', message: 'Startup heavy', sharePct: 25 },
      { id: 'b', severity: 'info', message: 'Fine', sharePct: 1 },
    ],
    ...over,
  }
}

async function mount(impl: () => Promise<unknown>) {
  const tokenAttribution = vi.fn(impl)
  ;(globalThis as any).window.api = { history: { tokenAttribution, onUpdated: vi.fn(() => () => {}) } }
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root.render(createElement(TokenAttribution))
    await Promise.resolve()
    await Promise.resolve()
  })
}

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  delete (globalThis as any).window?.api
})

const q = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null

describe('TokenAttribution', () => {
  it('renders shares, startup/cold lines and findings', async () => {
    await mount(async () => ({ ok: true, result: result() }))
    expect(q('token-attribution')!.textContent).toContain('Where your tokens go')
    expect(q('token-attribution-kind-job')!.textContent).toContain('50.0%')
    expect(q('token-attribution-kind-subagent')!.textContent).toContain('10.0%')
    expect(q('token-attribution-type-cacheWrite')!.textContent).toContain('40.0%')
    expect(q('token-attribution-startup')!.textContent).toContain('25.0%')
    expect(q('token-attribution-cold')!.textContent).toContain('12.0%')
    const rows = container.querySelectorAll('[data-testid="token-attribution-finding"]')
    expect(rows.length).toBe(2)
    expect((rows[0] as HTMLElement).dataset.severity).toBe('warn')
    expect(rows[0].className).toContain('amber')
    expect(rows[1].className).not.toContain('amber')
  })

  it('shows loading while pending', async () => {
    await mount(() => new Promise(() => {}))
    expect(q('token-attribution-loading')).not.toBeNull()
  })

  it('shows error inline and toasts', async () => {
    const show = vi.fn()
    useToast.setState({ show } as any)
    await mount(async () => ({ ok: false, error: 'boom' }))
    expect(q('token-attribution-error')!.textContent).toContain('Could not read usage')
    expect(show).toHaveBeenCalledWith('error', expect.stringContaining('boom'))
  })

  it('shows empty state', async () => {
    await mount(async () => ({ ok: true, result: result({ totals: { calls: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, costUsd: 0 } }) }))
    expect(q('token-attribution-empty')!.textContent).toBe('No usage in the last 7 days')
  })
})

// The ok variant cannot detect a missing `alive` guard under React 18 (no unmounted-setState
// warning); the {ok:false} and reject variants catch it via the toast spy.
describe('TokenAttribution unmount before resolve', () => {
  const variants: Array<[string, (res: (v: unknown) => void, rej: (e: unknown) => void) => void]> = [
    ['resolve ok', (res) => res({ ok: true, result: result() })],
    ['resolve {ok:false}', (res) => res({ ok: false, error: 'late' })],
    ['reject', (_res, rej) => rej(new Error('late'))],
  ]
  for (const [name, settle] of variants) {
    it(`${name}: no state update, toast, or warning`, async () => {
      const show = vi.fn()
      useToast.setState({ show } as any)
      ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
      const err = vi.spyOn(console, 'error').mockImplementation(() => {})
      let res!: (v: unknown) => void
      let rej!: (e: unknown) => void
      const p = new Promise((a, b) => { res = a; rej = b })
      const off = vi.fn()
      ;(globalThis as any).window.api = {
        history: { tokenAttribution: vi.fn(() => p), onUpdated: vi.fn(() => off) },
      }
      container = document.createElement('div')
      document.body.appendChild(container)
      root = createRoot(container)
      act(() => root.render(createElement(TokenAttribution)))
      act(() => root.unmount())
      await act(async () => {
        settle(res, rej)
        await p.catch(() => {})
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(show).not.toHaveBeenCalled()
      expect(err).not.toHaveBeenCalled()
      expect(off).toHaveBeenCalledTimes(1)
      err.mockRestore()
    })
  }
})
