#!/usr/bin/env node
// Dev-only: screenshot the Video Studio preview (src/renderer/preview/video-studio.html) in plain
// Chromium against a Vite dev server — no Electron. Usage: node scripts/video-studio-shots.mjs [outDir]
import { createServer } from 'vite'
import { chromium } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'video-studio-shots'))
const WAIT = 10_000
mkdirSync(outDir, { recursive: true })

const server = await createServer({
  configFile: path.join(root, 'vite.config.ts'),
  root: path.join(root, 'src/renderer'),
  server: { port: 0, strictPort: false },
  logLevel: 'warn',
})
await server.listen()
const port = server.httpServer.address().port
const browser = await chromium.launch(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {})
let failed = false

const STATES = [
  ['01-library', 'waiting', []],
  ['02-brief', 'none', ['project-home-generate']],
  ['03-script', 'waiting', ['video-studio-open']],
  ['04-script-edited', 'waiting', ['video-studio-open', ['type', 'script-line-text', 1, ' Every project, every session, one place.']]],
  ['05-look', 'waiting', ['video-studio-open', ['stage', 'look']]],
  ['06-voice', 'waiting', ['video-studio-open', ['stage', 'voice']]],
  ['07-build-running', 'building', ['video-studio-open', ['stage', 'build']]],
  ['08-build-failed', 'failed', ['video-studio-open']],
  ['09-script-full-screen', 'waiting', ['video-studio-open', 'studio-full-screen']],
  ['10-script-full-screen-claims', 'waiting', ['video-studio-open', 'studio-full-screen', 'script-review-tab-claims']],
  ['11-build-full-screen', 'building', ['video-studio-open', ['stage', 'build'], 'studio-full-screen']],
]

// States whose storyboard must show real pictures, and the fixture's picture count.
const STORYBOARD_STATES = new Set(['09-script-full-screen', '11-build-full-screen'])
const STORYBOARD_PICTURES = 3

/** Why the storyboard is not showing the fixture's pictures, or null when it is. */
async function storyboardProblem(page) {
  const waitError = await page
    .waitForFunction(
      () => {
        if (document.querySelector('[data-testid="storyboard-empty"]')) return true
        const main = document.querySelector('[data-testid="storyboard-main"]')
        const thumbs = [...document.querySelectorAll('[data-testid="storyboard-thumb"] img')]
        return main !== null && [main, ...thumbs].every((img) => img.complete)
      },
      undefined,
      { timeout: WAIT },
    )
    .then(() => null, (e) => e.message)
  if (waitError) return `storyboard pictures did not finish loading: ${waitError}`
  const seen = await page.evaluate(() => ({
    empty: document.querySelector('[data-testid="storyboard-empty"]') !== null,
    mainWidth: document.querySelector('[data-testid="storyboard-main"]')?.naturalWidth ?? 0,
    thumbs: document.querySelectorAll('[data-testid="storyboard-thumb"]').length,
  }))
  if (seen.empty) return 'storyboard-empty is showing'
  if (seen.mainWidth === 0) return 'storyboard-main did not load (naturalWidth 0)'
  if (seen.thumbs < STORYBOARD_PICTURES) return `${seen.thumbs} storyboard-thumb buttons, expected ${STORYBOARD_PICTURES}`
  return null
}

try {
  for (const [name, review, steps] of STATES) {
    const page = await browser.newPage({ viewport: { width: 1320, height: 860 }, deviceScaleFactor: 2 })
    page.on('pageerror', (e) => {
      failed = true
      console.error(`[${name}] page error`, e.message)
    })
    await page.goto(`http://localhost:${port}/preview/video-studio.html?review=${review}`, { waitUntil: 'domcontentloaded' })
    await page.evaluate(() => Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 3000))]))
    for (const step of steps) {
      if (typeof step === 'string') await page.getByTestId(step).first().click({ timeout: WAIT })
      else if (step[0] === 'stage') await page.locator(`[data-testid="studio-stage"][data-stage="${step[1]}"]`).click({ timeout: WAIT })
      else if (step[0] === 'type') {
        const el = page.getByTestId(step[1]).nth(step[2])
        await el.click({ timeout: WAIT })
        await page.keyboard.press('End')
        await page.keyboard.type(step[3])
      }
      await page.waitForTimeout(250)
    }
    await page.waitForTimeout(400)
    const problem = STORYBOARD_STATES.has(name) ? await storyboardProblem(page) : null
    if (problem) {
      failed = true
      console.error(`[${name}] ${problem}`)
    }
    const file = path.join(outDir, `${name}.png`)
    await page.screenshot({ path: file })
    console.log('wrote', file)
    await page.close()
  }
} finally {
  await browser.close()
  await server.close()
}
process.exit(failed ? 1 : 0)
