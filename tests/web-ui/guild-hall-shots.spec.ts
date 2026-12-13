import { test, expect, chromium } from '@playwright/test'
import { build } from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureWebCss } from './webCss.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// Real Chromium (never Electron). Mounts the real Home page (guild-hall-entry.tsx) over a stub
// window.api shaped like the DESIGN_SPEC sample (design-mocks/guild-hall-modern) and writes
// guild-hall-empty / guild-hall-populated / guild-hall-quest-board, light + dark, at the main-area
// viewport 1592x1040 (populated + quest board are fullPage). "Dark" = Chromium dark colour-scheme
// emulation plus an inverted render (DESIGN_SPEC deviation 6). Output: test-results/guild-hall/ (gitignored).
const root = path.resolve(__dirname, '../..')
const OUT = path.join(root, 'test-results/guild-hall')
const VIEWPORT = { width: 1592, height: 1040 }
const NAMES = ['guild-hall-empty', 'guild-hall-populated', 'guild-hall-quest-board']

test('Guild Hall screenshots: empty, populated, quest board, light + dark, at 1592x1040', async () => {
  const css = ensureWebCss(root)
  const bundle = (await build({
    entryPoints: [path.join(__dirname, 'guild-hall-entry.tsx')],
    bundle: true, write: false, format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' }, logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"', __APP_VERSION__: '"0.0.0"' },
  })).outputFiles[0].text

  fs.mkdirSync(OUT, { recursive: true })
  const files = NAMES.flatMap((n) => ['light', 'dark'].map((s) => `${n}-${s}.png`))
  for (const f of files) fs.rmSync(path.join(OUT, f), { force: true }) // a stale PNG must not pass
  const browser = await chromium.launch() // never Electron
  const pageErrors: string[] = []
  const unmodelled: string[] = []
  try {
    for (const scheme of ['light', 'dark'] as const) {
      for (const world of ['empty', 'populated'] as const) {
        const ctx = await browser.newContext({ viewport: VIEWPORT, colorScheme: scheme, deviceScaleFactor: 1, timezoneId: 'America/Los_Angeles', locale: 'en-US' })
        const page = await ctx.newPage()
        page.on('pageerror', (e) => pageErrors.push(`${scheme}/${world}: ${e.message}`))
        page.on('console', (m) => { if (m.text().startsWith('[stub-api]')) unmodelled.push(`${scheme}/${world}: ${m.text()}`) })
        await page.route('http://fx.test/**', (r) =>
          r.fulfill({ contentType: 'text/html', body: `<!doctype html><html><head><style>${css}</style></head><body class="bg-bg"><div id="root"></div></body></html>` }),
        )
        await page.goto(`http://fx.test/#${world}`)
        await page.reload()
        await page.addScriptTag({ content: bundle })
        if (scheme === 'dark') await page.addStyleTag({ content: 'html{filter:invert(1) hue-rotate(180deg)}' })

        await expect(page.getByTestId('guild-hall')).toBeVisible()
        await expect(page.getByTestId('world-canvas')).toHaveCount(0)
        for (const c of ['slots', 'weekly', 'session']) await expect(page.getByTestId(`guild-card-${c}`)).toBeVisible()

        if (world === 'empty') {
          await expect(page.getByTestId('guild-board-empty')).toBeVisible()
          await expect(page.getByTestId('guild-room')).toHaveCount(0)
          await expect(page.getByTestId('guild-agent-card')).toHaveCount(0)
          await expect(page.getByTestId('guild-hold-banner')).toHaveCount(0)
          await expect(page.getByTestId('guild-card-slots')).toContainText('0 / 5 busy')
          await page.waitForTimeout(300)
          await page.screenshot({ path: path.join(OUT, `guild-hall-empty-${scheme}.png`) })
        } else {
          await expect(page.getByTestId('guild-room')).toHaveCount(4)
          await expect(page.getByTestId('guild-agent-card')).toHaveCount(7)
          await expect(page.getByTestId('guild-room').last()).toContainText('Other projects')
          await expect(page.locator('[data-testid="guild-agent-card"][data-status="unassigned"]')).toHaveCount(1)
          await expect(page.getByTestId('guild-idle')).toBeVisible()
          await expect(page.getByTestId('guild-idle-card')).toHaveText([/Bilko/, /3PMahjong/, /starry-night-2/, /Hatch-Day/])
          await expect(page.getByTestId('guild-hold-banner')).toContainText('Automatic work is held')
          await expect(page.getByTestId('guild-hold-banner')).toContainText('27%')
          await expect(page.getByTestId('guild-card-slots')).toContainText('7 / 10 busy')
          await expect(page.getByTestId('guild-card-weekly')).toContainText('36%')
          await expect(page.getByTestId('guild-card-weekly')).toContainText('Hold line at 27%')
          await expect(page.getByTestId('guild-over-hold')).toBeVisible()
          await expect(page.getByTestId('guild-card-session')).toContainText('27%')
          await expect(page.getByTestId('guild-quest-toggle')).toContainText('48')
          await page.waitForTimeout(300)
          await page.screenshot({ path: path.join(OUT, `guild-hall-populated-${scheme}.png`), fullPage: true })

          await page.getByTestId('guild-quest-toggle').click()
          const board = page.getByTestId('quest-board')
          await expect(board).toBeVisible()
          await expect(board).toContainText('Pick a name for the new idea')
          await page.waitForTimeout(300)
          await page.screenshot({ path: path.join(OUT, `guild-hall-quest-board-${scheme}.png`), fullPage: true })
        }
        await ctx.close()
      }
    }
  } finally {
    await browser.close()
  }
  expect(pageErrors).toEqual([])
  expect(unmodelled).toEqual([])
  for (const f of files) {
    const file = path.join(OUT, f)
    expect(fs.existsSync(file), `${f} was not written`).toBe(true)
    expect(fs.statSync(file).size).toBeGreaterThan(10_000)
    const png = fs.readFileSync(file)
    expect(png.readUInt32BE(16)).toBe(VIEWPORT.width)
    expect(png.readUInt32BE(20)).toBeGreaterThanOrEqual(VIEWPORT.height)
  }
})
