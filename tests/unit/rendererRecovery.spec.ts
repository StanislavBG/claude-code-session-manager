import { describe, it, expect, vi } from 'vitest'
import { createRequire } from 'node:module'
import { EventEmitter } from 'node:events'

const requireCjs = createRequire(import.meta.url)
const rr = requireCjs('../../src/main/lib/rendererRecovery.cjs')

function harness(state: { quitting?: boolean; windowAlive?: boolean } = {}) {
  let t = 0
  const policy = rr.createReloadPolicy({ now: () => t })
  const wc: any = new EventEmitter()
  wc.isDestroyed = () => false
  wc.reload = vi.fn()
  const timers: { fn: () => void; cancelled: boolean }[] = []
  const delays: number[] = []
  const lines: any[] = []
  const marks: string[] = []
  rr.attachRendererRecovery(wc, {
    markForcedKill: () => marks.push('marked'),
    logs: { writeLine: (l: any) => lines.push(l) },
    policy,
    setTimer: (fn: () => void, ms: number) => { delays.push(ms); const h = { fn, cancelled: false }; timers.push(h); return h },
    clearTimer: (h: any) => { h.cancelled = true },
    isQuitting: () => !!state.quitting,
    isWindowAlive: () => state.windowAlive !== false,
  })
  const fire = () => timers.filter((x) => !x.cancelled).forEach((x) => { x.cancelled = true; x.fn() })
  return { wc, policy, lines, marks, timers, delays, fire, advance: (ms: number) => { t += ms } }
}

describe('rendererRecovery', () => {
  it('reloads on crash, caps at 3 per 10 min with one error line, window expiry re-allows', () => {
    const h = harness()
    for (let i = 0; i < 5; i++) h.wc.emit('render-process-gone', {}, { reason: 'oom' })
    expect(h.wc.reload).toHaveBeenCalledTimes(3)
    expect(h.lines.filter((l) => l.level === 'error')).toHaveLength(1)
    expect(h.lines.find((l) => l.level === 'error').meta.reason).toContain('oom')
    h.advance(rr.WINDOW_MS + 1)
    h.wc.emit('render-process-gone', {}, { reason: 'crashed' })
    expect(h.wc.reload).toHaveBeenCalledTimes(4)
  })

  it('clean-exit while running with a live window reloads once', () => {
    const h = harness()
    h.wc.emit('render-process-gone', {}, { reason: 'clean-exit' })
    expect(h.wc.reload).toHaveBeenCalledTimes(1)
  })

  it('clean-exit during quit does not reload', () => {
    const h = harness({ quitting: true })
    h.wc.emit('render-process-gone', {}, { reason: 'clean-exit' })
    expect(h.wc.reload).not.toHaveBeenCalled()
  })

  it('clean-exit with a destroyed window does not reload', () => {
    const h = harness({ windowAlive: false })
    h.wc.emit('render-process-gone', {}, { reason: 'clean-exit' })
    expect(h.wc.reload).not.toHaveBeenCalled()
  })

  describe('real closing tracker (fake window + webContents)', () => {
    function real() {
      const wc: any = new EventEmitter()
      wc.isDestroyed = () => false
      wc.reload = vi.fn()
      const win: any = new EventEmitter()
      win.isDestroyed = () => false
      const lines: any[] = []
      rr.attachRendererRecovery(wc, {
        logs: { writeLine: (l: any) => lines.push(l) },
        policy: rr.createReloadPolicy({ now: () => 0 }),
        isQuitting: () => false,
        fromWebContents: (w: any) => (w === wc ? win : null),
      })
      return { wc, win, lines }
    }
    it('close then clean-exit does not reload, logs teardown', () => {
      const h = real()
      h.win.emit('close')
      h.wc.emit('render-process-gone', {}, { reason: 'clean-exit' })
      expect(h.wc.reload).not.toHaveBeenCalled()
      expect(h.lines.some((l) => l.message.includes('normal teardown'))).toBe(true)
    })
    it('destroyed then clean-exit does not reload', () => {
      const h = real()
      h.wc.emit('destroyed')
      h.wc.emit('render-process-gone', {}, { reason: 'clean-exit' })
      expect(h.wc.reload).not.toHaveBeenCalled()
    })
    it('open window then clean-exit reloads once', () => {
      const h = real()
      h.wc.emit('render-process-gone', {}, { reason: 'clean-exit' })
      expect(h.wc.reload).toHaveBeenCalledTimes(1)
    })
    it('close then crashed does not reload', () => {
      const h = real()
      h.win.emit('close')
      h.wc.emit('render-process-gone', {}, { reason: 'crashed' })
      expect(h.wc.reload).not.toHaveBeenCalled()
    })
    it('a new window/webContents starts not closing', () => {
      const a = real(); a.win.emit('close')
      const b = real()
      b.wc.emit('render-process-gone', {}, { reason: 'clean-exit' })
      expect(b.wc.reload).toHaveBeenCalledTimes(1)
    })
  })

  it('clean-exit reloads obey the cap', () => {
    const h = harness()
    for (let i = 0; i < 5; i++) h.wc.emit('render-process-gone', {}, { reason: 'clean-exit' })
    expect(h.wc.reload).toHaveBeenCalledTimes(rr.MAX_RELOADS)
    expect(h.lines.filter((l) => l.level === 'error')).toHaveLength(1)
  })

  it('unresponsive force-crashes after grace; responsive cancels; fallback reloads', () => {
    const h = harness()
    h.wc.forcefullyCrashRenderer = vi.fn()
    h.wc.emit('unresponsive')
    h.wc.emit('responsive')
    h.fire()
    expect(h.wc.forcefullyCrashRenderer).not.toHaveBeenCalled()
    h.wc.emit('unresponsive')
    expect(h.delays.at(-1)).toBe(rr.UNRESPONSIVE_GRACE_MS)
    expect(rr.UNRESPONSIVE_GRACE_MS).toBe(30000)
    h.fire()
    expect(h.wc.forcefullyCrashRenderer).toHaveBeenCalledTimes(1)
    expect(h.wc.reload).not.toHaveBeenCalled()
    expect(h.lines.some((l) => l.scope === 'crash-diag' && l.message === 'renderer unresponsive')).toBe(true)
  })

  it('marks the renderer as a recovery kill before force-crashing it', () => {
    const h = harness()
    h.wc.forcefullyCrashRenderer = vi.fn(() => { expect(h.marks).toEqual(['marked']) })
    h.wc.emit('unresponsive')
    h.fire()
    expect(h.wc.forcefullyCrashRenderer).toHaveBeenCalledTimes(1)
    expect(h.marks).toEqual(['marked'])
  })

  it('hang recovery consumes exactly one cap slot', () => {
    const h = harness()
    h.wc.forcefullyCrashRenderer = vi.fn(() => h.wc.emit('render-process-gone', {}, { reason: 'killed' }))
    h.wc.emit('unresponsive')
    h.fire()
    expect(h.wc.reload).toHaveBeenCalledTimes(1)
    h.wc.emit('render-process-gone', {}, { reason: 'crashed' })
    h.wc.emit('render-process-gone', {}, { reason: 'crashed' })
    expect(h.wc.reload).toHaveBeenCalledTimes(3)
    expect(h.lines.filter((l) => l.level === 'error')).toHaveLength(0)
  })

  it('hang with cap exhausted does not force-crash; logs one error line', () => {
    const h = harness()
    h.wc.forcefullyCrashRenderer = vi.fn()
    for (let i = 0; i < 3; i++) h.wc.emit('render-process-gone', {}, { reason: 'oom' })
    h.wc.emit('unresponsive')
    h.fire()
    expect(h.wc.forcefullyCrashRenderer).not.toHaveBeenCalled()
    expect(h.lines.filter((l) => l.level === 'error')).toHaveLength(1)
  })

  it('hang falls back to reload when forcefullyCrashRenderer is missing or throws', () => {
    const h = harness()
    h.wc.emit('unresponsive')
    h.fire()
    expect(h.wc.reload).toHaveBeenCalledTimes(1)
    h.wc.forcefullyCrashRenderer = vi.fn(() => { throw new Error('boom') })
    h.wc.emit('unresponsive')
    h.fire()
    expect(h.wc.reload).toHaveBeenCalledTimes(2)
  })

  it('did-fail-load: ignores ERR_ABORTED and subframes; retries once, counted against cap', () => {
    const h = harness()
    h.wc.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'x', true)
    h.wc.emit('did-fail-load', {}, -105, 'NAME', 'x', false)
    h.fire()
    expect(h.wc.reload).not.toHaveBeenCalled()
    h.wc.emit('did-fail-load', {}, -105, 'NAME', 'x', true)
    h.wc.emit('did-fail-load', {}, -105, 'NAME', 'x', true)
    expect(h.delays).toEqual([rr.LOAD_RETRY_DELAY_MS])
    expect(rr.LOAD_RETRY_DELAY_MS).toBe(2000)
    h.fire()
    expect(h.wc.reload).toHaveBeenCalledTimes(1)
    h.wc.emit('render-process-gone', {}, { reason: 'oom' })
    h.wc.emit('render-process-gone', {}, { reason: 'oom' })
    h.wc.emit('render-process-gone', {}, { reason: 'oom' })
    expect(h.wc.reload).toHaveBeenCalledTimes(3)
  })

  it('policy is pure with injected clock', () => {
    let t = 0
    const p = rr.createReloadPolicy({ now: () => t, max: 1, windowMs: 100 })
    expect(p.tryReload()).toBe(true)
    expect(p.tryReload()).toBe(false)
    t = 100
    expect(p.tryReload()).toBe(true)
  })
})
