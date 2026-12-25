import { test, expect, chromium, type Browser, type Page, type Route } from '@playwright/test'
import { build, type Plugin } from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { outDirFor } from './shotsOutDir.ts'
import { ensureWebCss } from './webCss.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// Real Chromium (never Electron). Mounts the real EpicsWorkspace with 300 artifacts over 12 sessions
// (artifacts-panel-entry.tsx) and measures every state of the right-hand panel, light and dark: nothing
// overflows sideways, rows and the strip stay slim, the conversation keeps its room, files really load.
// PNGs go to test-results/artifacts-panel/ (gitignored).
const root = path.resolve(__dirname, '../..')
const OUT = outDirFor(root, { specName: 'artifacts-panel' })
const SCHEMES = ['light', 'dark'] as const
type Scheme = (typeof SCHEMES)[number]
const NARROW = 1100 // below this the open panel covers the session

const HTML_TEXT = 'Fixture HTML report body'
const HTML = `<!doctype html><body style="font:16px sans-serif;padding:24px"><h1>Quarterly report</h1><p>${HTML_TEXT}</p></body>`
// 320×180 colour bars: a PNG, and a one-second VP8 clip.
const PNG = Buffer.from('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', 'base64')
const WEBM = Buffer.from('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', 'base64')
const FIXTURES: Record<string, { contentType: string; body: string | Buffer }> = {
  '.html': { contentType: 'text/html', body: HTML },
  '.png': { contentType: 'image/png', body: PNG },
  '.webm': { contentType: 'video/webm', body: WEBM },
}

// smfile:// does not exist here and page.route cannot see it, so the bundle's smfileUrl builds an http URL
// the spec can answer. Everything else in state/editor stays real.
const smfileOverHttp: Plugin = {
  name: 'smfile-over-http',
  setup(b) {
    const real = path.join(root, 'src/renderer/state/editor.ts')
    b.onResolve({ filter: /(^|\/)editor$/ }, (args) => {
      if (args.namespace === 'smfile-http' || path.resolve(args.resolveDir, args.path) !== real.replace(/\.ts$/, '')) return undefined
      return { path: real, namespace: 'smfile-http' }
    })
    b.onLoad({ filter: /.*/, namespace: 'smfile-http' }, () => ({
      loader: 'ts',
      resolveDir: path.dirname(real),
      contents: `export * from ${JSON.stringify(real)}
export function smfileUrl(p: string): string { return 'http://fx.test/smfile' + p.split('/').map(encodeURIComponent).join('/') }`,
    }))
  },
}

let css = ''
let bundle = ''
let browser: Browser
let pageErrors: string[] = []

test.beforeAll(async () => {
  css = ensureWebCss(root) + fs.readFileSync(path.join(root, 'node_modules/@xterm/xterm/css/xterm.css'), 'utf8')
  bundle = (await build({
    entryPoints: [path.join(__dirname, 'artifacts-panel-entry.tsx')],
    bundle: true, write: false, format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' }, logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"', __APP_VERSION__: '"0.0.0"' },
    plugins: [smfileOverHttp],
  })).outputFiles[0].text
  // A stale PNG must not pass. Only our own files go: SM_SHOTS_OUT may name a shared folder.
  fs.mkdirSync(OUT, { recursive: true })
  for (const f of fs.readdirSync(OUT)) if (/-(light|dark)\.png$/.test(f)) fs.rmSync(path.join(OUT, f))
  browser = await chromium.launch() // never Electron
})
test.afterAll(async () => { await browser?.close() })
test.beforeEach(() => { pageErrors = [] })
test.afterEach(() => { expect(pageErrors).toEqual([]) })

function serve(r: Route) {
  const { pathname } = new URL(r.request().url())
  if (!pathname.startsWith('/smfile/')) {
    return r.fulfill({ contentType: 'text/html', body: `<!doctype html><html><head><style>${css}</style></head><body class="bg-bg"><div id="root"></div></body></html>` })
  }
  const fx = FIXTURES[path.extname(pathname)]
  if (!fx) return r.fulfill({ status: 404, body: '' })
  // Byte ranges, as the app's smfile handler serves them: without them Chromium cannot seek.
  const range = /^bytes=(\d+)-(\d*)$/.exec(r.request().headers().range ?? '')
  if (!range) return r.fulfill(fx)
  const all = Buffer.from(fx.body)
  const from = Number(range[1])
  const to = range[2] ? Math.min(Number(range[2]), all.length - 1) : all.length - 1
  return r.fulfill({
    status: 206, contentType: fx.contentType, body: all.subarray(from, to + 1),
    headers: { 'accept-ranges': 'bytes', 'content-range': `bytes ${from}-${to}/${all.length}` },
  })
}

async function open(scheme: Scheme, width = 1440, height = 900, panelWidth?: number): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width, height }, colorScheme: scheme, timezoneId: 'America/Los_Angeles', locale: 'en-US' })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => pageErrors.push(`${width}/${scheme}: ${e.message}`))
  await page.route('http://fx.test/**', serve)
  await page.goto(`http://fx.test/${panelWidth ? `#width=${panelWidth}` : ''}`)
  await page.addScriptTag({ content: bundle })
  await expect(page.getByTestId('artifact-strip-count')).toHaveText('25')
  await expect(page.getByTestId('epic-detail')).toBeVisible()
  // The app ships one light palette: dark = colour-scheme emulation plus an inverted render.
  if (scheme === 'dark') await page.addStyleTag({ content: 'html{filter:invert(1) hue-rotate(180deg)}' })
  return page
}

const rows = (page: Page) => page.getByTestId('artifact-row')
const row = (page: Page, title: string) => rows(page).filter({ has: page.getByText(title, { exact: true }) })
const openList = async (page: Page) => {
  await page.getByTestId('artifact-strip').click()
  await expect(rows(page).first()).toBeVisible()
}

/** Rows wholly inside the list's own viewport and the window. */
const visibleRows = (page: Page) => page.getByTestId('artifact-rows').evaluate((list) => {
  const box = list.getBoundingClientRect()
  return Array.from(list.querySelectorAll('[data-testid=artifact-row]')).filter((el) => {
    const r = el.getBoundingClientRect()
    return r.top >= box.top && r.bottom <= Math.min(box.bottom, window.innerHeight)
  }).length
})

/** The checks every scene shares, then its PNG. */
async function settle(page: Page, name: string, scheme: Scheme, { tabsScroll = false } = {}) {
  await page.waitForTimeout(300) // fonts and transitions settle
  const m = await page.evaluate((tabsMayScroll) => {
    const shown = (el: Element) => el.getClientRects().length > 0
    const all = (sel: string) => Array.from(document.querySelectorAll(sel)).filter(shown)
    const doc = document.documentElement
    const sideways: string[] = []
    if (doc.scrollWidth > doc.clientWidth) sideways.push(`page ${doc.scrollWidth} > ${doc.clientWidth}`)
    for (const id of ['page', 'epics-workspace', 'side-panel', 'side-panel-body', 'artifact-explorer', 'artifact-explorer-bar', 'artifact-list', 'artifact-rows', 'artifact-viewer']) {
      for (const el of all(`[data-testid=${id}]`)) {
        if (el.scrollWidth > el.clientWidth) sideways.push(`${id} ${el.scrollWidth} > ${el.clientWidth}`)
        if (el.getBoundingClientRect().right > window.innerWidth + 0.5) sideways.push(`${id} ends outside the window`)
      }
    }
    const panel = document.querySelector('[data-testid=side-panel]')
    const edge = panel?.getBoundingClientRect()
    for (const el of all('[data-testid=side-panel] button, [data-testid=side-panel] input')) {
      if (el.closest('[data-testid=artifact-kinds]')) continue // that line scrolls sideways; measured below
      if (tabsMayScroll && el.closest('[role=tablist]')) continue
      const r = el.getBoundingClientRect()
      if (r.right > edge!.right + 0.5 || r.left < edge!.left - 0.5) sideways.push(`${el.getAttribute('data-testid') ?? el.textContent} is outside the panel`)
    }
    // The kind chips: one row, at most 28px tall, the picked chip wholly inside the line.
    const kinds: string[] = []
    for (const line of all('[data-testid=artifact-kinds]')) {
      const box = line.getBoundingClientRect()
      const chips = Array.from(line.querySelectorAll('button')).map((el) => ({ on: el.getAttribute('aria-pressed') === 'true', r: el.getBoundingClientRect() }))
      if (box.height > 28) kinds.push(`the line is ${box.height}px tall`)
      if (new Set(chips.map((c) => c.r.top)).size !== 1) kinds.push('the chips wrap')
      if (box.right > edge!.right + 0.5 || box.left < edge!.left - 0.5) kinds.push('the line is outside the panel')
      const on = chips.filter((c) => c.on)
      if (on.length !== 1) kinds.push(`${on.length} picked chips`)
      for (const { r } of on) if (r.left < box.left - 0.5 || r.right > box.right + 0.5) kinds.push('the picked chip is cut off')
    }
    const width = (sel: string) => all(sel)[0]?.getBoundingClientRect().width ?? null
    return {
      sideways,
      kinds,
      rows: all('[data-testid=artifact-row]').map((el) => el.getBoundingClientRect().height),
      strip: width('[data-testid=artifact-strip]'),
      conversation: width('[data-testid=epic-detail]'),
      expanded: !!document.querySelector('[data-testid=side-panel-expand][aria-label="Restore panel"]'),
      window: window.innerWidth,
    }
  }, tabsScroll)
  const label = `${name}/${scheme}`
  expect(m.sideways, `${label}: sideways overflow`).toEqual([])
  expect(m.kinds, `${label}: kind chips`).toEqual([])
  if (m.rows.length) expect(Math.max(...m.rows), `${label}: tallest row`).toBeLessThanOrEqual(28)
  if (m.strip !== null) expect(m.strip, `${label}: strip width`).toBeLessThanOrEqual(32)
  if (m.expanded || m.window < NARROW) expect(m.conversation, `${label}: the panel covers the conversation`).toBeNull()
  else expect(m.conversation ?? 0, `${label}: conversation width`).toBeGreaterThanOrEqual(360)

  const file = path.join(OUT, `${name}-${scheme}.png`)
  await page.screenshot({ path: file })
  expect(fs.statSync(file).size, `${label}: PNG is trivial`).toBeGreaterThan(10_000)
  return m
}

/** Reach the last chip by wheel, pick it, then wheel back to the first. */
async function walkKinds(page: Page, label: string) {
  const kinds = page.getByTestId('artifact-kinds')
  const chips = kinds.getByRole('button')
  const inside = (which: 'first' | 'last') => kinds.evaluate((line, w) => {
    const box = line.getBoundingClientRect()
    const all = line.querySelectorAll('button')
    const r = all[w === 'first' ? 0 : all.length - 1].getBoundingClientRect()
    return r.left >= box.left - 0.5 && r.right <= box.right + 0.5
  }, which)
  await kinds.hover()
  await page.mouse.wheel(0, 1000)
  await expect.poll(() => inside('last'), { message: `${label}: wheel reaches the last chip` }).toBe(true)
  await chips.last().click()
  await expect(chips.last()).toHaveAttribute('aria-pressed', 'true')
  await page.mouse.wheel(0, -1000)
  await expect.poll(() => inside('first'), { message: `${label}: wheel returns to the first chip` }).toBe(true)
}

/** The first row inside the rows' box, and whether the rows overflow it. */
const topRow = (page: Page) => page.getByTestId('artifact-rows').evaluate((list) => {
  const top = list.getBoundingClientRect().top
  const all = Array.from(list.querySelectorAll('[data-testid=artifact-row]'))
  return { index: all.findIndex((el) => el.getBoundingClientRect().top >= top - 0.5), overflows: list.scrollHeight > list.clientHeight, scrollTop: list.scrollTop }
})
const scrollRows = async (page: Page, top: number) => {
  await page.getByTestId('artifact-rows').evaluate((el, t) => { el.scrollTop = t }, top)
  await expect.poll(async () => (await topRow(page)).scrollTop).toBe(top)
  await page.waitForTimeout(50) // its scroll event has run
}

/** Each opens its file from the list and proves the content loaded. */
const FILES = {
  html: async (page: Page) => {
    await row(page, 'Quarterly report').click()
    await expect(page.frameLocator('[data-testid=artifact-viewer] iframe').getByText(HTML_TEXT)).toBeVisible()
  },
  markdown: async (page: Page) => {
    await row(page, 'Release notes').click()
    await expect(page.getByTestId('artifact-viewer').getByText('Fixture markdown body: the panel shows this text.')).toBeVisible()
  },
  image: async (page: Page) => {
    await row(page, 'Report chart').click()
    await expect.poll(() => page.locator('[data-testid=artifact-viewer] img').evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
  },
  video: async (page: Page) => {
    await row(page, 'Report walkthrough').click()
    await expect.poll(() => page.locator('[data-testid=artifact-viewer] video').evaluate((el) => (el as HTMLVideoElement).readyState)).toBeGreaterThanOrEqual(1)
  },
}

for (const scheme of SCHEMES) {
  test(`Artifacts panel ${scheme}: closed strip, list, search`, async () => {
    const page = await open(scheme)
    expect((await settle(page, 'closed-strip', scheme)).strip, 'the strip shows').not.toBeNull()

    await openList(page)
    await expect(rows(page)).toHaveCount(25)
    expect(await visibleRows(page), 'session rows visible at 900px').toBeGreaterThanOrEqual(20)
    await settle(page, 'list', scheme)

    // The whole project: 300 artifacts, a page at a time, under session titles.
    await page.getByTestId('artifact-scope-project').click()
    await expect(rows(page)).toHaveCount(100)
    await expect(page.getByTestId('artifact-kinds').getByRole('button', { name: 'All 300' })).toBeVisible()
    expect(await visibleRows(page), 'project rows visible at 900px').toBeGreaterThanOrEqual(20)
    await settle(page, 'list-project', scheme)
    while (await page.getByTestId('artifact-show-more').count()) await page.getByTestId('artifact-show-more').click()
    await expect(rows(page)).toHaveCount(300)
    await expect(page.getByTestId('artifact-group-title')).toHaveCount(12)

    await page.getByLabel('Search artifacts').fill('report')
    await page.getByTestId('artifact-kinds').getByRole('button', { name: /^Image/ }).click()
    await expect(rows(page)).toHaveCount(24) // two matching images per session
    await settle(page, 'search-chip', scheme)
    await page.context().close()
  })

  for (const [kind, openFile] of Object.entries(FILES)) {
    test(`Artifacts panel ${scheme}: ${kind} open`, async () => {
      const page = await open(scheme)
      await openList(page)
      await openFile(page)
      await settle(page, `${kind}-open`, scheme)
      await page.context().close()
    })
  }

  test(`Artifacts panel ${scheme}: expanded side by side`, async () => {
    const page = await open(scheme)
    await openList(page)
    await FILES.html(page)
    await page.getByTestId('side-panel-expand').click()
    await expect(rows(page).first()).toBeVisible()
    const m = await settle(page, 'expanded', scheme)
    expect(m.expanded).toBe(true)
    const list = (await page.getByTestId('artifact-explorer-list').boundingBox())!
    const detail = (await page.getByTestId('artifact-explorer-detail').boundingBox())!
    expect(list.x + list.width, 'the list ends where the file starts').toBeLessThanOrEqual(detail.x + 0.5)
    await expect(page.frameLocator('[data-testid=artifact-viewer] iframe').getByText(HTML_TEXT)).toBeVisible()
    await page.context().close()
  })

  test(`Artifacts panel ${scheme}: Terminal view`, async () => {
    const page = await open(scheme)
    await page.getByTestId('epic-mode-terminal').click()
    await openList(page)
    await expect(page.locator('[data-testid=epic-terminal-host] .xterm-screen')).toBeVisible()
    await settle(page, 'terminal', scheme)
    await page.context().close()
  })

  test(`Artifacts panel ${scheme}: list at 1000x800`, async () => {
    const page = await open(scheme, 1000, 800)
    await openList(page)
    await settle(page, 'list-1000', scheme)
    await page.context().close()
  })

  for (const width of [320, 416, 560]) {
    test(`Artifacts panel ${scheme}: ${width}px wide`, async () => {
      const page = await open(scheme, 1440, 900, width)
      await openList(page)
      expect((await page.getByTestId('side-panel').boundingBox())!.width).toBe(width)
      await page.getByTestId('artifact-scope-project').click()
      await settle(page, `list-${width}`, scheme)
      await walkKinds(page, `${width}`)

      // Back shows the hidden list again: same chip in view, same offset.
      const kinds = page.getByTestId('artifact-kinds')
      await scrollRows(page, 140)
      const openAt = rows(page).nth((await topRow(page)).index + 3)
      const title = (await openAt.getByTestId('artifact-row-title').textContent())!
      await openAt.click()
      await expect(page.getByTestId('artifact-explorer-title')).toHaveText(title)
      await page.getByRole('button', { name: 'Back', exact: true }).click()
      expect((await topRow(page)).scrollTop, 'Back keeps the offset').toBe(140)
      await expect(page.getByTestId('artifact-scope-project')).toHaveAttribute('aria-pressed', 'true')
      await settle(page, `list-${width}-last-chip`, scheme)

      // A search from a scrolled list starts at its first match.
      await kinds.getByRole('button', { name: /^All/ }).click()
      await scrollRows(page, 900)
      await page.getByLabel('Search artifacts').fill('report')
      await expect(kinds.getByRole('button', { name: 'All 48', exact: true })).toBeVisible()
      await expect(kinds.getByRole('button', { name: 'Audio 0', exact: true })).toHaveCount(1)
      expect(await topRow(page), 'the first match is the first visible row').toEqual({ index: 0, overflows: true, scrollTop: 0 })

      // The open-file bar.
      await rows(page).nth(5).click()
      const bar = page.getByTestId('artifact-explorer-bar')
      await expect(bar).toBeVisible()
      const m = await bar.evaluate((el) => {
        const box = el.getBoundingClientRect()
        const kids = Array.from(el.children).map((k) => k.getBoundingClientRect())
        return {
          height: box.height,
          outside: kids.filter((r) => r.left < box.left || r.right > box.right || r.top < box.top || r.bottom > box.bottom).length,
          overlaps: kids.filter((r, i) => i > 0 && r.left < kids[i - 1].right - 0.5).length,
          title: el.querySelector('[data-testid=artifact-explorer-title]')!.getBoundingClientRect().width,
        }
      })
      expect(m).toMatchObject({ outside: 0, overlaps: 0 })
      expect(m.height, 'one line').toBeLessThanOrEqual(32)
      expect(m.title, 'title width').toBeGreaterThanOrEqual(width === 560 ? 240 : 100)
      await settle(page, `file-${width}`, scheme)

      // Every bar button by keyboard, in order, then by mouse.
      const names = ['Back', 'Previous', 'Next', 'Open in File Explorer', 'Open folder']
      const button = (name: string) => bar.getByRole('button', { name, exact: true })
      await button('Back').focus()
      for (const [i, name] of names.entries()) {
        if (i > 0) await page.keyboard.press('Tab')
        await expect(button(name)).toBeFocused()
        await expect(button(name)).toHaveAttribute('title', name)
        await button(name).click({ trial: true }) // nothing covers it
      }
      await button('Next').click()
      await expect(page.getByTestId('artifact-explorer-position')).toHaveText('7 of 48')
      await button('Previous').focus()
      await page.keyboard.press('Enter')
      await expect(page.getByTestId('artifact-explorer-position')).toHaveText('6 of 48')
      await button('Back').focus()
      await page.keyboard.press('Enter')
      await expect(rows(page).first()).toBeVisible()

      await page.getByLabel('Search artifacts').fill('')
      await page.getByTestId('side-panel-expand').click()
      await walkKinds(page, `expanded from ${width}`)
      await rows(page).first().click()
      await settle(page, `expanded-from-${width}`, scheme)
      await walkKinds(page, `beside a file, from ${width}`)
      await page.context().close()
    })
  }
  for (const width of [320, 560]) {
    test(`Artifacts panel ${scheme}: slim tab row at ${width}px`, async () => {
      const page = await open(scheme, 1440, 900, width)
      await openList(page)
      const tabRow = page.getByTestId('side-panel').locator('> div', { has: page.getByRole('tablist') }).first()
      const check = async (label: string) => {
        const height = (await tabRow.boundingBox())!.height
        expect(height, `${label}: tab row height`).toBeLessThanOrEqual(38)
        for (const id of ['side-panel-expand', 'side-panel-close']) await page.getByTestId(id).click({ trial: true })
        const small = await tabRow.evaluate((el) => Array.from(el.querySelectorAll('button')).filter((b) => {
          const r = b.getBoundingClientRect()
          return parseFloat(getComputedStyle(b).fontSize) < 12 || r.height < 24 || r.width < 16
        }).map((b) => b.textContent))
        expect(small, `${label}: too small to read or hit`).toEqual([])
      }
      await check('fixed tabs')
      await page.getByTestId('side-panel-tab-activity').click()
      await page.getByTestId('side-panel-tab-artifacts').click()

      const long = 'a-long-file-name-that-does-not-fit-the-tab-row.png'
      await page.evaluate((name) => { for (const n of ['one.png', 'two.png', name]) (window as any).openFileTab(n, 'image') }, long)
      const tabs = page.getByTestId('side-panel').getByRole('tablist')
      const inView = (id: string) => tabs.evaluate((line, tab) => {
        const box = line.getBoundingClientRect()
        const r = line.querySelector(`[data-testid="side-panel-tab-${tab}"]`)!.getBoundingClientRect()
        return r.left >= box.left - 0.5 && r.left < box.right - 20
      }, id)
      await expect(page.getByTestId(`side-panel-tab-${long}`)).toHaveAttribute('aria-selected', 'true')
      await expect.poll(() => inView(long), { message: 'the opened tab is in view' }).toBe(true)
      const closeInView = () => tabs.evaluate((line, tab) => {
        const box = line.getBoundingClientRect()
        const r = line.querySelector(`[data-testid="side-panel-tab-close-${tab}"]`)!.getBoundingClientRect()
        return r.left >= box.left - 0.5 && r.right <= box.right + 0.5
      }, long)
      await expect.poll(closeInView, { message: 'the opened tab can be closed without scrolling' }).toBe(true)
      await check('long file tabs')
      await settle(page, `tabs-${width}`, scheme, { tabsScroll: true })
      await tabs.hover()
      await page.mouse.wheel(0, -2000)
      await expect.poll(() => inView('artifacts'), { message: 'the wheel reaches the first tab' }).toBe(true)
      await page.getByTestId('side-panel-tab-artifacts').click()
      await expect(rows(page).first()).toBeVisible()
      await page.context().close()
    })
  }

  test(`Artifacts panel ${scheme}: header actions on one line beside a 560px panel`, async () => {
    const page = await open(scheme, 1440, 900, 560)
    await openList(page)
    expect((await page.getByTestId('side-panel').boundingBox())!.width).toBe(560)
    for (const level of ['summary', 'brief', 'standard', 'detail', 'raw']) {
      await page.getByTestId('chat-detail-menu').click()
      await page.getByTestId(`chat-detail-${level}`).click()
      const m = await page.getByTestId('epic-detail-actions').evaluate((el) => {
        const mid = (e: Element) => { const r = e.getBoundingClientRect(); return (r.top + r.bottom) / 2 }
        const mids = Array.from(el.children).map(mid)
        return { count: mids.length, spread: Math.max(...mids) - Math.min(...mids) }
      })
      expect(m.count, 'Activity, Chat|Terminal, Run preview, Mark completed, Update agent, Detail').toBe(6)
      expect(m.spread, `${level}: one line`).toBeLessThanOrEqual(2)
    }
    await settle(page, 'header-560', scheme)
    await page.context().close()
  })

  test(`Artifacts panel ${scheme}: a video out of sight pauses and keeps its place`, async () => {
    const page = await open(scheme)
    await openList(page)
    await FILES.video(page)
    const video = page.locator('[data-testid=side-panel] video:visible')
    const state = () => video.evaluate((el: HTMLVideoElement) => ({ paused: el.paused, at: el.currentTime }))
    const play = () => video.evaluate(async (el: HTMLVideoElement) => {
      el.muted = true
      el.playbackRate = 0.1
      await el.play()
      const from = el.currentTime
      while (el.currentTime <= from) await new Promise((r) => setTimeout(r, 20))
    })
    /** Leaves, comes back: paused, and no further back or forward than where it was left. */
    const leaveAndReturn = async (label: string, leave: () => Promise<void>, back: () => Promise<void>) => {
      await play()
      const from = (await state()).at
      await leave()
      await page.waitForTimeout(400)
      await back()
      await expect.poll(async () => (await state()).at, { message: `${label}: position` }).toBeGreaterThanOrEqual(from)
      const now = await state()
      expect(now.paused, `${label}: paused`).toBe(true)
      expect(now.at, `${label}: did not play on`).toBeLessThan(from + 0.1)
      await page.waitForTimeout(200)
      expect(await state(), `${label}: stays paused`).toEqual(now)
    }
    const tab = (id: string) => () => page.getByTestId(`side-panel-tab-${id}`).click()
    await leaveAndReturn('artifact, tab', tab('activity'), tab('artifacts'))
    await leaveAndReturn('artifact, close', () => page.getByTestId('side-panel-close').click(), () => page.getByTestId('artifact-strip').click())

    const file = () => page.evaluate(() => (window as any).openFileTab('clip.webm', 'video'))
    await file()
    await leaveAndReturn('file tab, tab', tab('activity'), tab('clip.webm'))
    await leaveAndReturn('file tab, close', () => page.getByTestId('side-panel-close').click(), file)
    await page.context().close()
  })

  test(`Artifacts panel ${scheme}: expanded, then narrow, then a picked session`, async () => {
    const page = await open(scheme)
    await openList(page)
    await FILES.markdown(page)
    // The click hid the row; the arrow keys still belong to the panel.
    await page.waitForTimeout(100)
    const other = page.locator('[data-testid=epic-queue-row][data-epic-id=ep-01]')
    const title = page.getByTestId('epic-detail').locator('h1')
    const before = await title.textContent()
    for (const key of ['ArrowDown', 'j', 'ArrowUp', 'k']) await page.keyboard.press(key)
    expect(await title.textContent()).toBe(before)
    await page.getByTestId('side-panel-expand').click()
    const list = page.getByTestId('artifact-explorer-list')
    await expect(list).toBeVisible()
    await page.setViewportSize({ width: 1000, height: 800 })
    await expect(list).toBeHidden()
    await expect(page.getByTestId('artifact-explorer-detail')).toBeVisible()
    await settle(page, 'file-expanded-then-1000', scheme)
    await page.setViewportSize({ width: 1440, height: 900 })
    await expect(list).toBeVisible()

    await other.click()
    await expect(page.getByTestId('epic-detail')).toBeVisible()
    await expect(title).toHaveText(/Session 1 with/)
    await expect(page.getByTestId('side-panel-expand')).toHaveAttribute('aria-label', 'Expand panel')
    await page.setViewportSize({ width: 1000, height: 800 })
    await expect(page.getByTestId('epic-detail')).toBeHidden()
    await other.click() // already selected
    await expect(page.getByTestId('side-panel')).toHaveCount(0)
    await expect(page.getByTestId('epic-detail')).toBeVisible()
    await page.context().close()
  })
}
