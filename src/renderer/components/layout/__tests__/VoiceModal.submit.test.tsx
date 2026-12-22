// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, vi } from 'vitest'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { AutoSubmitToggle, SubmitDelayInput, OnMicStopSelect, VoiceCommandHint } from '../VoiceModal'
import { useVoice } from '../../../state/voice'
import { VOICE_COMMANDS } from '../../../lib/voiceCommands'

function setValue(el: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
}

describe('VoiceModal submit settings controls', () => {
  it('renders controls + hint and persists changes', async () => {
    useVoice.setState({ autoSubmit: true, submitDelayMs: 8000, onMicStop: 'send' })
    const setSubmit = vi.fn().mockResolvedValue({ ok: true })
    ;(window as unknown as { api: unknown }).api = { voice: { setSubmit } }
    const c = document.createElement('div'); document.body.appendChild(c); const root = createRoot(c)
    await act(async () => {
      root.render(createElement('div', null,
        createElement(AutoSubmitToggle), createElement(SubmitDelayInput),
        createElement(OnMicStopSelect), createElement(VoiceCommandHint)))
    })
    const hint = c.querySelector('[data-testid="voice-command-hint"]')!.textContent!
    for (const cmd of VOICE_COMMANDS) expect(hint).toContain(cmd.label)
    expect(VOICE_COMMANDS.map((x) => x.label)).toEqual(['send', 'cancel', 'clear'])

    const toggle = c.querySelector('[data-testid="voice-autosubmit-toggle"]') as HTMLInputElement
    await act(async () => { toggle.click() })
    expect(useVoice.getState().autoSubmit).toBe(false)
    expect(setSubmit).toHaveBeenLastCalledWith({ autoSubmit: false, delayMs: 8000, onMicStop: 'send' })

    const delay = c.querySelector('[data-testid="voice-submit-delay"]') as HTMLInputElement
    await act(async () => { setValue(delay, '30') })
    await act(async () => { delay.dispatchEvent(new FocusEvent('focusout', { bubbles: true })) })
    expect(useVoice.getState().submitDelayMs).toBe(30000)
    expect(setSubmit).toHaveBeenLastCalledWith({ autoSubmit: false, delayMs: 30000, onMicStop: 'send' })

    const sel = c.querySelector('[data-testid="voice-onmicstop-select"]') as HTMLSelectElement
    await act(async () => { setValue(sel, 'keep') })
    expect(useVoice.getState().onMicStop).toBe('keep')
    expect(setSubmit).toHaveBeenLastCalledWith({ autoSubmit: false, delayMs: 30000, onMicStop: 'keep' })
    act(() => root.unmount()); c.remove()
  })
  async function mountDelay() {
    useVoice.setState({ autoSubmit: true, submitDelayMs: 8000, onMicStop: 'send' })
    const setSubmit = vi.fn().mockResolvedValue({ ok: true })
    ;(window as unknown as { api: unknown }).api = { voice: { setSubmit } }
    const c = document.createElement('div'); document.body.appendChild(c); const root = createRoot(c)
    await act(async () => { root.render(createElement(SubmitDelayInput)) })
    const delay = c.querySelector('[data-testid="voice-submit-delay"]') as HTMLInputElement
    const done = () => { act(() => root.unmount()); c.remove() }
    return { setSubmit, delay, done }
  }
  const blur = (el: HTMLElement) => el.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))

  it('clearing then typing 12 persists once, 12000, only on blur', async () => {
    const { setSubmit, delay, done } = await mountDelay()
    await act(async () => { setValue(delay, '') })
    await act(async () => { setValue(delay, '1') })
    await act(async () => { setValue(delay, '12') })
    expect(setSubmit).not.toHaveBeenCalled()
    expect(delay.value).toBe('12')
    await act(async () => { blur(delay) })
    expect(setSubmit).toHaveBeenCalledTimes(1)
    expect(setSubmit).toHaveBeenCalledWith({ autoSubmit: true, delayMs: 12000, onMicStop: 'send' })
    expect(useVoice.getState().submitDelayMs).toBe(12000)
    done()
  })

  it('Enter commits like blur', async () => {
    const { setSubmit, delay, done } = await mountDelay()
    await act(async () => { setValue(delay, '20') })
    await act(async () => { delay.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
    expect(setSubmit).toHaveBeenCalledTimes(1)
    expect(setSubmit).toHaveBeenCalledWith({ autoSubmit: true, delayMs: 20000, onMicStop: 'send' })
    done()
  })

  it('empty or invalid on blur restores saved value without persisting', async () => {
    const { setSubmit, delay, done } = await mountDelay()
    await act(async () => { setValue(delay, '') })
    await act(async () => { blur(delay) })
    expect(setSubmit).not.toHaveBeenCalled()
    expect(delay.value).toBe('8')
    expect(useVoice.getState().submitDelayMs).toBe(8000)
    done()
  })

  it('unmount without blur commits a pending valid draft once', async () => {
    const { setSubmit, delay, done } = await mountDelay()
    await act(async () => { setValue(delay, '12') })
    done()
    expect(setSubmit).toHaveBeenCalledTimes(1)
    expect(setSubmit).toHaveBeenCalledWith({ autoSubmit: true, delayMs: 12000, onMicStop: 'send' })
  })

  it('unmount with empty, invalid or unchanged draft saves nothing', async () => {
    for (const v of ['', 'abc', '8']) {
      const { setSubmit, delay, done } = await mountDelay()
      await act(async () => { setValue(delay, v) })
      done()
      expect(setSubmit).not.toHaveBeenCalled()
    }
    const { setSubmit, done } = await mountDelay()
    done()
    expect(setSubmit).not.toHaveBeenCalled()
  })
})
