import { test, expect, chromium } from '@playwright/test'
import { build } from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureWebCss } from './webCss.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// Real Chromium (never Electron). Feedback fb_mxr85eyp: the Discussion feed ran past the chat pane's
// right edge. Mounts EpicDetail's scroller + EPIC_FEED_COLUMN_CLASS with the real Turn and EpicQueuePanel
// holding 300+ char unbroken content and proves nothing overflows. PNGs go to test-results/chat-pane-overflow/.
const root = path.resolve(__dirname, '../..')
const OUT = path.join(root, 'test-results/chat-pane-overflow')
const VIEWPORTS = [{ width: 1280, height: 900 }, { width: 1728, height: 1100 }]
const SCHEMES = ['light', 'dark'] as const

test('Chat pane feed: every element stays inside the pane — two viewports, light + dark', async () => {
  const css = ensureWebCss(root)
  const bundle = (await build({
    entryPoints: [path.join(__dirname, 'chat-pane-overflow-entry.tsx')],
    bundle: true, write: false, format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' }, logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"', __APP_VERSION__: '"0.0.0"' },
  })).outputFiles[0].text

  fs.rmSync(OUT, { recursive: true, force: true })
  fs.mkdirSync(OUT, { recursive: true })
  const names: string[] = []
  const pageErrors: string[] = []
  const browser = await chromium.launch()
  try {
    for (const vp of VIEWPORTS) {
      for (const scheme of SCHEMES) {
        const label = `${vp.width}x${vp.height}/${scheme}`
        const ctx = await browser.newContext({ viewport: vp, colorScheme: scheme, timezoneId: 'America/Los_Angeles', locale: 'en-US' })
        const page = await ctx.newPage()
        page.on('pageerror', (e) => pageErrors.push(`${label}: ${e.message}`))
        await page.route('http://fx.test/**', (r) =>
          r.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body class="bg-bg"><div id="root"></div></body></html>` }),
        )
        await page.goto('http://fx.test/')
        expect(await page.evaluate(() => document.characterSet), `${label}: charset`).toBe('UTF-8')
        await page.addScriptTag({ content: bundle })
        await expect(page.getByTestId('epic-queue-panel')).toBeVisible()
        await expect(page.getByTestId('epic-queue-panel-item')).toHaveCount(1)
        await page.getByTestId('chat-fold-tools').click()
        await expect(page.getByTestId('chat-fold-tools-body')).toBeVisible()
        expect(await page.getByTestId('chat-tool-row').count(), `${label}: chat-tool-row present`).toBeGreaterThan(0)
        await page.waitForTimeout(300)
        if (scheme === 'dark') await page.addStyleTag({ content: 'html{filter:invert(1) hue-rotate(180deg)}' })

        const res = await page.getByTestId('epic-detail-body').evaluate((sc) => {
          const cs = getComputedStyle(sc)
          const r = sc.getBoundingClientRect()
          const contentRight = r.left + sc.clientLeft + sc.clientWidth - parseFloat(cs.paddingRight)
          const bad: string[] = []
          for (const el of Array.from(sc.querySelectorAll('[data-testid]'))) {
            const right = el.getBoundingClientRect().right
            if (right > contentRight + 0.5) bad.push(`${el.getAttribute('data-testid')} right=${right.toFixed(1)} > ${contentRight.toFixed(1)}`)
          }
          return { sw: sc.scrollWidth, cw: sc.clientWidth, bad, count: sc.querySelectorAll('[data-testid]').length }
        })
        expect(res.count, `${label}: testids present`).toBeGreaterThan(3)
        expect(res.bad, `${label}: elements past the pane`).toEqual([])
        expect(res.sw, `${label}: scroller scrollWidth ${res.sw} > clientWidth ${res.cw}`).toBeLessThanOrEqual(res.cw)

        const n = `chat-pane-${vp.width}-${scheme}`
        await page.screenshot({ path: path.join(OUT, `${n}.png`) })
        names.push(n)
        await ctx.close()
      }
    }
  } finally {
    await browser.close()
  }
  expect(pageErrors).toEqual([])
  for (const n of names) expect(fs.statSync(path.join(OUT, `${n}.png`)).size).toBeGreaterThan(5_000)
  expect(names).toHaveLength(4)
})
