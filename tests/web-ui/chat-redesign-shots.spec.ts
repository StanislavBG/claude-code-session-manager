import { test, expect, chromium, type Browser, type Page } from '@playwright/test'
import { build } from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureWebCss } from './webCss.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// Real Chromium (never Electron). Mounts the real EpicDetail + EpicComposer with sample data shaped like
// design-mocks/chat-redesign/renders (02–10) so validators compare these PNGs to the design renders.
// PNGs go to test-results/chat-redesign/. Optional scenes skip (with a logged note) until their testid lands.
const root = path.resolve(__dirname, '../..')
const OUT = path.join(root, 'test-results/chat-redesign')
const LEVELS = ['summary', 'brief', 'standard', 'detail', 'raw'] as const
const VIEWPORTS = [{ width: 880, height: 900 }, { width: 1440, height: 1000 }]
const SCHEMES = ['light', 'dark'] as const
const WIDE = { width: 1440, height: 1000 }

let bundle = ''
let css = ''
let browser: Browser

test.beforeAll(async () => {
  css = ensureWebCss(root)
  bundle = (await build({
    entryPoints: [path.join(__dirname, 'chat-redesign-entry.tsx')],
    bundle: true, write: false, format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' }, logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"', __APP_VERSION__: '"0.0.0"' },
  })).outputFiles[0].text
  fs.rmSync(OUT, { recursive: true, force: true })
  fs.mkdirSync(OUT, { recursive: true })
  browser = await chromium.launch()
})

test.afterAll(async () => {
  await browser?.close()
})

async function open(vp: { width: number; height: number }, scheme: 'light' | 'dark', errors: string[], hash = '') {
  const ctx = await browser.newContext({ viewport: vp, colorScheme: scheme, timezoneId: 'America/Los_Angeles', locale: 'en-US' })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`${vp.width}x${vp.height}/${scheme}: ${e.message}`))
  await page.route('http://fx.test/**', (r) =>
    r.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html><html class="${scheme}"><head><meta charset="utf-8"><style>${css}</style></head><body class="bg-bg"><div id="root"></div></body></html>` }),
  )
  await page.goto(`http://fx.test/${hash}`)
  await page.addScriptTag({ content: bundle })
  await expect(page.getByTestId('epic-detail-body')).toBeVisible()
  return { ctx, page }
}

async function selectLevel(page: Page, level: string) {
  const menu = page.getByTestId('chat-detail-menu')
  if (await menu.count()) {
    await menu.first().click()
    await page.getByTestId(`chat-detail-${level}`).click()
    await menu.first().click()
    await expect(page.getByTestId(`chat-detail-${level}`)).toHaveAttribute('aria-checked', 'true')
    await menu.first().click() // close again before the shot
  } else {
    await page.getByTestId(`epic-verbosity-${level}`).click()
    await expect(page.getByTestId(`epic-verbosity-${level}`)).toHaveAttribute('aria-pressed', 'true')
  }
}

async function shoot(page: Page, scheme: string, name: string) {
  await page.waitForTimeout(250)
  const res = await page.getByTestId('epic-detail-body').evaluate((sc) => {
    const cs = getComputedStyle(sc)
    const r = sc.getBoundingClientRect()
    const contentRight = r.left + sc.clientLeft + sc.clientWidth - parseFloat(cs.paddingRight)
    const bad: string[] = []
    for (const el of Array.from(sc.querySelectorAll('[data-testid]'))) {
      const right = el.getBoundingClientRect().right
      if (right > contentRight + 0.5) bad.push(`${el.getAttribute('data-testid')} right=${right.toFixed(1)} > ${contentRight.toFixed(1)}`)
    }
    return { sw: sc.scrollWidth, cw: sc.clientWidth, bad }
  })
  expect(res.bad, `${name}: elements past the feed column`).toEqual([])
  expect(res.sw, `${name}: scrollWidth ${res.sw} > clientWidth ${res.cw}`).toBeLessThanOrEqual(res.cw)
  if (scheme === 'dark') await page.addStyleTag({ content: 'html{filter:invert(1) hue-rotate(180deg)}' })
  const file = path.join(OUT, `${name}.png`)
  await page.screenshot({ path: file })
  expect(fs.statSync(file).size, `${name}.png non-empty`).toBeGreaterThan(5_000)
}

for (const level of LEVELS) {
  test(`level ${level}: two viewports, light + dark`, async () => {
    const errors: string[] = []
    for (const vp of VIEWPORTS) {
      for (const scheme of SCHEMES) {
        const { ctx, page } = await open(vp, scheme, errors)
        await selectLevel(page, level)
        await shoot(page, scheme, `level-${level}-${vp.width}-${scheme}`)
        await ctx.close()
      }
    }
    expect(errors).toEqual([])
  })
}

test('header at 880x900: title keeps the row, actions wrap under it', async () => {
  const errors: string[] = []
  const { ctx, page } = await open({ width: 880, height: 900 }, 'light', errors)
  const m = await page.locator('[data-testid="epic-detail"] > header').first().evaluate((hd) => {
    const h1 = hd.querySelector('h1') as HTMLElement
    return {
      header: hd.getBoundingClientRect().width,
      h1: h1.getBoundingClientRect().width,
      wordBreak: getComputedStyle(h1).wordBreak,
      sw: h1.scrollWidth,
      cw: h1.clientWidth,
    }
  })
  expect(m.h1, `h1 ${m.h1} vs header ${m.header}`).toBeGreaterThanOrEqual(0.6 * m.header)
  expect(m.wordBreak).not.toBe('break-all')
  expect(m.sw).toBeLessThanOrEqual(m.cw)
  await ctx.close()
  expect(errors).toEqual([])
})

const MANDATORY: { name: string; hash: string; testid: string; act?: (p: Page) => Promise<void> }[] = [
  { name: 'open-question', hash: '#open-question', testid: 'chat-needs-you-card' },
  { name: 'streaming-turn', hash: '#streaming', testid: 'chat-live-step' },
  { name: 'side-panel-activity', hash: '', testid: 'epic-activity-open', act: async (p) => {
    await p.getByTestId('epic-activity-open').click()
    await expect(p.getByTestId('side-panel')).toBeVisible()
    await expect(p.getByTestId('chat-activity-about')).toBeVisible()
  } },
]

for (const scene of MANDATORY) {
  test(`scene ${scene.name}: 1440x1000 light + dark`, async () => {
    const errors: string[] = []
    for (const scheme of SCHEMES) {
      const { ctx, page } = await open(WIDE, scheme, errors, scene.hash)
      expect(await page.getByTestId(scene.testid).count(), `${scene.name}: ${scene.testid} present`).toBeGreaterThan(0)
      if (scene.act) await scene.act(page)
      else await page.getByTestId(scene.testid).first().scrollIntoViewIfNeeded()
      await shoot(page, scheme, `scene-${scene.name}-${WIDE.width}-${scheme}`)
      await ctx.close()
    }
    expect(errors).toEqual([])
  })
}

const SCENES: { name: string; testid: string }[] = [
  { name: 'queued-ticket', testid: 'epic-queue-panel-item' },
]

test('optional scenes: 1440x1000 light + dark (skip with a note when absent)', async () => {
  const errors: string[] = []
  for (const scene of SCENES) {
    for (const scheme of SCHEMES) {
      const { ctx, page } = await open(WIDE, scheme, errors)
      if ((await page.getByTestId(scene.testid).count()) === 0) {
        console.log(`[chat-redesign] skip scene ${scene.name}: testid ${scene.testid} not present yet`)
        await ctx.close()
        break
      }
      await page.getByTestId(scene.testid).first().scrollIntoViewIfNeeded()
      await shoot(page, scheme, `scene-${scene.name}-${WIDE.width}-${scheme}`)
      await ctx.close()
    }
  }
  expect(errors).toEqual([])
})

test('panel frame: 28px strip, full height beside the session, expanded and narrow cover it, draft kept', async () => {
  const errors: string[] = []
  const { ctx, page } = await open(WIDE, 'light', errors)
  const box = async (id: string) => (await page.getByTestId(id).boundingBox())!
  const draft = page.getByTestId('epic-composer-textarea')
  await draft.fill('half a thought')
  await expect(page.getByTestId('artifact-strip-count')).toHaveText('2')
  expect(await box('artifact-strip')).toEqual({ x: WIDE.width - 28, y: 0, width: 28, height: WIDE.height })
  await page.screenshot({ path: path.join(OUT, 'scene-panel-strip-1440-light.png') })

  await page.getByTestId('artifact-strip').click()
  await expect(page.getByTestId('artifact-explorer')).toBeVisible()
  const beside = await box('side-panel')
  expect(beside.height).toBe(WIDE.height)
  expect(beside.x + beside.width).toBe(WIDE.width)
  expect((await box('epic-detail')).width).toBe(beside.x)
  await page.screenshot({ path: path.join(OUT, 'scene-panel-artifacts-1440-light.png') })

  await page.getByTestId('side-panel-expand').click()
  await expect(draft).toBeHidden()
  expect((await box('side-panel')).width).toBe(WIDE.width)
  await page.getByTestId('side-panel-expand').click()
  await expect(draft).toHaveValue('half a thought')
  expect(await box('side-panel')).toEqual(beside)

  await page.setViewportSize({ width: 880, height: 900 })
  await expect(page.getByTestId('epic-detail')).toBeHidden()
  expect((await box('side-panel')).width).toBe(880)
  await page.screenshot({ path: path.join(OUT, 'scene-panel-narrow-880-light.png') })
  await page.getByTestId('chat-panel-back').click()
  await expect(page.getByTestId('side-panel')).toHaveCount(0)
  await expect(draft).toBeVisible()
  await expect(draft).toHaveValue('half a thought')
  await ctx.close()
  expect(errors).toEqual([])
})

test('LONG_REPLY at standard: heading + list styles, menu hugs the tools fold', async () => {
  const errors: string[] = []
  const { ctx, page } = await open(WIDE, 'light', errors)
  await selectLevel(page, 'standard')
  const turn = page.getByTestId('chat-turn-assistant').filter({ hasText: 'Root cause' }).last()
  const m = await turn.evaluate((t) => {
    const body = t.querySelector('.prose-chat') as HTMLElement
    const h2 = body.querySelector('h2') as HTMLElement
    const ol = body.querySelector('ol') as HTMLElement
    const p = body.querySelector('p') as HTMLElement
    const menu = t.querySelector('[data-testid="chat-message-menu"]') as HTMLElement | null
    const fold = t.querySelector('[data-testid="chat-fold-tools"]') as HTMLElement | null
    return {
      h2Size: parseFloat(getComputedStyle(h2).fontSize), bodySize: parseFloat(getComputedStyle(p ?? body).fontSize),
      h2Weight: parseInt(getComputedStyle(h2).fontWeight, 10), olType: getComputedStyle(ol).listStyleType,
      plan: body.classList.contains('prose-chat--plan'),
      menuLeft: menu?.getBoundingClientRect().left ?? null, foldRight: fold?.getBoundingClientRect().right ?? null,
    }
  })
  expect(m.h2Size).toBeGreaterThan(m.bodySize)
  expect(m.h2Weight).toBeGreaterThanOrEqual(600)
  expect(m.olType).toBe('decimal')
  expect(m.plan).toBe(false)
  expect(m.menuLeft, 'chat-message-menu on the LONG_REPLY turn').not.toBeNull()
  expect(m.foldRight, 'chat-fold-tools on the LONG_REPLY turn').not.toBeNull()
  expect(m.menuLeft!).toBeLessThanOrEqual(m.foldRight! + 16)
  await ctx.close()
  expect(errors).toEqual([])
})

test('streaming LiveStep: elapsed reads 3:xx, one line, command truncates', async () => {
  const errors: string[] = []
  for (const vp of VIEWPORTS) {
    const { ctx, page } = await open(vp, 'light', errors, '#streaming')
    const step = page.getByTestId('chat-live-step').first()
    await step.scrollIntoViewIfNeeded()
    await expect(page.getByTestId('chat-live-step-elapsed').first()).toHaveText(/^3:\d\d$/)
    const m = await step.evaluate((el) => {
      const cmd = el.querySelector('[data-testid="chat-live-step-command"]') as HTMLElement
      const label = el.querySelector('[data-testid="chat-live-step-label"]') as HTMLElement
      const lh = parseFloat(getComputedStyle(label).lineHeight) || parseFloat(getComputedStyle(label).fontSize) * 1.5
      return { h: el.getBoundingClientRect().height, sw: cmd.scrollWidth, cw: cmd.clientWidth, labelH: label.getBoundingClientRect().height, lh }
    })
    expect(m.h, `${vp.width}: live step height`).toBeLessThan(48)
    expect(m.sw, `${vp.width}: command truncates`).toBeGreaterThan(m.cw)
    expect(m.labelH, `${vp.width}: label single line`).toBeLessThan(m.lh * 1.5)
    await ctx.close()
  }
  expect(errors).toEqual([])
})

test('spacing + alignment: user card gap, open question indent, menu under open table', async () => {
  const errors: string[] = []
  const { ctx, page } = await open(WIDE, 'light', errors)
  await selectLevel(page, 'standard')
  const gap = await page.locator('[data-testid="chat-turn-user-card"]').filter({ hasText: 'Resolve its own from its persona.' }).first().evaluate((card) => {
    let row: Element | null = card
    while (row && !(row.nextElementSibling && row.nextElementSibling.matches('[data-testid^=chat-turn-]'))) {
      if (row.parentElement && Array.from(row.parentElement.children).some((c) => c !== row && c.querySelector?.('[data-testid^=chat-turn-assistant]'))) break
      row = row.parentElement
    }
    const next = row?.nextElementSibling?.matches('[data-testid^=chat-turn-]')
      ? row.nextElementSibling
      : row?.nextElementSibling?.querySelector('[data-testid^=chat-turn-]') ?? null
    return next ? next.getBoundingClientRect().top - card.getBoundingClientRect().bottom : null
  })
  expect(gap, 'u2 card -> a2 turn gap').not.toBeNull()
  expect(gap!).toBeLessThanOrEqual(36)

  await selectLevel(page, 'detail')
  const a2 = page.getByTestId('chat-turn-assistant').filter({ hasText: 'Root cause' }).last()
  const m = await a2.evaluate((t) => {
    const menu = t.querySelector('[data-testid="chat-message-menu"]')!.getBoundingClientRect()
    const table = t.querySelector('[data-testid="chat-tool-table"]')!.getBoundingClientRect()
    return { menuLeft: menu.left, menuTop: menu.top, tableLeft: table.left, tableBottom: table.bottom }
  })
  expect(Math.abs(m.menuLeft - m.tableLeft)).toBeLessThanOrEqual(16)
  expect(m.menuTop).toBeGreaterThanOrEqual(m.tableBottom)
  await ctx.close()

  const q = await open(WIDE, 'light', errors, '#open-question')
  // Open question: standalone NeedsYouCard (render 03), no Claude header above it.
  const qm = await q.page.getByTestId('chat-turn-question').last().evaluate((t) => ({
    hasHeader: !!t.querySelector('[data-testid="chat-turn-header"]'),
    turn: t.getBoundingClientRect().left,
    card: t.querySelector('[data-testid="chat-needs-you-card"]')!.getBoundingClientRect().left,
  }))
  expect(qm.hasHeader).toBe(false)
  const order = await q.page.evaluate(() => ({
    updates: document.querySelector('[data-testid="epic-updates-group"]')?.getBoundingClientRect().top ?? null,
    reply: document.querySelector('[data-testid="chat-turn-assistant"]')?.getBoundingClientRect().top ?? null,
  }))
  expect(order.updates, 'updates row present').not.toBeNull()
  expect(order.reply, 'first assistant turn present').not.toBeNull()
  expect(order.updates!, 'updates row above Claude reply').toBeLessThan(order.reply!)
  expect(Math.abs(qm.card - qm.turn)).toBeLessThanOrEqual(2)
  await q.ctx.close()
  expect(errors).toEqual([])
})

test('header at 1440x1000: same row + h1 geometry at every level', async () => {
  const errors: string[] = []
  const { ctx, page } = await open(WIDE, 'light', errors)
  const seen: { h1Top: number; h1H: number; actTop: number }[] = []
  for (const level of LEVELS) {
    await selectLevel(page, level)
    seen.push(await page.locator('[data-testid="epic-detail"] > header').first().evaluate((hd) => {
      const h1 = (hd.querySelector('h1') as HTMLElement).getBoundingClientRect()
      const act = (hd.querySelector('[data-testid="epic-detail-actions"]') as HTMLElement).getBoundingClientRect()
      return { h1Top: h1.top, h1H: h1.height, actTop: act.top }
    }))
  }
  for (const [i, s] of seen.entries()) {
    expect(Math.abs(s.actTop - s.h1Top), `${LEVELS[i]}: actions share the h1 row`).toBeLessThanOrEqual(1)
    expect(s.h1Top, `${LEVELS[i]}: h1 top`).toBe(seen[0].h1Top)
    expect(s.h1H, `${LEVELS[i]}: h1 height`).toBe(seen[0].h1H)
  }
  await ctx.close()
  expect(errors).toEqual([])
})

test('streaming header reads working · 3m with a tools fold under the live step', async () => {
  const errors: string[] = []
  const { ctx, page } = await open(WIDE, 'light', errors, '#streaming')
  const live = page.getByTestId('epic-live-turn')
  await expect(live.getByTestId('chat-turn-header')).toContainText('working · 3m')
  await expect(live.getByTestId('chat-live-step')).toBeVisible()
  await expect(live).toContainText('Running the toolRisk suites')
  const pos = await live.evaluate((el) => {
    const step = el.querySelector('[data-testid="chat-live-step"]') as HTMLElement
    const fold = el.querySelector('[data-testid="chat-fold-tools"]') as HTMLElement | null
    return { stepBottom: step.getBoundingClientRect().bottom, foldTop: fold ? fold.getBoundingClientRect().top : null }
  })
  expect(pos.foldTop, 'tools fold present').not.toBeNull()
  expect(pos.foldTop!).toBeGreaterThanOrEqual(pos.stepBottom)
  const edges = await page.evaluate(() => {
    const step = document.querySelector('[data-testid="epic-live-turn"] [data-testid="chat-live-step"]')!.getBoundingClientRect()
    const col = document.querySelector('[data-testid="epic-live-turn"]')!.parentElement!.getBoundingClientRect()
    return { step: step.right, col: col.right }
  })
  expect(Math.abs(edges.step - edges.col), 'live step spans the feed column').toBeLessThanOrEqual(4)
  await ctx.close()
  expect(errors).toEqual([])
})
