import { test, expect, chromium, type Browser, type Page } from '@playwright/test'
import { build } from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { outDirFor } from './shotsOutDir.ts'
import { ensureWebCss } from './webCss.ts'

// Real Chromium (never Electron). Measures that every part of the session page sits in one shared column
// at window widths from 760 to 3440. PNGs go to test-results/session-column/.
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '../..')
const OUT = outDirFor(root, { specName: 'session-column' })
const WIDTHS = [760, 900, 1280, 1916, 2560, 3440]
const HEIGHT = 1000
const DARK_WIDTH = 1916
const TOLERANCE = 2
type Scene = 'proposed' | 'active'

/** One column's edges; `bar` is the measured width of its scroller's scrollbar (0 outside the scroller). */
interface Edges { id: string; left: number; right: number; bar: number }

let bundle = ''
let css = ''
let browser: Browser

test.beforeAll(async () => {
  css = ensureWebCss(root)
  bundle = (await build({
    entryPoints: [path.join(__dirname, 'session-column-entry.tsx')],
    bundle: true, write: false, format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' }, logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"', __APP_VERSION__: '"0.0.0"' },
  })).outputFiles[0].text
  fs.rmSync(OUT, { recursive: true, force: true })
  fs.mkdirSync(OUT, { recursive: true })
  // Playwright hides scrollbars by default; the app shows them, and they take width from the feed.
  browser = await chromium.launch({ ignoreDefaultArgs: ['--hide-scrollbars'] })
})

test.afterAll(async () => {
  await browser?.close()
})

async function open(width: number, scheme: 'light' | 'dark', scene: Scene, errors: string[]) {
  const ctx = await browser.newContext({ viewport: { width, height: HEIGHT }, colorScheme: scheme, timezoneId: 'America/Los_Angeles', locale: 'en-US' })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`${scene}/${width}/${scheme}: ${e.message}`))
  await page.route('http://fx.test/**', (r) =>
    r.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html><html class="${scheme}"><head><meta charset="utf-8"><style>${css}</style></head><body class="bg-bg"><div id="root"></div></body></html>` }),
  )
  await page.goto(`http://fx.test/#${scene}`)
  await page.addScriptTag({ content: bundle })
  await expect(page.getByTestId('epic-feed-wrap')).toBeVisible()
  expect((await page.getByTestId('stand-in-sidebar').boundingBox())!.width).toBe(324)
  return { ctx, page }
}

async function edges(page: Page, id: string): Promise<Edges> {
  const el = page.getByTestId(id)
  await expect(el, id).toBeVisible()
  return el.evaluate((node, testid) => {
    const r = node.getBoundingClientRect()
    const scroller = node.closest<HTMLElement>('[data-testid="epic-detail-body"]')
    return { id: testid, left: r.left, right: r.right, bar: scroller ? scroller.offsetWidth - scroller.clientWidth : 0 }
  }, id)
}

/** Every pair shares both edges, but for the scrollbar that only one of the two sits beside. */
function expectSharedEdges(cols: Edges[], where: string) {
  for (const [i, a] of cols.entries()) {
    for (const b of cols.slice(i + 1)) {
      const allowed = TOLERANCE + Math.abs(a.bar - b.bar)
      const detail = `${where}: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`
      expect(Math.abs(a.left - b.left), `left edge, ${detail}`).toBeLessThanOrEqual(allowed)
      expect(Math.abs(a.right - b.right), `right edge, ${detail}`).toBeLessThanOrEqual(allowed)
    }
  }
}

/** Fluid, not fixed: wide windows give a wide column, a small one fills the pane inside its gutters. */
async function expectFluid(page: Page, cols: Edges[], width: number, where: string) {
  const pane = await page.getByTestId('epic-detail').evaluate((el) => {
    const r = el.getBoundingClientRect()
    const cs = getComputedStyle(el.querySelector('[data-testid="epic-detail-body"]')!)
    return { left: r.left + parseFloat(cs.paddingLeft), right: r.right - parseFloat(cs.paddingRight) }
  })
  for (const c of cols) {
    if (width >= 2560) expect(c.right - c.left, `${where}: ${c.id} grows with the window`).toBeGreaterThan(1200)
    if (width === 760) {
      expect(Math.abs(c.left - pane.left), `${where}: ${c.id} starts at the gutter`).toBeLessThanOrEqual(TOLERANCE)
      expect(Math.abs(c.right - (pane.right - c.bar)), `${where}: ${c.id} ends at the gutter`).toBeLessThanOrEqual(TOLERANCE)
    }
  }
}

async function expectInsideBar(page: Page, barId: string, where: string) {
  const res = await page.getByTestId(barId).evaluate((bar) => {
    const b = bar.getBoundingClientRect()
    // display:none parts (the file picker's input) have no box to measure.
    const inner = Array.from(bar.querySelectorAll('[data-testid]')).filter((el) => el.getClientRects().length > 0)
    const bad = inner.filter((el) => {
      const r = el.getBoundingClientRect()
      return r.left < b.left - 0.5 || r.right > b.right + 0.5 || r.top < b.top - 0.5 || r.bottom > b.bottom + 0.5
    })
    return { count: inner.length, bad: bad.map((el) => el.getAttribute('data-testid')) }
  })
  expect(res.count, `${where}: ${barId} has parts to check`).toBeGreaterThan(0)
  expect(res.bad, `${where}: parts past ${barId}`).toEqual([])
}

/** Opens the Detail menu, checks it is whole and on top, and closes it again. */
async function expectMenuOnTop(page: Page, where: string) {
  await page.getByTestId('chat-detail-menu').click()
  const menu = page.getByRole('menu', { name: 'Chat detail level' })
  await expect(menu).toBeVisible()
  const m = await menu.evaluate((el) => {
    const r = el.getBoundingClientRect()
    const p = el.closest('[data-testid="epic-detail"]')!.getBoundingClientRect()
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    return {
      inside: r.left >= p.left && r.right <= p.right && r.top >= p.top && r.bottom <= p.bottom,
      onTop: !!hit && el.contains(hit),
      boxes: `menu ${r.left},${r.top} ${r.right},${r.bottom}; pane ${p.left},${p.top} ${p.right},${p.bottom}`,
    }
  })
  expect(m.inside, `${where}: menu inside the pane (${m.boxes})`).toBe(true)
  expect(m.onTop, `${where}: menu is topmost at its centre`).toBe(true)
  await page.getByTestId('chat-detail-menu').click()
  await expect(menu).toHaveCount(0)
}

/** The full tool results of session-column-entry.tsx, in row order. */
const SAMPLE_RESULTS = [
  'export function rows(season) { return season.baskets.map((basket) => weigh(basket, season.scale)) }',
  'src/report/page.ts:42: const weights = await loadWeights(season.id, { fresh: true, units: "kg" })',
  '12 passed',
]

/** The reply's tool table is as wide as its text, a long result leaves room for the call, and only CSS cuts a result. */
async function expectToolTable(page: Page, width: number, where: string) {
  const turn = page.getByTestId('chat-turn-assistant').filter({ hasText: 'Weights are read twice' })
  await turn.getByRole('button', { name: /Used 3 tools/ }).click()
  await expect(turn.getByTestId('chat-tool-table')).toBeVisible()
  const m = await turn.evaluate((t) => {
    const w = (el: Element) => el.getBoundingClientRect().width
    return {
      text: w(t.querySelector('.prose-chat')!),
      table: w(t.querySelector('[data-testid="chat-tool-table"]')!),
      results: Array.from(t.querySelectorAll('[data-testid="chat-tool-row-result"]')).map(w),
      args: Array.from(t.querySelectorAll('[data-testid="chat-tool-row-arg"]')).map(w),
      resultCells: Array.from(t.querySelectorAll('[data-testid="chat-tool-row-result"]')).map((el) => ({
        text: el.textContent, scroll: el.scrollWidth, client: el.clientWidth,
      })),
    }
  })
  expect(m.table, `${where}: tool table vs text body ${m.text}`).toBeGreaterThanOrEqual(0.9 * m.text)
  expect(m.results).toHaveLength(3)
  for (const r of m.results) expect(r, `${where}: tool result vs table ${m.table}`).toBeLessThanOrEqual(0.4 * m.table + 1)
  expect(m.args).toHaveLength(3)
  for (const a of m.args) expect(a, `${where}: tool call vs table ${m.table}`).toBeGreaterThanOrEqual(0.2 * m.table - 1)
  expect(m.resultCells.map((c) => c.text), `${where}: full result text`).toEqual(SAMPLE_RESULTS)
  if (width >= 2560) {
    for (const c of m.resultCells) expect(c.scroll, `${where}: result not truncated: ${c.text}`).toBeLessThanOrEqual(c.client + 1)
  }
}

/** Every line of the sample title shows without scrolling. */
async function expectWholeTitle(page: Page, where: string) {
  const t = await page.getByTestId('epic-detail-title').evaluate((el) => ({ scroll: el.scrollHeight, client: el.clientHeight }))
  expect(t.scroll, `${where}: title has no hidden lines`).toBeLessThanOrEqual(t.client + 1)
}

async function shoot(page: Page, scheme: 'light' | 'dark', name: string) {
  if (scheme === 'dark') await page.addStyleTag({ content: 'html{filter:invert(1) hue-rotate(180deg)}' })
  const file = path.join(OUT, `${name}.png`)
  await page.screenshot({ path: file })
  expect(fs.statSync(file).size, `${name}.png non-empty`).toBeGreaterThan(5_000)
}

const RUNS = [...WIDTHS.map((width) => ({ width, scheme: 'light' as const })), { width: DARK_WIDTH, scheme: 'dark' as const }]

test('proposed session: feed, proposal card and approval bar share one column', async () => {
  const errors: string[] = []
  for (const { width, scheme } of RUNS) {
    const where = `proposed ${width} ${scheme}`
    const { ctx, page } = await open(width, scheme, 'proposed', errors)
    await expect(page.getByTestId('epic-send-back'), 'the widest button row').toBeVisible()
    const cols: Edges[] = []
    for (const id of ['epic-feed-wrap', 'inbound-proposal-card', 'epic-approval-column']) cols.push(await edges(page, id))
    expectSharedEdges(cols, where)
    await expectFluid(page, cols, width, where)
    await expectInsideBar(page, 'epic-approval-bar', where)
    await expectMenuOnTop(page, where)
    await shoot(page, scheme, `proposed-${width}-${scheme}`)
    await ctx.close()
  }
  expect(errors).toEqual([])
})

test('active session: feed, composer, PRDs and Runs share one column', async () => {
  const errors: string[] = []
  for (const { width, scheme } of RUNS) {
    const where = `active ${width} ${scheme}`
    const { ctx, page } = await open(width, scheme, 'active', errors)
    await expectWholeTitle(page, where)
    await expectToolTable(page, width, where)
    const cols = [await edges(page, 'epic-feed-wrap'), await edges(page, 'epic-composer-column')]
    await expectInsideBar(page, 'epic-composer', where)
    await expectMenuOnTop(page, where)
    await shoot(page, scheme, `active-${width}-${scheme}`)
    await page.getByRole('tab', { name: /^PRDs/ }).click()
    cols.push(await edges(page, 'epic-prds-placeholder'))
    await page.getByRole('tab', { name: /^Runs/ }).click()
    cols.push(await edges(page, 'epic-runs-placeholder'))
    expectSharedEdges(cols, where)
    await expectFluid(page, cols, width, where)
    await ctx.close()
  }
  expect(errors).toEqual([])
})

test('Detail menu stays whole and on top with the side panel open at 1280', async () => {
  const errors: string[] = []
  for (const scene of ['proposed', 'active'] as const) {
    const { ctx, page } = await open(1280, 'light', scene, errors)
    await page.getByTestId('epic-activity-open').click()
    await expect(page.getByTestId('side-panel')).toBeVisible()
    await expectMenuOnTop(page, `${scene} 1280 with the side panel`)
    await ctx.close()
  }
  expect(errors).toEqual([])
})
