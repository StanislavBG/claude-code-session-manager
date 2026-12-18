/**
 * Voice cold start — window push-to-talk hotkey on a fresh launch.
 *
 * RELEASE-TIME CHECK (`npm run test:e2e:release`). Run by the architect from the
 * MAIN checkout, only when no scheduler jobs are live. Never in a job or PRD gate.
 *
 * Playwright's synthetic keys never fire Electron's before-input-event, so the
 * accelerator is pressed through the main process's own window key handler
 * (globalThis.__smVoiceHotkeyE2E, exposed by src/main/voiceHotkey.cjs when SM_E2E=1).
 * Fresh start = the lazy model is 'idle'; the press must load it and record.
 */
import { test, expect } from '@playwright/test'
import { launchApp, disposeSandbox, FAKE_AUDIO_ARGS, type E2ESandbox } from '../e2e/_helpers/launchApp'

type InputLike = {
  type: 'keyDown' | 'keyUp'; key: string; code: string
  control: boolean; shift: boolean; alt: boolean; meta: boolean; isAutoRepeat: boolean
}

/** Electron accelerator → keyDown Input (modifier flags + main key). */
function toInput(accel: string, type: InputLike['type']): InputLike {
  const mac = process.platform === 'darwin'
  const input: InputLike = { type, key: '', code: '', control: false, shift: false, alt: false, meta: false, isAutoRepeat: false }
  for (const raw of accel.split('+')) {
    const t = raw.trim().toLowerCase()
    if (t === 'commandorcontrol' || t === 'cmdorctrl') { if (mac) input.meta = true; else input.control = true }
    else if (t === 'ctrl' || t === 'control') input.control = true
    else if (t === 'shift') input.shift = true
    else if (t === 'alt' || t === 'option') input.alt = true
    else if (t === 'super' || t === 'meta' || t === 'cmd' || t === 'command') input.meta = true
    else if (t === 'space') { input.key = ' '; input.code = 'Space' }
    else if (raw.trim().length === 1) { input.key = raw.trim().toLowerCase(); input.code = `Key${raw.trim().toUpperCase()}` }
    else { input.key = raw.trim(); input.code = raw.trim() }
  }
  return input
}

let sandbox: E2ESandbox | undefined
test.afterAll(() => disposeSandbox(sandbox))

test('window push-to-talk hotkey records from a cold (idle) model', async () => {
  test.setTimeout(180_000)
  const launched = await launchApp({ openProject: true, extraArgs: FAKE_AUDIO_ARGS })
  sandbox = launched.sandbox
  const { app, win } = launched
  try {
    const before = await win.evaluate(() => {
      const v = (window as any).__voice.getState()
      ;(window as any).__voice.setState({ wizardArmed: false })
      return { modelStatus: v.modelStatus, isRecording: v.isRecording }
    })
    expect(before.modelStatus).toBe('idle')
    expect(before.isRecording).toBe(false)

    const accel = await win.evaluate(async () => {
      const cfg = await (window as any).api?.voice?.getHotkeyConfig?.()
      return (cfg && typeof cfg.accelerator === 'string' && cfg.accelerator) || 'F1'
    })
    const fire = (input: InputLike) =>
      app.evaluate((_e, i) => (globalThis as any).__smVoiceHotkeyE2E?.fireInput(i) ?? null, input)

    expect(await fire(toInput(accel, 'keyDown'))).toBe(true)
    await expect
      .poll(() => win.evaluate(() => (window as any).__voice.getState().isRecording), { timeout: 150_000 })
      .toBe(true)
    await expect(win.locator('[data-testid="recording-status"]')).toBeVisible()
    await fire(toInput(accel, 'keyUp'))
  } finally {
    await app.close()
  }
})
