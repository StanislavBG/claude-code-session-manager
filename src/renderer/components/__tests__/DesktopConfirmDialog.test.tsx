// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { DesktopConfirmDialog, clampCountdown } from '../DesktopConfirmDialog'
import { useToast } from '../../state/toast'

type Req = { confirmId: string; summary: string; countdownS: number }
let reqCb: ((r: Req) => void) | null
let cancelCb: ((r: { confirmId: string }) => void) | null
let answerConfirm: ReturnType<typeof vi.fn>
let offReq: ReturnType<typeof vi.fn>
let offCancel: ReturnType<typeof vi.fn>

beforeEach(() => {
  reqCb = null; cancelCb = null
  answerConfirm = vi.fn().mockResolvedValue({ ok: true })
  offReq = vi.fn(); offCancel = vi.fn()
  ;(window as any).api = {
    desktop: {
      onConfirmRequest: (cb: any) => { reqCb = cb; return offReq },
      onConfirmCancel: (cb: any) => { cancelCb = cb; return offCancel },
      answerConfirm,
    },
  }
})
let root: Root | null = null
let host: HTMLDivElement | null = null
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
function render(el: React.ReactElement) {
  host = document.createElement('div'); document.body.appendChild(host)
  root = createRoot(host)
  act(() => { root!.render(el) })
  return { unmount: () => { act(() => root!.unmount()); root = null } }
}
function cleanup() { if (root) act(() => root!.unmount()); root = null; host?.remove(); host = null }
const q = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null
const screen = {
  queryByTestId: q,
  getByTestId: (id: string) => { const e = q(id); if (!e) throw new Error(`no ${id}`); return e },
}
const fireEvent = {
  click: (el: HTMLElement) => act(() => { el.click() }),
  keyDown: (t: EventTarget, init: KeyboardEventInit) => act(() => { t.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, ...init })) }),
}
afterEach(() => { cleanup(); vi.useRealTimers() })

const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve() })
const send = (r: Partial<Req> & { confirmId: string }) =>
  act(() => { reqCb!({ summary: `s-${r.confirmId}`, countdownS: 30, ...r }) })

describe('DesktopConfirmDialog', () => {
  it('renders nothing with no request', () => {
    render(<DesktopConfirmDialog />)
    expect(screen.queryByTestId('desktop-confirm-dialog')).toBeNull()
  })

  it('approve sends approved:true once and advances', async () => {
    render(<DesktopConfirmDialog />)
    send({ confirmId: 'a' })
    fireEvent.click(screen.getByTestId('desktop-confirm-approve'))
    await flush()
    expect(answerConfirm).toHaveBeenCalledTimes(1)
    expect(answerConfirm).toHaveBeenCalledWith({ confirmId: 'a', approved: true })
    expect(screen.queryByTestId('desktop-confirm-dialog')).toBeNull()
  })

  it('deny sends approved:false', async () => {
    render(<DesktopConfirmDialog />)
    send({ confirmId: 'a' })
    fireEvent.click(screen.getByTestId('desktop-confirm-deny'))
    await flush()
    expect(answerConfirm).toHaveBeenCalledWith({ confirmId: 'a', approved: false })
  })

  it('expiry sends deny, with countdown clamped', async () => {
    vi.useFakeTimers()
    render(<DesktopConfirmDialog />)
    send({ confirmId: 'a', countdownS: 0 })
    expect(screen.getByTestId('desktop-confirm-seconds').textContent).toContain('1 s')
    await act(async () => { vi.advanceTimersByTime(1000) })
    await flush()
    expect(answerConfirm).toHaveBeenCalledWith({ confirmId: 'a', approved: false })
    send({ confirmId: 'b', countdownS: 999 })
    expect(screen.getByTestId('desktop-confirm-seconds').textContent).toContain('120 s')
    await act(async () => { vi.advanceTimersByTime(3000) })
    expect(screen.getByTestId('desktop-confirm-seconds').textContent).toContain('117 s')
  })

  it('queues two FIFO and ignores a duplicate id', async () => {
    render(<DesktopConfirmDialog />)
    send({ confirmId: 'a' }); send({ confirmId: 'b' }); send({ confirmId: 'a', summary: 'dup' })
    expect(screen.getByTestId('desktop-confirm-summary').textContent).toBe('s-a')
    fireEvent.click(screen.getByTestId('desktop-confirm-approve'))
    expect(screen.getByTestId('desktop-confirm-summary').textContent).toBe('s-b')
    fireEvent.click(screen.getByTestId('desktop-confirm-deny'))
    await flush()
    expect(screen.queryByTestId('desktop-confirm-dialog')).toBeNull()
    expect(answerConfirm.mock.calls).toEqual([[{ confirmId: 'a', approved: true }], [{ confirmId: 'b', approved: false }]])
  })

  it('cancel removes that id', () => {
    render(<DesktopConfirmDialog />)
    send({ confirmId: 'a' }); send({ confirmId: 'b' })
    act(() => { cancelCb!({ confirmId: 'a' }) })
    expect(screen.getByTestId('desktop-confirm-summary').textContent).toBe('s-b')
    expect(answerConfirm).not.toHaveBeenCalled()
  })

  it('rejected answer toasts and still advances', async () => {
    const show = vi.spyOn(useToast.getState(), 'show')
    answerConfirm.mockRejectedValueOnce(new Error('boom'))
    render(<DesktopConfirmDialog />)
    send({ confirmId: 'a' }); send({ confirmId: 'b' })
    fireEvent.click(screen.getByTestId('desktop-confirm-approve'))
    await flush()
    expect(show).toHaveBeenCalledWith('error', expect.stringContaining('boom'))
    expect(screen.getByTestId('desktop-confirm-summary').textContent).toBe('s-b')
    show.mockRestore()
  })

  it('Escape denies only while a request shows', async () => {
    const add = vi.spyOn(window, 'addEventListener')
    render(<DesktopConfirmDialog />)
    expect(add.mock.calls.some((c) => c[0] === 'keydown')).toBe(false)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(answerConfirm).not.toHaveBeenCalled()
    send({ confirmId: 'a' })
    fireEvent.keyDown(window, { key: 'Escape' })
    await flush()
    expect(answerConfirm).toHaveBeenCalledWith({ confirmId: 'a', approved: false })
    fireEvent.keyDown(window, { key: 'Escape' })
    await flush()
    expect(answerConfirm).toHaveBeenCalledTimes(1)
    add.mockRestore()
  })

  it('unsubscribes on unmount', () => {
    const { unmount } = render(<DesktopConfirmDialog />)
    unmount()
    expect(offReq).toHaveBeenCalledTimes(1)
    expect(offCancel).toHaveBeenCalledTimes(1)
  })

  it('renders summary as text, never HTML', () => {
    render(<DesktopConfirmDialog />)
    send({ confirmId: 'a', summary: '<img src=x onerror=alert(1)><b>hi</b>' })
    const el = screen.getByTestId('desktop-confirm-summary')
    expect(el.textContent).toBe('<img src=x onerror=alert(1)><b>hi</b>')
    expect(el.querySelector('img')).toBeNull()
  })

  it('ignores a re-sent id that was already answered', async () => {
    render(<DesktopConfirmDialog />)
    send({ confirmId: 'a' })
    fireEvent.click(screen.getByTestId('desktop-confirm-approve'))
    await flush()
    send({ confirmId: 'a' })
    await flush()
    expect(screen.queryByTestId('desktop-confirm-dialog')).toBeNull()
    expect(answerConfirm).toHaveBeenCalledTimes(1)
  })

  it('clampCountdown maps non-finite to 60 and clamps finite to 1..120', () => {
    for (const v of [NaN, Infinity, -Infinity, undefined, '5']) expect(clampCountdown(v)).toBe(60)
    expect(clampCountdown(0)).toBe(1)
    expect(clampCountdown(999)).toBe(120)
    expect(clampCountdown(30.4)).toBe(30)
  })
})
