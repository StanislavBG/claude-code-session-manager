/**
 * Voice cold start — window push-to-talk hotkey on a fresh launch.
 *
 * RELEASE-TIME CHECK. Run by the architect at release, from the MAIN checkout,
 * only when no scheduler jobs are live (a second Electron instance's boot
 * reconciliation SIGTERMs running jobs). Never run inside a scheduler job and
 * never part of a PRD gate:
 *   xvfb-run -a npx playwright test tests/e2e/voice-cold-start.spec.ts
 *
 * Fresh start = the lazy Moonshine model is 'idle' (never loaded). Pressing the
 * window hotkey must load it and start recording — 'idle' is not a refusal
 * (selectCanStartRecording in src/renderer/state/voice.ts). Chromium's fake
 * audio device + fake media UI stand in for a real mic, as the mic e2e pattern does.
 */
import { test, expect } from '@playwright/test'
import { launchApp, disposeSandbox, type E2ESandbox } from './_helpers/launchApp'

const FAKE_AUDIO_ARGS = ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']

/** Electron accelerator ("CommandOrControl+Shift+Space") → Playwright key names, modifiers first. */
function toPlaywrightKeys(accel: string): string[] {
  const map: Record<string, string> = {
    commandorcontrol: process.platform === 'darwin' ? 'Meta' : 'Control',
    cmdorctrl: process.platform === 'darwin' ? 'Meta' : 'Control',
    ctrl: 'Control', control: 'Control', shift: 'Shift', alt: 'Alt', option: 'Alt',
    super: 'Meta', meta: 'Meta', cmd: 'Meta', command: 'Meta', space: 'Space',
  }
  return accel.split('+').map((t) => {
    const m = map[t.trim().toLowerCase()]
    if (m) return m
    return t.length === 1 ? t.toUpperCase() : t
  })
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
      // Skip the first-run wizard so the press goes straight to recording.
      ;(window as any).__voice.setState({ wizardArmed: false })
      return { modelStatus: v.modelStatus, isRecording: v.isRecording }
    })
    expect(before.modelStatus).toBe('idle')
    expect(before.isRecording).toBe(false)

    const accel = await win.evaluate(async () => {
      const cfg = await (window as any).api?.voice?.getHotkeyConfig?.()
      return (cfg && typeof cfg.accelerator === 'string' && cfg.accelerator) || 'F1'
    })
    const keys = toPlaywrightKeys(accel)
    await win.bringToFront()
    for (const k of keys) await win.keyboard.down(k)

    // Model load can take a while on first run (download + init).
    await expect
      .poll(() => win.evaluate(() => (window as any).__voice.getState().isRecording), { timeout: 150_000 })
      .toBe(true)
    await expect(win.locator('[data-testid="recording-status"]')).toBeVisible()
    for (const k of [...keys].reverse()) await win.keyboard.up(k)
  } finally {
    await app.close()
  }
})
