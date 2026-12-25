import { test, expect, chromium, type Browser, type Page } from '@playwright/test'
import { build } from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureWebCss } from './webCss.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// Real Chromium (never Electron). Mounts the real AlmanacSidebar on the project face with 68 sessions
// and 6 hot keys (sessions-rail-entry.tsx) at the narrowest, default and widest sidebar, light and
// dark, and proves by layout measurement that nothing overflows sideways, rows stay slim, titles keep
// room, hot key chips fit, and the list stays usable on a short window.
// Output goes to test-results/sessions-rail/ (gitignored) — never a tracked path.
const root = path.resolve(__dirname, '../..')
const OUT = path.join(root, 'test-results/sessions-rail')
const WIDTHS = [180, 252, 480] as const
const SCHEMES = ['light', 'dark'] as const
type Scheme = (typeof SCHEMES)[number]
const TOTAL_ROWS = 68
const MIN_TITLE: Record<number, number> = { 180: 60, 252: 96, 480: 96 }

let css = ''
let bundle = ''
let browser: Browser
let pageErrors: string[] = []

test.beforeAll(async () => {
  css = ensureWebCss(root)
  bundle = (await build({
    entryPoints: [path.join(__dirname, 'sessions-rail-entry.tsx')],
    bundle: true, write: false, format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' }, logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"', __APP_VERSION__: '"0.0.0"' },
  })).outputFiles[0].text
  fs.rmSync(OUT, { recursive: true, force: true }) // a stale PNG must not pass
  fs.mkdirSync(OUT, { recursive: true })
  browser = await chromium.launch() // never Electron
})
test.afterAll(async () => { await browser?.close() })
test.beforeEach(() => { pageErrors = [] })
test.afterEach(() => { expect(pageErrors).toEqual([]) })

async function open(width: number, scheme: Scheme, height = 1000): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width: 800, height }, colorScheme: scheme, timezoneId: 'America/Los_Angeles', locale: 'en-US' })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => pageErrors.push(`${width}/${scheme}: ${e.message}`))
  await page.route('http://fx.test/**', (r) =>
    r.fulfill({ contentType: 'text/html', body: `<!doctype html><html><head><style>${css}</style></head><body class="bg-bg"><div id="root"></div></body></html>` }),
  )
  await page.goto(`http://fx.test/#${width}`)
  await page.addScriptTag({ content: bundle })
  await expect(page.getByTestId('hotkey-macro')).toHaveCount(6)
  await expect(page.locator('[data-testid=epic-queue-row][data-epic-id=ep-both]')).toBeAttached()
  // The app ships one light palette: dark = colour-scheme emulation plus an inverted render.
  if (scheme === 'dark') await page.addStyleTag({ content: 'html{filter:invert(1) hue-rotate(180deg)}' })
  await page.waitForTimeout(300) // fonts and the width transition settle
  expect((await page.getByTestId('tour-leftnav').boundingBox())!.width).toBe(width)
  return page
}

async function shot(page: Page, name: string) {
  const file = path.join(OUT, `${name}.png`)
  const box = (await page.getByTestId('tour-leftnav').boundingBox())!
  await page.screenshot({ path: file, clip: { ...box, width: box.width + 8 } })
  expect(fs.statSync(file).size, `${name}.png is trivial`).toBeGreaterThan(2_000)
}

/** Nothing in the sidebar scrolls sideways, and every row and control ends inside it. */
async function assertNoOverflow(page: Page, label: string) {
  const bad = await page.getByTestId('tour-leftnav').evaluate((nav) => {
    const out: string[] = []
    const right = nav.getBoundingClientRect().right
    const wide = (el: Element, name: string) => {
      if (el.scrollWidth > el.clientWidth) out.push(`${name} scrollWidth ${el.scrollWidth} > ${el.clientWidth}`)
    }
    const all = (sel: string) => Array.from(nav.querySelectorAll(sel))
    for (const id of ['sidebar-body', 'sidebar-menu', 'sidebar-sessions', 'session-actions-bar', 'epic-queue-widget', 'epic-queue-filters', 'epic-queue-scroller', 'epic-queue-row']) {
      const els = all(`[data-testid=${id}]`)
      if (els.length === 0) out.push(`${id} is missing`)
      els.forEach((el, i) => wide(el, `${id}[${i}]`))
    }
    for (const el of all('button, select, input, label')) {
      const r = el.getBoundingClientRect()
      if (r.right > right + 0.5) out.push(`${el.getAttribute('data-testid') ?? el.textContent} ends ${r.right - right}px outside`)
    }
    return out
  })
  expect(bad, `${label}: sideways overflow`).toEqual([])
}

async function heights(page: Page, selector: string) {
  return page.$$eval(selector, (els) => els.map((e) => e.getBoundingClientRect().height))
}

async function assertRows(page: Page, width: number, label: string) {
  // Reveal every paged row so all 68 are measured.
  const more = page.getByTestId('epic-queue-show-more')
  while (await more.count()) await more.first().click()
  const rows = await heights(page, '[data-testid=epic-queue-row]')
  expect(rows, `${label}: rows`).toHaveLength(TOTAL_ROWS)
  expect(Math.max(...rows), `${label}: tallest session row`).toBeLessThanOrEqual(28)
  const menu = await heights(page, '[data-testid=sidebar-menu] button')
  expect(menu.length, `${label}: menu rows`).toBeGreaterThanOrEqual(3)
  expect(Math.max(...menu), `${label}: tallest menu row`).toBeLessThanOrEqual(32)

  const titles = await page.$$eval('[data-testid=epic-queue-row]', (els) => els.map((row) => {
    const full = row.parentElement!.querySelector('[data-testid=epic-queue-row-menu-trigger]')!.getAttribute('aria-label')!.replace(/^Actions for /, '')
    const el = Array.from(row.querySelectorAll('span.truncate')).find((s) => s.textContent === full)
    return { id: row.getAttribute('data-epic-id'), w: el ? el.getBoundingClientRect().width : -1 }
  }))
  for (const { id, w } of titles) expect(w, `${label}: title of ${id}`).toBeGreaterThanOrEqual(MIN_TITLE[width])
}

async function assertTags(page: Page, label: string) {
  const both = page.locator('[data-testid=epic-queue-row][data-epic-id=ep-both]')
  await expect(both.getByTestId('epic-inbound-tag'), `${label}: inbound tone`).toHaveCSS('color', 'rgb(123, 86, 14)')
  await expect(both.getByTestId('epic-started-by'), `${label}: started-by tone`).toHaveCSS('color', 'rgb(3, 105, 161)')
  const bad = await page.$$eval('[data-testid=epic-queue-row]', (rows) => {
    const out: string[] = []
    const inside = (a: DOMRect, b: DOMRect) => a.left >= b.left - 0.5 && a.right <= b.right + 0.5 && a.top >= b.top - 0.5 && a.bottom <= b.bottom + 0.5
    for (const row of rows) {
      for (const chip of Array.from(row.querySelectorAll('[data-testid=epic-inbound-tag],[data-testid=epic-started-by]'))) {
        const cb = chip.getBoundingClientRect()
        const name = `${row.getAttribute('data-epic-id')} ${chip.getAttribute('data-testid')}`
        if (!inside(cb, row.getBoundingClientRect())) out.push(`${name} outside row`)
        if (!inside(cb, chip.parentElement!.getBoundingClientRect())) out.push(`${name} outside parent`)
      }
    }
    return out
  })
  expect(bad, `${label}: clipped tags`).toEqual([])
}

/** Every row's context gauge is 3px wide and inside its row, with all three levels on the page. */
async function assertContextGauges(page: Page, label: string) {
  const gauges = await page.$$eval('[data-testid=epic-queue-row-context]', (els) => els.map((el) => {
    const g = el.getBoundingClientRect()
    const row = el.closest('[data-testid=epic-queue-row]')!
    const r = row.getBoundingClientRect()
    return {
      id: row.getAttribute('data-epic-id'), level: el.getAttribute('data-level'), w: g.width,
      inside: g.left >= r.left - 0.5 && g.right <= r.right + 0.5 && g.top >= r.top - 0.5 && g.bottom <= r.bottom + 0.5,
    }
  }))
  expect(gauges, `${label}: gauges`).toHaveLength(TOTAL_ROWS)
  for (const level of ['good', 'caution', 'high']) expect(gauges.some((g) => g.level === level), `${label}: a ${level} gauge`).toBe(true)
  for (const g of gauges) {
    expect(Math.abs(g.w - 3), `${label}: gauge width of ${g.id}`).toBeLessThanOrEqual(0.5)
    expect(g.inside, `${label}: gauge of ${g.id} inside its row`).toBe(true)
  }
}

async function assertHotkeys(page: Page, label: string) {
  const nav = (await page.getByTestId('tour-leftnav').boundingBox())!
  const chips = await page.getByTestId('hotkey-macro').all()
  expect(chips, `${label}: chips`).toHaveLength(6)
  for (const chip of chips) {
    const b = (await chip.boundingBox())!
    expect(b.height, `${label}: chip height`).toBeLessThanOrEqual(24)
    expect(b.x, `${label}: chip left`).toBeGreaterThanOrEqual(nav.x)
    expect(b.x + b.width, `${label}: chip right`).toBeLessThanOrEqual(nav.x + nav.width)
  }
  const tops = new Set(await Promise.all(chips.map(async (c) => Math.round((await c.boundingBox())!.y))))
  expect(tops.size, `${label}: chip rows`).toBeLessThanOrEqual(5)
  for (const chip of chips) expect(await chip.getAttribute('title'), `${label}: chip tooltip`).toContain((await chip.textContent())!)
}

async function assertManagePanel(page: Page, label: string) {
  const bad = await page.getByTestId('hotkey-manage-panel').evaluate((panel) => {
    const box = panel.getBoundingClientRect()
    const out: string[] = []
    if (panel.scrollWidth > panel.clientWidth) out.push(`panel ${panel.scrollWidth} > ${panel.clientWidth}`)
    panel.querySelectorAll('*').forEach((el) => {
      const r = el.getBoundingClientRect()
      // A truncated label's own box is what counts, so its hidden text never trips this.
      if (r.right > box.right + 0.5 || r.left < box.left - 0.5) out.push(`${el.tagName} "${el.textContent}" outside panel`)
    })
    return out
  })
  expect(bad, `${label}: manage panel overflow`).toEqual([])
  const split = await page.$$eval('[data-testid=hotkey-manage-row]', (rows) => rows.flatMap((row) => {
    const [edit, del] = ['hotkey-edit', 'hotkey-delete'].map((id) => row.querySelector(`[data-testid=${id}]`)?.getBoundingClientRect())
    return edit && del && Math.abs(edit.top - del.top) > 1 ? [row.getAttribute('data-macro-id')] : []
  }))
  expect(split, `${label}: Edit and Delete on different lines`).toEqual([])
}

/** One-line controls whose words are cut or wrapped. Session titles and hot key chips may truncate. */
async function assertLabelsWhole(page: Page, label: string) {
  const bad = await page.getByTestId('tour-leftnav').evaluate((nav) => {
    const out: string[] = []
    const els = nav.querySelectorAll('[data-testid=tour-new-session], [data-testid=epic-queue-new], [data-testid=hotkeys-toggle] span, [data-testid=epic-queue-heading], [data-testid=epic-queue-needs-count], [data-section-key] > button span.truncate')
    for (const el of Array.from(els)) {
      const range = document.createRange()
      range.selectNodeContents(el)
      const text = range.getBoundingClientRect()
      const cs = getComputedStyle(el)
      const inner = el.getBoundingClientRect().width - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)
      if (text.width > inner + 0.5) out.push(`"${el.textContent}" is cut: ${text.width} > ${inner}`)
      if (text.height > 21) out.push(`"${el.textContent}" wraps: ${text.height}px tall`)
    }
    return out
  })
  expect(bad, `${label}: cut or wrapped labels`).toEqual([])
}

/** The head bar's "N need you" count: whole, clear of its neighbours, and named in full. */
async function assertNeedsCount(page: Page, label: string) {
  const badge = page.getByTestId('epic-queue-needs-count')
  await expect(badge).toHaveText(/^3( need you)?$/, { useInnerText: true })
  await expect(badge).toHaveAttribute('title', '3 need you')
  await expect(badge).toHaveAccessibleName('3 need you')
  const m = await badge.evaluate((el) => {
    const r = el.getBoundingClientRect()
    return { sw: el.scrollWidth, cw: el.clientWidth, h: r.height, right: r.right, search: document.querySelector('[data-testid=epic-queue-search-toggle]')!.getBoundingClientRect().left }
  })
  expect(m.sw, `${label}: need-you count clipped`).toBeLessThanOrEqual(m.cw)
  expect(m.h, `${label}: need-you count wraps`).toBeLessThanOrEqual(20)
  expect(m.right, `${label}: need-you count under the search button`).toBeLessThanOrEqual(m.search)
}

/** Search placeholder and filter values fit their boxes; the selects fill the sidebar. */
async function assertFilters(page: Page, width: number, label: string) {
  const m = await page.getByTestId('epic-queue-filters').evaluate((bar) => {
    const ctx = document.createElement('canvas').getContext('2d')!
    const textWidth = (text: string, cs: CSSStyleDeclaration) => {
      ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`
      return ctx.measureText(text).width
    }
    const pad = (cs: CSSStyleDeclaration) => parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight)
    const input = bar.querySelector('input')!
    const ics = getComputedStyle(input)
    const bcs = getComputedStyle(bar)
    const b = bar.getBoundingClientRect()
    return {
      placeholder: { text: textWidth(input.placeholder, ics), room: input.clientWidth - pad(ics) },
      left: b.left + parseFloat(bcs.paddingLeft),
      right: b.right - parseFloat(bcs.paddingRight),
      selects: Array.from(bar.querySelectorAll('select')).map((s) => {
        const cs = getComputedStyle(s)
        const box = s.closest('label')!.getBoundingClientRect()
        return { value: s.selectedOptions[0].text, text: textWidth(s.selectedOptions[0].text, cs), room: s.clientWidth - pad(cs), top: box.top, left: box.left, right: box.right }
      }),
    }
  })
  expect(m.placeholder.text, `${label}: search placeholder is cut`).toBeLessThanOrEqual(m.placeholder.room)
  for (const s of m.selects) expect(s.text, `${label}: filter value "${s.value}" is cut`).toBeLessThanOrEqual(s.room)
  const rows = new Map<number, typeof m.selects>()
  for (const s of m.selects) rows.set(Math.round(s.top), [...(rows.get(Math.round(s.top)) ?? []), s])
  if (width >= 252) expect(rows.size, `${label}: filter rows`).toBeLessThanOrEqual(2)
  for (const row of rows.values()) {
    expect(Math.abs(Math.min(...row.map((s) => s.left)) - m.left), `${label}: filter row starts at the edge`).toBeLessThanOrEqual(1)
    expect(Math.abs(Math.max(...row.map((s) => s.right)) - m.right), `${label}: filter row fills the width`).toBeLessThanOrEqual(1)
  }
}

/** Where the selected row sits, and how far everything on the page has scrolled. */
async function selection(page: Page) {
  return page.getByTestId('epic-queue-scroller').evaluate((scroller) => {
    const row = scroller.querySelector('[data-testid=epic-queue-row].border-l-accent')
    if (!row) return null
    const r = row.getBoundingClientRect()
    const box = scroller.getBoundingClientRect()
    const body = document.querySelector('[data-testid=sidebar-body]')!.getBoundingClientRect()
    // Three points down the row: a sticky header over any of them would be hit instead.
    const covered = [r.top + 1, (r.top + r.bottom) / 2, r.bottom - 1].some((y) => !row.contains(document.elementFromPoint(r.left + 20, y)))
    const others = [document.scrollingElement!, ...Array.from(document.querySelectorAll('*'))].filter((e) => e !== scroller && (e.scrollTop !== 0 || e.scrollLeft !== 0))
    return {
      id: row.getAttribute('data-epic-id'),
      inside: r.top >= Math.max(box.top, body.top) - 0.5 && r.bottom <= Math.min(box.bottom, body.bottom, window.innerHeight) + 0.5,
      covered,
      listTop: scroller.scrollTop,
      othersScrolled: others.map((e) => e.getAttribute('data-testid') ?? e.tagName),
    }
  })
}

async function pressAndCheck(page: Page, key: string, times: number, label: string, onlyList: boolean) {
  for (let i = 1; i <= times; i++) {
    await page.keyboard.press(key)
    const s = await selection(page)
    const at = `${label}: ${key} press ${i} (${s?.id})`
    expect(s, `${at}: a row is selected`).not.toBeNull()
    expect(s!.inside, `${at}: row fully on screen`).toBe(true)
    expect(s!.covered, `${at}: row covered`).toBe(false)
    if (onlyList) expect(s!.othersScrolled, `${at}: something else scrolled`).toEqual([])
  }
  return (await selection(page))!
}

/** Session rows wholly inside the list's own viewport and the window. */
async function visibleRows(page: Page) {
  return page.getByTestId('epic-queue-scroller').evaluate((scroller) => {
    const box = scroller.getBoundingClientRect()
    return Array.from(scroller.querySelectorAll('[data-testid=epic-queue-row]')).filter((row) => {
      const r = row.getBoundingClientRect()
      return r.top >= box.top && r.bottom <= Math.min(box.bottom, window.innerHeight)
    }).length
  })
}

for (const width of WIDTHS) {
  for (const scheme of SCHEMES) {
    test(`Project sidebar ${width}px ${scheme}: rows, titles, filters, hot keys`, async () => {
      const label = `${width}/${scheme}`
      const page = await open(width, scheme)
      await assertNoOverflow(page, label)
      await assertHotkeys(page, label)
      await assertLabelsWhole(page, label)
      await assertNeedsCount(page, label)
      // The PNG shows the selected row, highlighted.
      await page.keyboard.press('j')
      const picked = (await selection(page))!
      expect(picked.inside && !picked.covered, `${label}: selected row in the PNG`).toBe(true)
      await shot(page, `sidebar-${width}-${scheme}`)

      // Hot keys folded: more of the list on screen.
      await page.getByTestId('hotkeys-toggle').click()
      await expect(page.getByTestId('hotkey-macro')).toHaveCount(0)
      await assertNoOverflow(page, `${label}+folded`)
      if (width === 252) expect(await visibleRows(page), `${label}: rows visible without scrolling`).toBeGreaterThanOrEqual(15)
      await shot(page, `folded-${width}-${scheme}`)

      // Filter bar and search field open.
      await page.getByTestId('epic-queue-filter-toggle').click()
      await page.getByTestId('epic-queue-search-toggle').click()
      await expect(page.getByRole('combobox')).toHaveCount(3)
      await expect(page.getByRole('textbox', { name: 'Search sessions' })).toBeVisible()
      await assertNoOverflow(page, `${label}+filters`)
      await assertFilters(page, width, label)
      await shot(page, `filters-${width}-${scheme}`)
      await page.getByTestId('epic-queue-search-toggle').click()
      await page.getByTestId('epic-queue-filter-toggle').click()

      // Manage panel, then both delete confirms (this project / every project).
      await page.getByTestId('hotkeys-toggle').click()
      await page.getByTestId('hotkey-manage').click()
      await assertManagePanel(page, `${label}+manage`)
      for (const id of ['m-all', 'm-long']) {
        await page.locator(`[data-testid=hotkey-manage-row][data-macro-id=${id}]`).getByTestId('hotkey-delete').click()
        await expect(page.getByTestId('hotkey-delete-yes')).toHaveCount(1)
        await assertManagePanel(page, `${label}+confirm ${id}`)
        await assertNoOverflow(page, `${label}+confirm ${id}`)
      }
      await shot(page, `manage-${width}-${scheme}`)
      await page.getByTestId('hotkey-manage').click()

      await assertRows(page, width, label)
      await assertTags(page, label)
      await assertContextGauges(page, label)
      await assertNoOverflow(page, `${label}+all rows`)
      await page.context().close()
    })
  }
}

test('j and k keep the selected row on screen; a click never scrolls the list', async () => {
  for (const width of [180, 252]) {
    const page = await open(width, 'light')
    const scroller = page.getByTestId('epic-queue-scroller')
    const rows = page.getByTestId('epic-queue-row')
    await rows.first().click()
    expect((await selection(page))!.listTop, 'a click scrolled the list').toBe(0)
    const start = (await selection(page))!.id
    const down = await pressAndCheck(page, 'j', 30, `${width}`, true)
    expect(down.listTop, 'the list scrolled down').toBeGreaterThan(0)
    // A click on a row already in view leaves the list where it is.
    const other = await scroller.evaluate((el) => {
      const box = el.getBoundingClientRect()
      return Array.from(el.querySelectorAll('[data-testid=epic-queue-row]')).filter((r) => r.getBoundingClientRect().top > box.top + 60)[0].getAttribute('data-epic-id')
    })
    await page.locator(`[data-testid=epic-queue-row][data-epic-id="${other}"]`).click()
    expect(await selection(page)).toMatchObject({ id: other, listTop: down.listTop })
    await page.locator(`[data-testid=epic-queue-row][data-epic-id="${down.id}"]`).click()
    const up = await pressAndCheck(page, 'k', 30, `${width}`, true)
    expect(up.id).toBe(start)
    // At the end of the list the selection cannot move, but it still comes back into view.
    await scroller.evaluate((el) => { el.scrollTop = el.scrollHeight })
    await pressAndCheck(page, 'k', 1, `${width} at the top`, true)
    await page.context().close()
  }

  // Short window: the sidebar body scrolls too when the list itself is off screen.
  const short = await open(252, 'light', 500)
  await pressAndCheck(short, 'j', 12, 'short', false)
  await pressAndCheck(short, 'k', 30, 'short', false)
  await short.context().close()
})

test('"Open / Start Project" is one whole line on the narrowest sidebar', async () => {
  const page = await open(180, 'light')
  await expect(page.getByTestId('tour-new-session')).toHaveText('Open / Start Project')
  expect((await page.getByTestId('tour-new-session').boundingBox())!.height).toBeLessThanOrEqual(34)
  await page.context().close()
})

for (const scheme of SCHEMES) {
  test(`Project sidebar rail mode ${scheme}: icons only, Sessions icon brings the list back`, async () => {
    const page = await open(252, scheme)
    await page.getByTestId('sidebar-rail-toggle').click()
    await expect.poll(async () => (await page.getByTestId('tour-leftnav').boundingBox())!.width).toBe(52)
    await expect(page.getByTestId('sidebar-sessions')).toHaveCount(0)
    const body = await page.getByTestId('sidebar-body').evaluate((e) => [e.scrollWidth, e.clientWidth])
    expect(body[0]).toBeLessThanOrEqual(body[1])
    await shot(page, `rail-${scheme}`)
    await page.getByTestId('tour-sessions').click()
    await expect.poll(async () => (await page.getByTestId('tour-leftnav').boundingBox())!.width).toBe(252)
    await expect(page.getByTestId('sidebar-sessions')).toBeVisible()
    await page.context().close()
  })

  test(`Project sidebar scrolling ${scheme}: tall window scrolls the list, short window scrolls the body`, async () => {
    const tall = await open(252, scheme)
    const menuTops = () => tall.$$eval('[data-testid=sidebar-menu] button', (els) => els.map((e) => e.getBoundingClientRect().top))
    const before = await menuTops()
    await tall.getByTestId('epic-queue-scroller').hover()
    await tall.mouse.wheel(0, 600)
    await expect.poll(() => tall.getByTestId('epic-queue-scroller').evaluate((e) => e.scrollTop)).toBeGreaterThan(300)
    expect(await menuTops(), 'menu rows moved with the list').toEqual(before)
    await tall.context().close()

    const short = await open(252, scheme, 500)
    const list = short.getByTestId('epic-queue-scroller')
    for (const state of ['closed', 'filters open']) {
      if (state !== 'closed') await short.getByTestId('epic-queue-filter-toggle').click()
      expect((await list.boundingBox())!.height, `short window, ${state}: list height`).toBeGreaterThanOrEqual(160)
    }
    await assertNoOverflow(short, `short/${scheme}`)
    const body = short.getByTestId('sidebar-body')
    await body.evaluate((e) => { e.scrollTop = e.scrollHeight })
    expect(await body.evaluate((e) => e.scrollTop), 'sidebar body scrolls').toBeGreaterThan(0)
    const [listBottom, bodyBottom] = [await list.boundingBox(), await body.boundingBox()].map((b) => b!.y + b!.height)
    expect(listBottom, 'the end of the list is reachable').toBeLessThanOrEqual(bodyBottom + 0.5)
    await shot(short, `short-${scheme}`)
    await short.context().close()
  })
}
