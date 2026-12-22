// @vitest-environment jsdom
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const toastInfo = vi.fn()
vi.mock('../../state/toast', () => ({
  toast: { error: vi.fn(), info: (m: string) => toastInfo(m), warn: vi.fn(), success: vi.fn() },
  useToast: Object.assign(() => ({ show: vi.fn() }), { getState: () => ({ show: vi.fn() }) }),
}))

let root: Root | null = null
let el: HTMLDivElement | null = null

describe('SubmitCountdown', () => {
  beforeEach(() => { toastInfo.mockReset(); el = document.createElement('div'); document.body.appendChild(el); root = createRoot(el) })
  afterEach(() => { act(() => root!.unmount()); el!.remove() })

  it('renders the speech-cancel reason when no countdown is armed', async () => {
    const { useVoice } = await import('../../state/voice')
    const { SubmitCountdown } = await import('../SubmitCountdown')
    useVoice.setState({ submitCountdownStartAt: null, lastSubmitCancelReason: { text: 'Send paused — you are speaking', at: 1 } } as any)
    act(() => root!.render(createElement(SubmitCountdown)))
    expect(el!.querySelector('[data-testid="submit-cancel-reason"]')?.textContent).toMatch(/speaking/)
  })

  it('click cancels the countdown and toasts a reason', async () => {
    const { useVoice } = await import('../../state/voice')
    const { SubmitCountdown } = await import('../SubmitCountdown')
    const cancelSubmit = vi.fn()
    useVoice.setState({ submitCountdownStartAt: performance.now(), submitDelayMs: 5000, lastSubmitCancelReason: null, cancelSubmit } as any)
    act(() => root!.render(createElement(SubmitCountdown)))
    act(() => (el!.querySelector('[data-testid="submit-countdown"]') as HTMLElement).click())
    expect(cancelSubmit).toHaveBeenCalledWith(expect.stringMatching(/cancelled/i))
  })
})
