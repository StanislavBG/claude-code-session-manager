import { test, expect, chromium, type Page } from '@playwright/test'
import { build } from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureWebCss } from './webCss.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// Real Chromium (never Electron). Mounts the real EpicQueueControls → EpicQueue at its 352px rail
// width with worst-case rows (sessions-rail-entry.tsx) in both densities, light and dark, and proves
// by layout measurement that nothing overflows horizontally, every title keeps >=96px, the collapse
// gutter shares the rail surface, and collapse/expand change the width.
// Output goes to test-results/sessions-rail/ (gitignored) — never a tracked path.
const root = path.resolve(__dirname, '../..')
const OUT = path.join(root, 'test-results/sessions-rail')
const VIEWPORT = { width: 1200, height: 1000 }
const DENSITIES = ['comfortable', 'compact'] as const
const SCHEMES = ['light', 'dark'] as const

async function assertNoOverflow(page: Page, label: string) {
  for (const id of ['epic-queue-scroller', 'sessions-rail', 'epic-queue-hotkeys', 'epic-queue-widget']) {
    const [sw, cw] = await page.getByTestId(id).evaluate((e) => [e.scrollWidth, e.clientWidth])
    expect(sw, `${label}: ${id} scrollWidth ${sw} > clientWidth ${cw}`).toBeLessThanOrEqual(cw)
  }
  const rail = (await page.getByTestId('sessions-rail').boundingBox())!
  const rows = await page.getByTestId('epic-queue-row').all()
  const ids = await page.$$eval('[data-testid=epic-queue-row]', (els) => els.map((e) => e.getAttribute('data-epic-id')).sort())
  expect(ids, `${label}: rows`).toEqual(['ep-both', 'ep-home', 'ep-inbound', 'ep-long', 'ep-queued', 'ep-refuted', 'ep-script', 'ep-worktree'])
  for (const [i, r] of rows.entries()) {
    const [sw, cw] = await r.evaluate((e) => [e.scrollWidth, e.clientWidth])
    expect(sw, `${label}: row[${i}] overflows ${sw}>${cw}`).toBeLessThanOrEqual(cw)
    const b = (await r.boundingBox())!
    expect(b.x + b.width, `${label}: row[${i}] right edge`).toBeLessThanOrEqual(rail.x + rail.width)
  }
}

async function assertTitles(page: Page, label: string) {
  const widths = await page.$$eval('[data-testid=epic-queue-row]', (rows) =>
    rows.map((row) => {
      const full = row.parentElement!.querySelector('[data-testid=epic-queue-row-menu-trigger]')!.getAttribute('aria-label')!.replace(/^Actions for /, '')
      const el = Array.from(row.querySelectorAll('span[title]')).find((s) => s.getAttribute('title') === full) as HTMLElement | undefined
      return { id: row.getAttribute('data-epic-id'), w: el ? el.getBoundingClientRect().width : -1 }
    }))
  for (const { id, w } of widths) expect(w, `${label}: title of ${id} is ${w}px`).toBeGreaterThanOrEqual(96)
  const both = page.locator('[data-testid=epic-queue-row][data-epic-id=ep-both]')
  await expect(both.getByTestId('epic-inbound-tag')).toHaveCount(1)
  await expect(both.getByTestId('epic-started-by')).toHaveCount(1)
}

async function assertChipsFit(page: Page, label: string) {
  const bad = await page.$$eval('[data-testid=epic-queue-row]', (rows) => {
    const out: string[] = []
    const inside = (a: DOMRect, b: DOMRect) => a.left >= b.left - 0.5 && a.right <= b.right + 0.5 && a.top >= b.top - 0.5 && a.bottom <= b.bottom + 0.5
    for (const row of rows) {
      const rb = row.getBoundingClientRect()
      for (const chip of Array.from(row.querySelectorAll('[data-testid=epic-inbound-tag],[data-testid=epic-started-by]'))) {
        const cb = chip.getBoundingClientRect()
        const pb = chip.parentElement!.getBoundingClientRect()
        const tid = chip.getAttribute('data-testid')
        if (!inside(cb, rb)) out.push(`${row.getAttribute('data-epic-id')} ${tid} outside row`)
        if (!inside(cb, pb)) out.push(`${row.getAttribute('data-epic-id')} ${tid} outside parent`)
      }
    }
    return out
  })
  expect(bad, `${label}: clipped chips`).toEqual([])
}

async function assertSurface(page: Page, label: string) {
  const wrap = page.getByTestId('sessions-rail')
  const s = await wrap.evaluate((e) => { const c = getComputedStyle(e); return [c.backgroundColor, c.borderRightWidth] })
  expect(s, `${label}: wrapper surface`).toEqual(['rgb(239, 230, 211)', '1px'])
  const a = await page.locator('[data-testid=sessions-rail] aside').evaluate((e) => { const c = getComputedStyle(e); return [c.backgroundColor, c.borderRightWidth] })
  expect(a, `${label}: aside surface`).toEqual(['rgba(0, 0, 0, 0)', '0px'])
  const w = (await wrap.boundingBox())!
  expect(w.width, `${label}: rail width`).toBe(352)
  const c = (await page.getByTestId('sessions-rail-collapse').boundingBox())!
  expect(c.x >= w.x && c.y >= w.y && c.x + c.width <= w.x + w.width && c.y + c.height <= w.y + w.height, `${label}: collapse inside wrapper`).toBe(true)
}

test('Sessions rail: no side scroll, titles keep room, collapse works — both densities, light + dark', async () => {
  const css = ensureWebCss(root)
  const bundle = (await build({
    entryPoints: [path.join(__dirname, 'sessions-rail-entry.tsx')],
    bundle: true, write: false, format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' }, logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"', __APP_VERSION__: '"0.0.0"' },
  })).outputFiles[0].text

  fs.rmSync(OUT, { recursive: true, force: true }) // a stale PNG must not pass
  fs.mkdirSync(OUT, { recursive: true })
  const names: string[] = []
  const browser = await chromium.launch() // never Electron
  const pageErrors: string[] = []
  try {
    for (const density of DENSITIES) {
      for (const scheme of SCHEMES) {
        const label = `${density}/${scheme}`
        const ctx = await browser.newContext({ viewport: VIEWPORT, colorScheme: scheme, timezoneId: 'America/Los_Angeles', locale: 'en-US' })
        const page = await ctx.newPage()
        page.on('pageerror', (e) => pageErrors.push(`${label}: ${e.message}`))
        await page.route('http://fx.test/**', (r) =>
          r.fulfill({ contentType: 'text/html', body: `<!doctype html><html><head><style>${css}</style></head><body class="bg-bg"><div id="root"></div></body></html>` }),
        )
        await page.goto(`http://fx.test/#${density}`)
        await page.addScriptTag({ content: bundle })
        await expect(page.getByTestId('epic-queue-scroller')).toBeVisible()
        await expect(page.locator('[data-testid=epic-queue-row][data-epic-id=ep-both]')).toBeVisible()
        await page.waitForTimeout(300) // fonts settle

        if (scheme === 'light') {
          const b = page.locator('[data-testid=epic-queue-row][data-epic-id=ep-both]')
          await expect(b.getByTestId('epic-inbound-tag'), `${label}: inbound tone`).toHaveCSS('color', 'rgb(123, 86, 14)')
          await expect(b.getByTestId('epic-started-by'), `${label}: started-by tone`).toHaveCSS('color', 'rgb(3, 105, 161)')
        }
        if (scheme === 'light') await assertSurface(page, label) // the inverted render changes computed colours of nothing, but assert on the true palette
        if (scheme === 'dark') await page.addStyleTag({ content: 'html{filter:invert(1) hue-rotate(180deg)}' })
        await assertNoOverflow(page, label)
        await assertTitles(page, label)
        await assertChipsFit(page, label)

        const n = `sessions-rail-${density}-${scheme}`
        await page.screenshot({ path: path.join(OUT, `${n}.png`) })
        names.push(n)

        // Search field open.
        await page.getByRole('button', { name: 'Search sessions' }).click()
        await expect(page.getByRole('textbox', { name: 'Search sessions' })).toBeVisible()
        await assertNoOverflow(page, `${label}+search`)

        // Collapse / expand.
        await page.getByTestId('sessions-rail-collapse').click()
        expect((await page.getByTestId('sessions-rail').boundingBox())!.width, `${label}: collapsed width`).toBe(32)
        await page.getByTestId('sessions-rail-expand').click()
        expect((await page.getByTestId('sessions-rail').boundingBox())!.width, `${label}: expanded width`).toBe(352)
        await ctx.close()
      }
    }
  } finally {
    await browser.close()
  }
  expect(pageErrors).toEqual([])
  for (const n of names) {
    const f = path.join(OUT, `${n}.png`)
    expect(fs.existsSync(f), `${n}.png was not written`).toBe(true)
    expect(fs.statSync(f).size).toBeGreaterThan(10_000)
  }
  expect(names).toHaveLength(4)
})
