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
          expect(await page.getByTestId('guild-hold-text').evaluate((el) => getComputedStyle(el).fontSize)).toBe('14px')
          const adjust = page.getByTestId('guild-adjust-limits')
          expect(await adjust.evaluate((el) => getComputedStyle(el).fontSize)).toBe('14px')
          expect((await adjust.boundingBox())!.height).toBeGreaterThanOrEqual(36)
          await expect(page.getByTestId('guild-hold-icon').locator('svg rect')).toHaveCount(2)
          await expect(page.getByTestId('guild-start-agent').locator('svg')).toHaveCount(1)
          expect((await page.getByTestId('guild-start-agent').textContent())!.trim()).toBe('Start agent')
          await expect(page.getByTestId('guild-card-slots')).toContainText('7 / 10 busy')
          await expect(page.getByTestId('guild-card-weekly')).toContainText('36%')
          await expect(page.getByTestId('guild-card-weekly')).toContainText('Hold line at 27%')
          await expect(page.getByTestId('guild-over-hold')).toBeVisible()
          await expect(page.getByTestId('guild-card-session')).toContainText('27.2%')
          await expect(page.getByTestId('guild-quest-toggle')).toContainText('49') // 48 outside items + 1 chat
          await expect(page.getByTestId('guild-filter-needs')).toHaveText('Needs me · 1')
          await expect(page.locator('[data-testid="guild-agent-status"]', { hasText: 'Needs me' })).toHaveCount(1)
          await expect(page.locator('[data-testid="guild-agent-card"][data-status="needs"]')).toHaveCount(1)
          // The mission is the headline of every linked card; the unassigned card has none.
          const linked = page.locator('[data-testid="guild-agent-card"]:not([data-status="unassigned"])')
          await expect(linked).toHaveCount(6)
          for (const card of await linked.all()) {
            const tag = card.getByTestId('guild-agent-mission')
            await expect(tag).toBeVisible()
            expect(await tag.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(14)
            expect((await card.boundingBox())!.height).toBeLessThanOrEqual(226)
          }
          await expect(page.locator('[data-testid="guild-agent-card"][data-status="unassigned"]').getByTestId('guild-agent-mission')).toHaveCount(0)
          const chatCard = page.locator('[data-testid="guild-agent-card"][data-status="needs"]')
          await expect(chatCard.getByTestId('guild-agent-mission')).toHaveText('Feature')
          await expect(chatCard.getByTestId('guild-agent-role')).toHaveText('sm')
          // Pixel-free layout checks.
          const rooms = await page.getByTestId('guild-room').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().toJSON()))
          for (const r of rooms) {
            expect(Math.abs(r.top - rooms[0].top)).toBeLessThanOrEqual(1)
            expect(Math.abs(r.width - rooms[0].width)).toBeLessThanOrEqual(1)
          }
          for (let i = 1; i < rooms.length; i++) expect(rooms[i].left).toBeGreaterThanOrEqual(rooms[i - 1].right - 1)
          const opens = await page.getByTestId('guild-agent-card').evaluateAll((cards) => cards.map((c) => {
            const b = c.querySelector('[data-testid="guild-agent-open"]')
            return { card: c.getBoundingClientRect().width, open: b ? b.getBoundingClientRect().width : -1 }
          }))
          const withOpen = opens.filter((o) => o.open > 0) // the unassigned card has no Open button
          expect(withOpen.length).toBeGreaterThan(0)
          for (const o of withOpen) expect(o.open).toBeLessThan(o.card * 0.5)
          const bgs = await page.evaluate(() => {
            const bgOf = (el: Element | null): string => {
              for (let e = el; e; e = e.parentElement) { const c = getComputedStyle(e).backgroundColor; if (c && c !== 'rgba(0, 0, 0, 0)' && c !== 'transparent') return c }
              return 'rgb(255, 255, 255)'
            }
            return { card: bgOf(document.querySelector('[data-testid="guild-agent-card"]')), page: bgOf(document.querySelector('[data-testid="guild-hall"]')) }
          })
          expect(bgs.card).not.toBe(bgs.page)
          // Type scale + marker shape from the mock DOM.
          const ts = await page.evaluate(() => {
            const box = (sel: string) => { const e = document.querySelector(sel)!; const r = e.getBoundingClientRect(); const cs = getComputedStyle(e); return { w: r.width, h: r.height, fs: cs.fontSize, br: cs.borderTopLeftRadius } }
            return {
              h1: box('[data-testid="guild-hall"] h1'),
              search: box('[data-testid="guild-search"]'),
              quest: box('[data-testid="guild-quest-toggle"]'),
              start: box('[data-testid="guild-start-agent"]'),
              open: box('[data-testid="guild-agent-open"]'),
              idle: box('[data-testid="guild-idle-card"]'),
              marker: box('[data-testid="guild-room-marker"]'),
              weekly: box('[data-testid="guild-card-weekly"]'),
              weeklyTitle: box('[data-testid="guild-card-weekly"] [data-testid="guild-card-title-row"] > span'),
            }
          })
          expect(ts.h1.fs).toBe('28px')
          for (const k of ['search', 'quest', 'start'] as const) expect(ts[k].h).toBeGreaterThanOrEqual(40)
          expect(ts.open.h).toBeGreaterThanOrEqual(36)
          expect(ts.open.fs).toBe('13px')
          expect(ts.idle.h).toBeGreaterThanOrEqual(58)
          expect(ts.idle.h).toBeLessThanOrEqual(62)
          expect(Math.round(ts.marker.w)).toBe(10)
          expect(Math.round(ts.marker.h)).toBe(10)
          expect(ts.marker.br).toBe('3px')
          expect(ts.weekly.h).toBeGreaterThanOrEqual(145)
          expect(ts.weekly.h).toBeLessThanOrEqual(155)
          expect(ts.weeklyTitle.fs).toBe('14px')
          for (const k of ['search', 'quest', 'start'] as const) expect(ts[k].fs).toBe('14px')
          const hdr = await page.evaluate(() => ({
            boxW: document.querySelector('[data-testid="guild-search"]')!.closest('label')!.getBoundingClientRect().width,
            metaFs: getComputedStyle(document.querySelector('[data-testid="guild-board"] h2')!.nextElementSibling!).fontSize,
          }))
          expect(Math.round(hdr.boxW)).toBe(260)
          expect(hdr.metaFs).toBe('13px')
          await expect(page.getByTestId('guild-idle-count')).toHaveText('4 · no agents running')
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
