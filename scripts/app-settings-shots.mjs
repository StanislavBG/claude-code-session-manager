#!/usr/bin/env node
// Dev-only: screenshot every App Settings page via the preview entry
// (src/renderer/preview/appSettingsPreview.html) in plain Chromium against a Vite dev server — no
// Electron. The page is chosen only by ?tab=<key>. Writes app-settings-<tab>.png per page.
import { createServer } from 'vite'
import { chromium } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'app-settings-shots'))
const WAIT = 15_000
const TABS = ['voice', 'appearance', 'telemetry', 'remote', 'updates', 'startup', 'storage']
mkdirSync(outDir, { recursive: true })
console.log(`out dir: ${outDir}`)

const server = await createServer({
  configFile: path.join(root, 'vite.config.ts'),
  root: path.join(root, 'src/renderer'),
  server: { port: 0, strictPort: false },
  logLevel: 'warn',
})
await server.listen()
const port = server.httpServer.address().port
const browser = await chromium.launch()
const failures = []

try {
  for (const tab of TABS) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    const errors = []
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`) })
    try {
      await page.goto(`http://localhost:${port}/preview/appSettingsPreview.html?tab=${tab}`, { waitUntil: 'domcontentloaded' })
      await page.evaluate(() => Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 3000))]))
      const see = (sel) => page.locator(sel).first().waitFor({ state: 'visible', timeout: WAIT })
      await see(`[data-testid="app-settings-${tab}"]`)
      if (tab === 'voice') {
        await see('[data-testid="voice-engine"]')
        const toggle = page.locator('[data-testid="desktop-control-toggle"]')
        if (await toggle.count()) {
          await toggle.first().click({ timeout: WAIT })
          await see('[data-testid="desktop-control-body"]')
        }
      }
      if (tab === 'storage') await see('[data-testid="app-settings-storage"] [data-testid="data-model"]')
      await page.waitForTimeout(350)
      if (tab === 'voice' && (await page.locator('[data-testid="desktop-control-body"]').count())) {
        // Second shot: scroll the page's own scroll container so the expanded Desktop rows show in full.
        await page.screenshot({ path: path.join(outDir, 'app-settings-voice.png') })
        await page.locator('[data-testid="desktop-control-body"]').first().evaluate((el) => {
          let s = el.parentElement
          while (s && !(s.scrollHeight > s.clientHeight && /auto|scroll/.test(getComputedStyle(s).overflowY))) s = s.parentElement
          if (s) s.scrollTop += el.getBoundingClientRect().bottom - s.getBoundingClientRect().bottom + 16
        })
        await page.waitForTimeout(200)
        const desk = path.join(outDir, 'app-settings-voice-desktop.png')
        await page.screenshot({ path: desk })
        console.log(desk)
      }
    } catch (e) {
      errors.push(`timeout: ${e.message.split('\n')[0]}`)
    }
    const file = path.join(outDir, `app-settings-${tab}.png`)
    if (tab !== 'voice' || !(await page.locator('[data-testid="desktop-control-body"]').count())) await page.screenshot({ path: file })
    console.log(file)
    if (errors.length) {
      failures.push(`${tab}: ${errors.join(' | ')}`)
      console.error(`FAIL ${tab}`)
    }
    await page.close()
  }
} finally {
  await browser.close()
  await server.close()
}

if (failures.length) {
  console.error(`FAILED pages:\n${failures.join('\n')}`)
  process.exit(1)
}
console.log(`ok: ${TABS.length} pages, 0 page/console errors, written to ${outDir}`)
