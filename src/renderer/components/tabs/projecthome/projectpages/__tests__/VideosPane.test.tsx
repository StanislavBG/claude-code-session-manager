// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { VideosPane, kindLabel, toolEntryBadge, type VideosPaneProps } from '../VideosPane'
import { EXTRA_INSTRUCTIONS_CAP } from '../PagesPane'
import { BUILDING_ROW_ID, type BuildLaunch } from '../BuildingPanel'
import { VIDEO_STYLES } from '../composerTemplates'
import { useToast } from '../../../../../state/toast'
import type { ProjectVideoEntry } from '../../../../../lib/projectPages/useProjectPagesOutput'
import type { Macro, MacroJobRun, MacroJobStatus, ProjectVideoMeta, VideoReview } from '../../../../../../preload/api'

const HOUR = 3_600_000
const DAY = 24 * HOUR

const rename = vi.fn()
const del = vi.fn()
const reviewList = vi.fn()
const reviewDecide = vi.fn()

beforeEach(() => {
  rename.mockReset().mockResolvedValue({ ok: true, title: 'x' })
  del.mockReset().mockResolvedValue({ ok: true })
  reviewList.mockReset().mockResolvedValue([])
  reviewDecide.mockReset().mockResolvedValue({ ok: true, slug: 's', stage: 'final', decision: {} })
  ;(window as unknown as { api: unknown }).api = { projectPages: { rename, delete: del, reviewList, reviewDecide } }
  useToast.setState({ toasts: [], history: [], unreadCount: 0 })
})

let container: HTMLDivElement | null = null
let root: Root | null = null

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  container = null
  root = null
})

const DEMO: Macro = {
  id: 'builtin-demo-video',
  label: 'Demo Video',
  agentName: 'demo-video-builder',
  tag: 'project-home-builder',
  prompt: 'Build it.',
  projects: ['*'],
  surface: 'project-home',
  createdAt: '',
  updatedAt: '',
}

type MetaOver = Partial<Omit<ProjectVideoMeta, 'report'>> & { report?: Partial<ProjectVideoMeta['report']> }

function video(id: string, title: string, agoMs: number, over: MetaOver = {}): ProjectVideoEntry {
  const t = Date.now() - agoMs
  const { report, ...rest } = over
  return {
    id,
    path: `/proj/videos/${id}/index.html`,
    mtimeMs: t,
    error: null,
    meta: {
      id,
      title,
      kind: 'project-demo',
      style: 'Auto',
      lengthS: 30,
      createdAt: new Date(t).toISOString(),
      character: null,
      sources: [],
      macroVersion: 1,
      seedVersion: 1,
      model: 'sonnet',
      effort: 'medium',
      ...rest,
      report: { lufs: null, truePeakDb: null, speechS: null, readingGrade: null, checks: [], bytes: 1, ...report },
    },
  }
}

const TOUR = video('product-tour', 'Product tour', 2 * HOUR, {
  style: 'Kinetic typography',
  character: 'Burrow',
  sources: [
    { claim: 'Runs Claude Code sessions side by side', source: 'README.md', ref: 'Features' },
    { claim: 'Queues PRDs as headless jobs', source: 'src/main/scheduler.cjs', ref: 'dispatch' },
    { claim: 'Free and open-core', source: 'CLAUDE.md', ref: '' },
  ],
  report: {
    lufs: -16.2,
    truePeakDb: -1.4,
    speechS: 24,
    readingGrade: 6.1,
    checks: [
      { id: 'length', ok: true, detail: 'Length matches sm-demo-duration (30s)' },
      { id: 'network', ok: false, detail: 'Calls fetch() at 0:12' },
    ],
  },
})
const NOTES = video('release-notes', 'Release notes', DAY + HOUR, { kind: 'blog-post', style: 'Professional', lengthS: 60 })
const BROKEN: ProjectVideoEntry = {
  id: 'broken',
  path: '/proj/videos/broken/index.html',
  mtimeMs: Date.now() - 3 * DAY - HOUR,
  error: 'meta.json missing',
  meta: null,
}
const ENTRIES = [TOUR, NOTES, BROKEN]

/** The studio's Draft script lines for the Project demo defaults (Character on), joined. */
const DEMO_LINES = 'Video kind: Project demo\nVideo style: Auto\nVideo length: 30\nScript format: video-script/v1\nCharacter: on'
/** Product tour's Regenerate pre-fill (`videoCfgFromEntry`) as Draft script lines, joined. */
const TOUR_LINES = 'Video kind: Project demo\nVideo style: Kinetic typography\nVideo length: 30\nScript format: video-script/v1\nCharacter: on'
/** Every Demo Video press is the script pass (review stage) and names its session after the video. */
const pressOpts = (title: string, epicId?: string) => ({ reviewStage: true, sessionTitle: `Demo Video: ${title}`, ...(epicId ? { epicId } : {}) })

function props(over: Partial<VideosPaneProps> = {}): VideosPaneProps {
  return { cwd: '/proj', entries: ENTRIES, macro: DEMO, launching: null, onLaunch: vi.fn(), ...over }
}

function mount(over: Partial<VideosPaneProps> = {}) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root!.render(<VideosPane {...props(over)} />))
  return container
}
const rerender = (over: Partial<VideosPaneProps>) => act(() => root!.render(<VideosPane {...props(over)} />))
const flush = () => act(async () => { await Promise.resolve() })

/** The composer portals into document.body, so every lookup searches the whole document. */
const tid = (id: string, scope: ParentNode = document) => scope.querySelector<HTMLElement>(`[data-testid="${id}"]`)
const tids = (id: string, scope: ParentNode = document) => Array.from(scope.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`))
const rows = () => tids('video-item')
/** The list's own `<li>`s — the report's checks are a list too. */
const items = () => Array.from(container!.querySelectorAll<HTMLElement>('ul[aria-label="Videos"] > li'))
const col = (scope: ParentNode, name: string) => scope.querySelector(`[data-col="${name}"]`)?.textContent
const click = (el: HTMLElement | null) => act(() => el!.click())
function type(el: HTMLElement | null, value: string) {
  const field = el as HTMLInputElement | HTMLTextAreaElement
  const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  const set = Object.getOwnPropertyDescriptor(proto, 'value')!.set!
  act(() => {
    set.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const press = (el: HTMLElement | null, key: string) =>
  act(async () => {
    el!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
    await Promise.resolve()
  })
const status = (over: Partial<MacroJobStatus>): MacroJobStatus => ({
  macroId: 'builtin-demo-video',
  epicId: 'epic-1',
  slug: 's',
  state: 'queued',
  status: 'queued',
  reason: null,
  startedAt: null,
  finishedAt: null,
  ...over,
})
const styleClass = (id: string) => VIDEO_STYLES.find((s) => s.id === id)!.className
/** QUALITY REPORT stats as [value, label] pairs. */
const stats = () =>
  Array.from(tid('video-report')!.querySelectorAll('[data-stat]')).map((s) => [col(s, 'value'), col(s, 'label')])
const follows = (a: Node, b: Node) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
const isoAgo = (ms: number) => new Date(Date.now() - ms).toISOString()
const ids = () => rows().map((r) => r.getAttribute('data-id'))
const current = () => rows().map((r) => r.getAttribute('aria-current'))
const texts = (id: string, scope: ParentNode = document) => tids(id, scope).map((n) => n.textContent)

/** This window's last Generate video launch (the whiteboard look of render 04), as ProjectHome keeps it. */
const WHITEBOARD_LAUNCH: BuildLaunch = {
  title: 'How it works, on a whiteboard',
  lines: ['Video kind: Project demo', 'Video style: Animated whiteboard', 'Video length: 60', 'Character: on', 'Draw the main process and renderer'],
  at: Date.now() - 5_000,
}
/** This window's last Regenerate… of Product tour. */
const TOUR_REGEN: BuildLaunch = {
  title: 'Product tour',
  lines: [...TOUR_LINES.split('\n'), 'Replace entry: product-tour'],
  replaceEntryId: 'product-tour',
  at: Date.now() - 5_000,
}
const VIDEO_TEXT_60 =
  'The demo-video-builder agent is writing a one-minute animation. Before it’s saved it is checked for length, loudness and any network access.'

describe('VideosPane list column', () => {
  it('lists every video under VIDEOS and the count: title, "<kind> · <len>s · <ago>" and "LUFS <x> · grade <y>"', () => {
    mount()
    expect(tid('project-home-videos-header')?.textContent).toContain('VIDEOS')
    expect(tid('project-home-videos-count')?.textContent).toBe('3')
    expect(rows().map((r) => r.getAttribute('data-id'))).toEqual(['product-tour', 'release-notes', 'broken'])
    const [tour, notes] = rows()
    expect(col(tour, 'title')).toBe('Product tour')
    expect(col(tour, 'meta')).toBe('project-demo · 30s · 2h ago')
    expect([col(tour, 'kind'), col(tour, 'length'), col(tour, 'created')]).toEqual(['project-demo', '30s', '2h ago'])
    expect(col(tour, 'report')).toBe('LUFS -16.2 · grade 6.1')
    expect([col(tour, 'lufs'), col(tour, 'grade')]).toEqual(['-16.2', '6.1'])
    expect(col(notes, 'meta')).toBe('blog-post · 60s · 1d ago')
    expect([col(notes, 'lufs'), col(notes, 'grade')]).toEqual(['-', '-'])
  })

  it('gives each row an 86px 16:9 thumbnail in the style colours with the title and an m:ss duration badge', () => {
    mount()
    const [tour, notes, broken] = rows()
    const thumb = tid('video-thumb', tour)!
    expect(thumb.className).toContain('w-[86px]')
    expect(thumb.className).toContain('aspect-video')
    expect(thumb.className).toContain(styleClass('Kinetic typography'))
    expect(thumb.getAttribute('data-style')).toBe('Kinetic typography')
    expect(thumb.getAttribute('aria-hidden')).toBe('true')
    expect(col(thumb, 'thumb-title')).toBe('Product tour')
    expect(tid('video-duration', tour)?.textContent).toBe('0:30')
    expect(tid('video-thumb', notes)!.className).toContain(styleClass('Professional'))
    expect(tid('video-duration', notes)?.textContent).toBe('1:00')
    // Unreadable meta: Auto colours, the id as its text, no duration to show.
    expect(tid('video-thumb', broken)?.getAttribute('data-style')).toBe('Auto')
    expect(col(tid('video-thumb', broken)!, 'thumb-title')).toBe('broken')
    expect(tid('video-duration', broken)).toBeNull()
  })

  it('matches a recorded style case-insensitively and falls back to Auto for an unknown one', () => {
    mount({ entries: [video('a', 'A', HOUR, { style: 'fun' }), video('b', 'B', HOUR, { style: 'Claymation' })] })
    expect(rows().map((r) => tid('video-thumb', r)?.getAttribute('data-style'))).toEqual(['Fun', 'Auto'])
    expect(tid('video-thumb', rows()[1])!.className).toContain(styleClass('Auto'))
  })

  it('puts a full-width accent Generate video button above the list', () => {
    mount()
    const btn = tid('project-home-generate') as HTMLButtonElement
    expect(btn.getAttribute('data-kind')).toBe('video')
    expect(btn.textContent).toBe('Generate video')
    expect(btn.className).toContain('w-full')
    expect(btn.className).toContain('bg-accent')
    expect(btn.disabled).toBe(false)
    expect(follows(btn, tid('project-home-videos-header')!)).toBe(true)
    expect(follows(tid('project-home-videos-header')!, rows()[0])).toBe(true)
  })

  it('shows an unreadable entry as its id and error, in its row and in the content column', () => {
    mount({ entries: [BROKEN] })
    expect(col(rows()[0], 'title')).toBe('broken: meta.json missing')
    expect(col(rows()[0], 'meta')).toBe('3d ago')
    expect(col(rows()[0], 'report')).toBeUndefined()
    expect(tid('project-home-video-title')?.textContent).toBe('broken')
    expect(tid('project-home-video-sub')?.textContent).toBe('3d ago')
    expect(tid('project-home-video-error')?.textContent).toBe('meta.json missing')
    expect(tid('video-player-frame')).toBeNull()
    expect(tid('video-sources')).toBeNull()
    expect(tid('video-report')).toBeNull()
  })

  it('with no entries keeps the video-page-empty element: a starter card opens the studio at Brief, pre-filled', () => {
    const onLaunch = vi.fn()
    const el = mount({ entries: [], onLaunch })
    const empty = tid('video-page-empty', el)!
    expect(tid('library-empty-eyebrow', empty)?.textContent).toBe('NO VIDEOS YET')
    expect(tid('project-home-library')).toBeNull()
    expect(tid('project-home-regenerate')).toBeNull()
    expect(tid('project-home-generate')).toBeNull()
    click(tid('template-card-quick', empty.querySelector('[data-tpl="demo"]')!))
    expect(tid('video-studio')).not.toBeNull()
    expect(tid('studio-body')?.getAttribute('data-stage')).toBe('brief')
    expect(onLaunch).not.toHaveBeenCalled()
    click(tid('studio-draft'))
    expect(onLaunch.mock.calls).toEqual([[DEMO, DEMO_LINES, undefined, pressOpts('Project demo')]])
  })

  it('in the empty state, the Blog post and Feature cards open the studio on their kind', () => {
    for (const [tpl, kind] of [['blog', 'Blog post'], ['feature', 'Feature']]) {
      const onLaunch = vi.fn()
      const el = mount({ entries: [], onLaunch })
      const empty = tid('video-page-empty', el)!
      click(tid('template-card-quick', empty.querySelector(`[data-tpl="${tpl}"]`)!))
      expect(document.querySelector('[data-testid="studio-kind"][aria-checked="true"]')?.getAttribute('data-kind')).toBe(kind)
      // A required target blocks Draft script until it is named.
      expect((tid('studio-draft') as HTMLButtonElement).disabled).toBe(true)
      expect(onLaunch).not.toHaveBeenCalled()
      act(() => root?.unmount())
      root = null
      document.body.innerHTML = ''
    }
  })

  it('lays the list beside the content as the 252px | 1fr grid Pages uses', () => {
    mount()
    const grid = tid('project-home-library')!
    expect(grid.style.gridTemplateColumns.replace(/\s/g, '')).toBe('252pxminmax(0,1fr)')
    expect(grid.className).toContain('gap-[20px]')
  })
})

describe('VideosPane content column', () => {
  it('selects the first video by default: serif title bar, mono sub, Regenerate… and the VideoPlayer', () => {
    mount()
    expect(rows().map((r) => r.getAttribute('aria-current'))).toEqual(['true', null, null])
    const title = tid('project-home-video-title')!
    expect(title.textContent).toBe('Product tour')
    expect(title.className).toContain('font-serif')
    const sub = tid('project-home-video-sub')!
    expect(sub.textContent).toBe('project-demo · 30s · kinetic typography · 2h ago')
    expect(sub.className).toContain('font-mono')
    expect(tid('project-home-regenerate')?.textContent).toBe('Regenerate…')
    const frame = tid('video-player-frame', tid('project-home-content')!)!
    expect(frame.getAttribute('src')).toBe('smfile://local/proj/videos/product-tour/index.html')
  })

  it('scrolls on its own and stacks title bar, player, then SOURCES and QUALITY REPORT side by side', () => {
    mount()
    const content = tid('project-home-content')!
    expect(content.className).toContain('overflow-y-auto')
    expect(content.className).toContain('min-h-0')
    const order = ['project-home-video-title', 'video-player-frame', 'video-sources', 'video-report'].map((id) => tid(id, content)!)
    for (let i = 1; i < order.length; i++) expect(follows(order[i - 1], order[i])).toBe(true)
    expect(tid('video-cards', content)!.style.gridTemplateColumns.replace(/\s/g, '')).toBe('repeat(auto-fit,minmax(260px,1fr))')
  })

  it('SOURCES shows the claim count and each claim with "source › ref"', () => {
    mount()
    const card = tid('video-sources')!
    expect(card.textContent).toContain('SOURCES')
    expect(tid('video-sources-count', card)?.textContent).toBe('3 claims')
    expect(tids('video-source', card).map((s) => [col(s, 'claim'), col(s, 'ref')])).toEqual([
      ['Runs Claude Code sessions side by side', 'README.md › Features'],
      ['Queues PRDs as headless jobs', 'src/main/scheduler.cjs › dispatch'],
      ['Free and open-core', 'CLAUDE.md'],
    ])
  })

  it('QUALITY REPORT shows the four stats, then every check: a sage check when ok, an accent cross when not', () => {
    mount()
    const card = tid('video-report')!
    expect(card.textContent).toContain('QUALITY REPORT')
    expect(stats()).toEqual([
      ['-16.2', 'LUFS'],
      ['-1.4', 'true peak dB'],
      ['24s', 'speech'],
      ['6.1', 'reading grade'],
    ])
    const checks = tids('video-check', card)
    expect(checks.map((c) => [c.getAttribute('data-ok'), c.textContent])).toEqual([
      ['true', 'Length matches sm-demo-duration (30s)'],
      ['false', 'Calls fetch() at 0:12'],
    ])
    const [ok, bad] = checks.map((c) => tid('video-check-icon', c)!)
    expect(ok.className).toContain('text-sage-dark')
    expect(ok.getAttribute('aria-label')).toBe('Passed')
    expect(ok.querySelector('path')?.getAttribute('d')).toBe('M5 12l5 5 9-10')
    expect(bad.className).toContain('text-accent')
    expect(bad.getAttribute('aria-label')).toBe('Failed')
    expect(bad.querySelector('path')?.getAttribute('d')).toBe('M6 6l12 12M18 6L6 18')
  })

  it('shows "-" for every null report number, no checks, and 0 claims without sources', () => {
    mount({ entries: [NOTES] })
    expect(stats()).toEqual([
      ['-', 'LUFS'],
      ['-', 'true peak dB'],
      ['-', 'speech'],
      ['-', 'reading grade'],
    ])
    expect(tids('video-check')).toHaveLength(0)
    expect(tid('video-sources-count')?.textContent).toBe('0 claims')
    expect(tids('video-source')).toHaveLength(0)
  })

  it('says "1 claim" for a single source', () => {
    mount({ entries: [video('one', 'One', HOUR, { sources: [{ claim: 'c', source: 's', ref: 'r' }] })] })
    expect(tid('video-sources-count')?.textContent).toBe('1 claim')
  })

  it('a click selects another row and swaps the title bar, the player and the cards', () => {
    mount()
    click(rows()[1])
    expect(rows().map((r) => r.getAttribute('aria-current'))).toEqual([null, 'true', null])
    expect(tid('project-home-video-title')?.textContent).toBe('Release notes')
    expect(tid('project-home-video-sub')?.textContent).toBe('blog-post · 60s · professional · 1d ago')
    expect(tid('video-player-frame')?.getAttribute('src')).toBe('smfile://local/proj/videos/release-notes/index.html')
    expect(tid('video-sources-count')?.textContent).toBe('0 claims')
    click(rows()[2])
    expect(tid('project-home-video-error')?.textContent).toBe('meta.json missing')
    expect(tid('video-player-frame')).toBeNull()
  })

  it('keeps the pick across list refreshes and falls back to the first entry once it is gone', () => {
    mount()
    click(rows()[1])
    rerender({ entries: [video('newest', 'Newest', HOUR), ...ENTRIES] })
    expect(tid('project-home-video-title')?.textContent).toBe('Release notes')
    rerender({ entries: [BROKEN, TOUR] })
    expect(tid('project-home-video-title')?.textContent).toBe('broken')
  })

  it('follows a controlled selectedId and reports picks through onSelect', () => {
    const onSelect = vi.fn()
    mount({ selectedId: 'release-notes', onSelect })
    expect(rows()[1].getAttribute('aria-current')).toBe('true')
    click(rows()[0])
    expect(onSelect).toHaveBeenCalledWith('product-tour')
    expect(rows()[1].getAttribute('aria-current')).toBe('true')
  })
})

describe('VideosPane recorded target', () => {
  const POST = video('post-video', 'Post video', HOUR, {
    kind: 'blog-post',
    style: 'Professional',
    lengthS: 60,
    target: 'content/writing/post.md',
  })
  const PLAIN = video('plain-demo', 'Plain demo', 3 * HOUR)

  it('shows a blog-post entry\'s target on its row and in the title-bar sub', () => {
    mount({ entries: [POST, PLAIN] })
    const target = rows()[0].querySelector<HTMLElement>('[data-col="target"]')!
    expect(target.textContent).toBe('content/writing/post.md')
    expect(target.getAttribute('title')).toBe('content/writing/post.md')
    expect(target.className).toContain('truncate')
    expect(tid('project-home-video-sub')?.textContent).toBe('blog-post · content/writing/post.md · 60s · professional · 1h ago')
  })

  it('shows neither for a project-demo entry without a target, nor for a blank one', () => {
    const BLANK = video('blank', 'Blank', 4 * HOUR, { kind: 'feature', target: '   ' })
    mount({ entries: [PLAIN, BLANK] })
    expect(rows()[0].querySelector('[data-col="target"]')).toBeNull()
    expect(rows()[1].querySelector('[data-col="target"]')).toBeNull()
    expect(tid('project-home-video-sub')?.textContent).toBe('project-demo · 30s · auto · 3h ago')
    click(rows()[1])
    expect(tid('project-home-video-sub')?.textContent).toBe('feature · 30s · auto · 4h ago')
  })

  it('Regenerate… pre-fills the recorded target and enables Draft script', () => {
    const onLaunch = vi.fn()
    mount({ entries: [POST], onLaunch })
    click(tid('project-home-regenerate'))
    expect((tid('studio-target') as HTMLInputElement).value).toBe('content/writing/post.md')
    expect((tid('studio-draft') as HTMLButtonElement).disabled).toBe(false)
    click(tid('studio-draft'))
    expect(onLaunch.mock.calls).toEqual([
      [DEMO, 'Video kind: Blog post\nVideo target: content/writing/post.md\nVideo style: Professional\nVideo length: 60\nScript format: video-script/v1\nCharacter: off\nReplace entry: post-video', undefined, pressOpts('Post video')],
    ])
  })
})

describe('VideosPane Generate and Regenerate', () => {
  it('Generate video opens the studio at Brief; Draft script launches builtin-demo-video as the script pass', () => {
    const onLaunch = vi.fn()
    mount({ onLaunch })
    expect(tid('video-studio')).toBeNull()
    click(tid('project-home-generate'))
    expect(tid('studio-title')?.textContent).toBe('New project demo video')
    expect(tids('studio-kind').map((t) => t.getAttribute('data-kind'))).toEqual(['Project demo', 'Real content', 'Blog post', 'Feature', 'TikTok', 'Marketing'])
    expect(tid('project-home-library')).toBeNull()
    click(tid('studio-draft'))
    expect(onLaunch.mock.calls).toEqual([[DEMO, DEMO_LINES, undefined, pressOpts('Project demo')]])
    expect(tid('studio-body')?.getAttribute('data-stage')).toBe('script')
  })

  it('sends the picked kind, its defaults and the Focus text as lines joined with a newline', () => {
    const onLaunch = vi.fn()
    mount({ onLaunch })
    click(tid('project-home-generate'))
    click(document.querySelector<HTMLElement>('[data-testid="studio-kind"][data-kind="Feature"]'))
    type(tid('studio-target'), 'Scheduler / PRD queue')
    type(tid('studio-focus'), 'No jargon')
    click(tid('studio-draft'))
    expect(onLaunch.mock.calls).toEqual([
      [DEMO, 'Video kind: Feature\nVideo target: Scheduler / PRD queue\nVideo style: Kinetic typography\nVideo length: 30\nScript format: video-script/v1\nCharacter: off\nNo jargon', undefined, pressOpts('Scheduler / PRD queue spotlight')],
    ])
  })

  it('Regenerate… opens the studio pre-filled from the video meta and appends Replace entry as the last line', () => {
    const onLaunch = vi.fn()
    mount({ onLaunch })
    click(tid('project-home-regenerate'))
    expect(tid('studio-title')?.textContent).toBe('Rebuild “Product tour”')
    // The rebuilt entry keeps its kind.
    expect((document.querySelector('[data-testid="studio-kind"][data-kind="Feature"]') as HTMLButtonElement).disabled).toBe(true)
    click(tid('studio-draft'))
    expect(onLaunch.mock.calls).toEqual([[DEMO, `${TOUR_LINES}\nReplace entry: product-tour`, undefined, pressOpts('Product tour')]])
  })

  it('Regenerate… of a blog post keeps its kind, style and 60s length, Character off without a mascot', () => {
    const onLaunch = vi.fn()
    mount({ onLaunch })
    click(rows()[1])
    click(tid('project-home-regenerate'))
    expect(tid('studio-title')?.textContent).toBe('Rebuild “Release notes”')
    expect((tid('studio-draft') as HTMLButtonElement).disabled).toBe(true)
    type(tid('studio-target'), 'docs/release-notes.md')
    click(tid('studio-draft'))
    expect(onLaunch.mock.calls).toEqual([
      [DEMO, 'Video kind: Blog post\nVideo target: docs/release-notes.md\nVideo style: Professional\nVideo length: 60\nScript format: video-script/v1\nCharacter: off\nReplace entry: release-notes', undefined, pressOpts('Release notes')],
    ])
  })

  it('Regenerate… of an unreadable entry rebuilds it in place from the Project demo defaults', () => {
    const onLaunch = vi.fn()
    mount({ entries: [BROKEN], onLaunch })
    click(tid('project-home-regenerate'))
    expect(tid('studio-title')?.textContent).toBe('Rebuild “broken”')
    click(tid('studio-draft'))
    expect(onLaunch.mock.calls).toEqual([[DEMO, `${DEMO_LINES}\nReplace entry: broken`, undefined, pressOpts('broken')]])
  })

  it('the Library button closes the studio without launching', () => {
    const onLaunch = vi.fn()
    mount({ onLaunch })
    click(tid('project-home-regenerate'))
    click(tid('studio-close'))
    expect(tid('video-studio')).toBeNull()
    expect(tid('project-home-library')).not.toBeNull()
    expect(onLaunch).not.toHaveBeenCalled()
  })

  it('cuts an over-long Focus so the instructions fit the IPC cap, keeping Replace entry last', () => {
    const onLaunch = vi.fn()
    mount({ onLaunch })
    click(tid('project-home-regenerate'))
    type(tid('studio-focus'), 'x'.repeat(5000))
    click(tid('studio-draft'))
    const tail = '\nReplace entry: product-tour'
    const room = EXTRA_INSTRUCTIONS_CAP - TOUR_LINES.length - tail.length - 1
    expect(onLaunch.mock.calls).toEqual([[DEMO, `${TOUR_LINES}\n${'x'.repeat(room)}${tail}`, undefined, pressOpts('Product tour')]])
    expect((onLaunch.mock.calls[0][1] as string).length).toBe(EXTRA_INSTRUCTIONS_CAP)
  })

  it('records each launch through onLaunched: the kind name or video target as title, the sent lines, the entry it replaces', () => {
    const onLaunched = vi.fn()
    mount({ onLaunched })
    click(tid('project-home-generate'))
    click(tid('studio-draft'))
    click(tid('studio-close'))
    click(tid('project-home-generate'))
    click(document.querySelector<HTMLElement>('[data-testid="studio-kind"][data-kind="Feature"]'))
    type(tid('studio-target'), 'Scheduler / PRD queue')
    click(tid('studio-draft'))
    click(tid('studio-close'))
    click(tid('project-home-regenerate'))
    click(tid('studio-draft'))
    expect(onLaunched.mock.calls).toEqual([
      ['builtin-demo-video', { title: 'Project demo', lines: DEMO_LINES.split('\n'), at: expect.any(Number) }],
      [
        'builtin-demo-video',
        {
          title: 'Scheduler / PRD queue spotlight',
          lines: ['Video kind: Feature', 'Video target: Scheduler / PRD queue', 'Video style: Kinetic typography', 'Video length: 30', 'Script format: video-script/v1', 'Character: off'],
          at: expect.any(Number),
        },
      ],
      [
        'builtin-demo-video',
        { title: 'Product tour', lines: [...TOUR_LINES.split('\n'), 'Replace entry: product-tour'], replaceEntryId: 'product-tour', at: expect.any(Number) },
      ],
    ])
  })

  it('done: both buttons enabled, no building row and no status line under Generate', () => {
    mount({ jobStatus: status({ state: 'done', status: 'completed', finishedAt: isoAgo(60_000) }), lastLaunch: WHITEBOARD_LAUNCH })
    expect((tid('project-home-generate') as HTMLButtonElement).disabled).toBe(false)
    expect((tid('project-home-regenerate') as HTMLButtonElement).disabled).toBe(false)
    expect(rows().map((r) => r.getAttribute('data-id'))).toEqual(['product-tour', 'release-notes', 'broken'])
    expect(tid('project-home-building-row')).toBeNull()
    expect(tid('project-home-building')).toBeNull()
    expect(tid('project-home-job-status')).toBeNull()
  })

  it('shows a failed job with its reason in the empty state too', () => {
    mount({ entries: [], jobStatus: status({ state: 'failed', status: 'failed', reason: 'timed out after 30m' }) })
    const line = tid('project-home-job-status', tid('video-page-empty')!)!
    expect(line.textContent).toBe('Failed: timed out after 30m')
    expect(line.getAttribute('role')).toBe('alert')
    expect((tid('template-card-quick') as HTMLButtonElement).disabled).toBe(false)
  })

  it('disables both buttons while any macro launches, labelling its own launch Starting…', () => {
    mount({ launching: 'builtin-demo-video' })
    expect((tid('project-home-generate') as HTMLButtonElement).disabled).toBe(true)
    expect(tid('project-home-generate')?.textContent).toBe('Starting…')
    expect((tid('project-home-regenerate') as HTMLButtonElement).disabled).toBe(true)
    rerender({ launching: 'some-tool' })
    expect((tid('project-home-generate') as HTMLButtonElement).disabled).toBe(true)
    expect(tid('project-home-generate')?.textContent).toBe('Generate video')
  })

  it('without the builtin-demo-video macro both buttons stay disabled', () => {
    mount({ macro: undefined })
    expect((tid('project-home-generate') as HTMLButtonElement).disabled).toBe(true)
    expect((tid('project-home-regenerate') as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('VideosPane build state', () => {
  it.each([
    ['queued', 'pending', null, 'Queued', 'Waiting to start'],
    ['running', 'running', 60_000, 'Building… started 1m ago', 'Started 1m ago'],
  ] as const)('%s: a selected building row on top, the BuildingPanel in a dashed 16:9 box, Open session in the title bar', (state, raw, startedMs, meta, elapsed) => {
    const onOpenSession = vi.fn()
    mount({
      jobStatus: status({ state, status: raw, startedAt: startedMs === null ? null : isoAgo(startedMs) }),
      lastLaunch: WHITEBOARD_LAUNCH,
      onOpenSession,
    })
    expect(ids()).toEqual([`${BUILDING_ROW_ID}:s`, 'product-tour', 'release-notes', 'broken'])
    expect(current()).toEqual(['true', null, null, null])
    expect(tid('project-home-videos-count')?.textContent).toBe('4')
    const row = tid('project-home-building-row', rows()[0])!
    expect(row.getAttribute('data-state')).toBe(state)
    const thumb = tid('video-thumb', row)!
    expect(thumb.getAttribute('data-style')).toBe('building')
    expect(col(thumb, 'thumb-title')).toBe('· · ·')
    expect(tid('video-duration', thumb)?.textContent).toBe('1:00')
    expect(col(row, 'title')).toBe('How it works, on a whiteboard')
    expect(col(row, 'meta')).toBe(meta)
    expect(row.querySelector('[data-col="meta"]')?.className).toContain('text-accent-dark')
    expect(col(row, 'report')).toBeUndefined()
    expect(tid('project-home-building-bar', row)?.className).toContain('h-[3px]')
    expect(tid('entry-rename')).toBeNull()
    expect(tid('project-home-video-title')?.textContent).toBe('How it works, on a whiteboard')
    expect(tid('project-home-video-sub')?.textContent).toBe('project-demo · 60s · animated whiteboard')
    expect(tid('project-home-regenerate')).toBeNull()
    const panel = tid('project-home-building', tid('project-home-content')!)!
    expect(panel.getAttribute('data-state')).toBe(state)
    expect(panel.className).toContain('aspect-video')
    expect(panel.className).toContain('border-dashed')
    expect(tid('project-home-building-text', panel)?.textContent).toBe(VIDEO_TEXT_60)
    expect(texts('project-home-building-line', panel)).toEqual(WHITEBOARD_LAUNCH.lines)
    expect(tid('project-home-building-elapsed', panel)?.textContent).toBe(elapsed)
    expect(tid('video-player-frame')).toBeNull()
    expect(tid('video-sources')).toBeNull()
    expect((tid('project-home-generate') as HTMLButtonElement).disabled).toBe(false)
    expect(tid('project-home-job-status')).toBeNull()
    click(tid('project-home-open-session'))
    expect(onOpenSession.mock.calls).toEqual([['epic-1']])
  })

  it('regenerating in place turns that video\'s row into the building row with the new length', () => {
    mount({ jobStatus: status({ state: 'running', status: 'running', startedAt: isoAgo(120_000) }), lastLaunch: TOUR_REGEN })
    expect(ids()).toEqual(['product-tour', 'release-notes', 'broken'])
    expect(current()).toEqual(['true', null, null])
    expect(tid('project-home-videos-count')?.textContent).toBe('3')
    expect(tids('project-home-building-row')).toHaveLength(1)
    const row = tid('project-home-building-row', rows()[0])!
    expect(col(row, 'title')).toBe('Product tour')
    expect(col(row, 'meta')).toBe('Building… started 2m ago')
    expect(tid('video-duration', row)?.textContent).toBe('0:30')
    expect(tid('project-home-video-sub')?.textContent).toBe('project-demo · 30s · kinetic typography')
    expect(tid('project-home-building-text')?.textContent).toBe(VIDEO_TEXT_60.replace('a one-minute', 'a 30-second'))
    expect(tid('video-sources')).toBeNull()
  })

  it('another video opens while building, with its player and Regenerate… enabled', () => {
    mount({ jobStatus: status({ state: 'queued' }), lastLaunch: WHITEBOARD_LAUNCH })
    click(rows()[1])
    expect(tid('project-home-building')).toBeNull()
    expect(tid('project-home-video-title')?.textContent).toBe('Product tour')
    expect((tid('project-home-regenerate') as HTMLButtonElement).disabled).toBe(false)
    expect(tid('video-sources')).not.toBeNull()
    click(rows()[0])
    expect(tid('project-home-building')).not.toBeNull()
  })

  it('after an app reload (no launch from this window) the building row uses the macro label and the panel has no lines box', () => {
    mount({ jobStatus: status({ state: 'running', status: 'running', startedAt: isoAgo(60_000) }) })
    const row = tid('project-home-building-row', rows()[0])!
    expect(col(row, 'title')).toBe('Demo Video')
    expect(tid('video-duration', row)).toBeNull()
    expect(tid('project-home-video-title')?.textContent).toBe('Demo Video')
    expect(tid('project-home-video-sub')?.textContent).toBe('')
    expect(tid('project-home-building-lines')).toBeNull()
    expect(tid('project-home-building-text')?.textContent).toBe(VIDEO_TEXT_60.replace('a one-minute', 'an'))
  })

  it('a first build with no videos yet shows the library with only the building row', () => {
    mount({ entries: [], jobStatus: status({ state: 'queued' }), lastLaunch: WHITEBOARD_LAUNCH })
    expect(tid('video-page-empty')).toBeNull()
    expect(ids()).toEqual([`${BUILDING_ROW_ID}:s`])
    expect(tid('project-home-building')?.getAttribute('data-state')).toBe('queued')
  })

  it('launching selects the row the build shows in', () => {
    mount()
    click(rows()[1])
    click(tid('project-home-generate'))
    click(tid('studio-draft'))
    click(tid('studio-close'))
    rerender({ jobStatus: status({ state: 'queued' }), lastLaunch: WHITEBOARD_LAUNCH })
    expect(current()).toEqual(['true', null, null, null])
    expect(tid('project-home-building')).not.toBeNull()
  })

  it('failed: the job reason with Open session sits in the building row\'s place and Generate is enabled again', () => {
    const onOpenSession = vi.fn()
    mount({
      jobStatus: status({ state: 'failed', status: 'needs_review', reason: 'Calls fetch() at 0:12', finishedAt: isoAgo(60_000) }),
      onOpenSession,
    })
    const failed = tid('project-home-build-failed')!
    expect(follows(tid('project-home-videos-header')!, failed)).toBe(true)
    expect(follows(failed, rows()[0])).toBe(true)
    const line = tid('project-home-job-status', failed)!
    expect(line.textContent).toBe('Failed: Calls fetch() at 0:12')
    expect(line.getAttribute('role')).toBe('alert')
    click(tid('project-home-job-session', failed))
    expect(onOpenSession.mock.calls).toEqual([['epic-1']])
    expect(ids()).toEqual(['product-tour', 'release-notes', 'broken'])
    expect((tid('project-home-generate') as HTMLButtonElement).disabled).toBe(false)
  })

  it('a later launch from this window hides the failure', () => {
    const failedJob = status({ state: 'failed', status: 'failed', reason: 'boom', finishedAt: isoAgo(60_000) })
    mount({ jobStatus: failedJob, lastLaunch: { ...WHITEBOARD_LAUNCH, at: Date.now() - 120_000 } })
    expect(tid('project-home-build-failed')).not.toBeNull()
    rerender({ jobStatus: failedJob, lastLaunch: { ...WHITEBOARD_LAUNCH, at: Date.now() } })
    expect(tid('project-home-build-failed')).toBeNull()
  })
})

describe('VideosPane rename and delete', () => {
  it('shows Rename and Delete under the selected row only', () => {
    mount()
    expect(tids('entry-rename')).toHaveLength(1)
    expect(tid('entry-rename', items()[0])).not.toBeNull()
    click(rows()[1])
    expect(tid('entry-rename', items()[0])).toBeNull()
    expect(tid('entry-rename', items()[1])).not.toBeNull()
    expect(tid('entry-delete', items()[1])).not.toBeNull()
  })

  it('Rename saves the inline title through projectPages.rename with kind video', async () => {
    mount()
    click(tid('entry-rename', items()[0]))
    const input = tid('entry-rename-input', items()[0]) as HTMLInputElement
    expect(input.value).toBe('Product tour')
    type(input, '  Tour  ')
    await press(input, 'Enter')
    expect(rename).toHaveBeenCalledWith('/proj', 'video', 'product-tour', 'Tour')
  })

  it('Delete asks "Delete this video?" inline, then deletes through projectPages.delete', async () => {
    mount()
    click(tid('entry-delete', items()[0]))
    expect(items()[0].textContent).toContain('Delete this video?')
    await act(async () => {
      tid('entry-delete-confirm', items()[0])!.click()
      await Promise.resolve()
    })
    expect(del).toHaveBeenCalledWith('/proj', 'video', 'product-tour')
  })

  it('shows no actions without a cwd', () => {
    mount({ cwd: null })
    expect(tid('entry-rename')).toBeNull()
    expect(tid('entry-delete')).toBeNull()
  })
})

describe('VideosPane episodes and 9:16', () => {
  const EP = video('ep-1', 'Episode one', HOUR, { kind: 'episode', aspect: '9:16' })
  const WIDE = video('wide', 'Wide', 2 * HOUR)

  it("labels kind 'episode' as 'Episode' on its row and in the title-bar sub", () => {
    mount({ entries: [EP, WIDE] })
    expect(col(rows()[0], 'kind')).toBe('Episode')
    expect(tid('project-home-video-sub')?.textContent).toBe('Episode · 30s · auto · 1h ago')
    expect(col(rows()[1], 'kind')).toBe('project-demo')
  })

  it("labels kind 'tiktok' as 'TikTok' and 'marketing' as 'Marketing' on rows and in the title-bar sub", () => {
    const TT = video('tt-1', 'Quick tour', HOUR, { kind: 'tiktok', aspect: '9:16', lengthS: 15 })
    const MK = video('mk-1', 'Launch spot', 2 * HOUR, { kind: 'marketing', lengthS: 60 })
    mount({ entries: [TT, MK, NOTES] })
    expect(col(rows()[0], 'kind')).toBe('TikTok')
    expect(tid('project-home-video-sub')?.textContent).toBe('TikTok · 15s · auto · 1h ago')
    expect(col(rows()[1], 'kind')).toBe('Marketing')
    expect(col(rows()[2], 'kind')).toBe('blog-post')
    click(rows()[1])
    expect(tid('project-home-video-sub')?.textContent).toBe('Marketing · 60s · auto · 2h ago')
  })

  it("passes a 9:16 entry's aspect to the player; a 16:9-less entry keeps the 16:9 box", () => {
    mount({ entries: [EP, WIDE] })
    const box = () => tid('video-player-frame', tid('project-home-content')!)!.parentElement!
    expect(box().getAttribute('data-aspect')).toBe('9:16')
    click(rows()[1])
    expect(box().getAttribute('data-aspect')).toBe('16:9')
  })
})

describe('VideosPane persona', () => {
  it("passes personaName to the studio's Character toggle on Generate and Regenerate", () => {
    mount({ personaName: 'Pip' })
    click(tid('project-home-generate'))
    expect(tid('studio-character')?.textContent).toBe('Hosted by Pip')
    click(tid('studio-close'))
    click(tid('project-home-regenerate'))
    expect(tid('studio-character')?.textContent).toBe('Hosted by Pip')
  })

  it('keeps the mascot label without a persona', () => {
    mount()
    click(tid('project-home-generate'))
    expect(tid('studio-character')?.textContent).toBe('Use the project’s mascot')
  })
})

describe('VideosPane project Video tools', () => {
  const TOOL: Macro = {
    ...DEMO,
    id: 'burrow-episode',
    label: 'Episode',
    agentName: 'burrow-video',
    surface: 'project-video',
    projects: ['/proj'],
    prompt: 'Make episode {{topic}} in {{format}}.',
    inputs: [
      { name: 'topic', label: 'Topic', required: true },
      { name: 'format', label: 'Format', default: '9:16', options: ['9:16', '16:9'] },
    ],
    job: { estimateMinutes: 10 },
  }
  const PLAIN: Macro = { ...TOOL, id: 'burrow-blog', label: 'Blog video', prompt: 'Go.', inputs: undefined }
  const toolBtn = (id: string) => tid(`video-tool-${id}`) as HTMLButtonElement | null

  it('renders one button per tool, labelled with the macro label, beside Generate video', () => {
    mount({ tools: [TOOL, PLAIN] })
    expect(toolBtn('burrow-episode')?.textContent).toBe('Episode')
    expect(toolBtn('burrow-blog')?.textContent).toBe('Blog video')
    expect(follows(tid('project-home-generate')!, toolBtn('burrow-episode')!)).toBe(true)
  })

  it('shows the tools on the empty state too', () => {
    mount({ entries: [], tools: [TOOL] })
    expect(toolBtn('burrow-episode')).not.toBeNull()
  })

  it('a tool with inputs opens the inputs form with defaults and options; required blocks; Start calls onLaunch with the values', async () => {
    const onLaunch = vi.fn()
    const onLaunched = vi.fn()
    mount({ tools: [TOOL], onLaunch, onLaunched })
    click(toolBtn('burrow-episode'))
    expect(tid('macro-inputs-form')).not.toBeNull()
    expect((tid('macro-input-format') as HTMLSelectElement).value).toBe('9:16')
    expect(Array.from((tid('macro-input-format') as HTMLSelectElement).options).map((o) => o.value)).toEqual(['', '9:16', '16:9'])
    await act(async () => {
      tid('macro-inputs-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(tid('macro-inputs-error')?.textContent).toBe('"Topic" is required')
    expect(onLaunch).not.toHaveBeenCalled()
    type(tid('macro-input-topic'), 'Moles')
    await act(async () => {
      tid('macro-inputs-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(onLaunch).toHaveBeenCalledWith(TOOL, undefined, { topic: 'Moles', format: '9:16' }, { sessionTitle: 'Episode' })
    expect(onLaunched).toHaveBeenCalledWith('burrow-episode', expect.objectContaining({ title: 'Episode' }))
    expect(tid('macro-inputs-form')).toBeNull()
  })

  it('Cancel closes the inputs form without launching', () => {
    const onLaunch = vi.fn()
    mount({ tools: [TOOL], onLaunch })
    click(toolBtn('burrow-episode'))
    click(tid('macro-inputs-cancel'))
    expect(tid('macro-inputs-form')).toBeNull()
    expect(onLaunch).not.toHaveBeenCalled()
  })

  it('a tool without inputs launches on press', () => {
    const onLaunch = vi.fn()
    mount({ tools: [PLAIN], onLaunch })
    click(toolBtn('burrow-blog'))
    expect(onLaunch).toHaveBeenCalledWith(PLAIN, undefined, undefined, { sessionTitle: 'Blog video' })
  })

  it("while a tool's job is queued (pending/held) or running its button stays enabled under its own label, and each press launches", () => {
    for (const state of ['queued', 'running'] as const) {
      const onLaunch = vi.fn()
      mount({ tools: [TOOL, PLAIN], onLaunch, toolJobStatus: { 'burrow-blog': status({ macroId: 'burrow-blog', state }) } })
      expect(toolBtn('burrow-blog')!.disabled).toBe(false)
      expect(toolBtn('burrow-blog')!.textContent).toBe('Blog video')
      click(toolBtn('burrow-blog'))
      click(toolBtn('burrow-blog'))
      expect(onLaunch).toHaveBeenCalledTimes(2)
      // Demo Video's own build state is untouched by a tool's build.
      expect((tid('project-home-generate') as HTMLButtonElement).disabled).toBe(false)
      act(() => root!.unmount())
      container!.remove()
    }
    root = null
    container = null
  })

  it("a failed (incl. needs_review) tool job shows its reason line next to its button", () => {
    mount({
      tools: [TOOL],
      toolJobStatus: { 'burrow-episode': status({ macroId: 'burrow-episode', state: 'failed', status: 'needs_review', reason: 'render timed out' }) },
    })
    const line = tid('video-tool-status-burrow-episode')!
    expect(line.textContent).toContain('Failed: render timed out')
    expect(toolBtn('burrow-episode')!.disabled).toBe(false)
  })

  it('Demo Video Generate video and Regenerate still launch the demo macro', async () => {
    const onLaunch = vi.fn()
    mount({ tools: [TOOL], onLaunch })
    click(tid('project-home-generate'))
    click(tid('studio-draft'))
    expect(onLaunch).toHaveBeenCalledWith(DEMO, DEMO_LINES, undefined, pressOpts('Project demo'))
  })
})

describe('VideosPane Voice picker', () => {
  const voicesList = vi.fn()
  const VOICES = [
    { id: 'am_michael', label: 'Michael' },
    { id: 'narrator', label: 'Narrator' },
  ]
  const TOOL: Macro = {
    ...DEMO,
    id: 'burrow-blog',
    label: 'Blog video',
    agentName: 'burrow-video',
    surface: 'project-video',
    projects: ['/proj'],
    prompt: 'Go.',
    job: { estimateMinutes: 10 },
  }
  const VOICED: Macro = { ...TOOL, id: 'burrow-voiced', label: 'Voiced', voiceId: 'narrator' }
  const AGENT_TOOL: Macro = { ...TOOL, id: 'burrow-chat', label: 'Chat video', job: undefined }

  beforeEach(() => {
    voicesList.mockReset().mockResolvedValue({ voices: VOICES, errors: [], lane: {} })
    const api = (window as unknown as { api: Record<string, unknown> }).api
    api.voices = { list: voicesList }
  })

  const voiceSelect = (macroId?: string) =>
    document.querySelector<HTMLSelectElement>(
      macroId ? `[data-testid="press-voice-select"][data-macro-id="${macroId}"]` : '[data-testid="press-voice-select"]:not([data-macro-id])',
    )!
  function pick(sel: HTMLSelectElement, value: string) {
    act(() => {
      sel.value = value
      sel.dispatchEvent(new Event('change', { bubbles: true }))
    })
  }
  async function mountVoices(over: Partial<VideosPaneProps>) {
    mount(over)
    await flush()
    await flush()
  }

  it('lists voices:list ids with labels after Default, read once for the cwd', async () => {
    await mountVoices({ tools: [TOOL] })
    expect(voicesList).toHaveBeenCalledTimes(1)
    expect(voicesList).toHaveBeenCalledWith({ cwd: '/proj' })
    const sel = voiceSelect('burrow-blog')
    expect(Array.from(sel.options).map((o) => [o.value, o.textContent])).toEqual([
      ['', 'Default'],
      ['am_michael', 'Michael · am_michael'],
      ['narrator', 'Narrator · narrator'],
    ])
    expect(sel.value).toBe('')
  })

  it("preselects a tool's default voiceId and sends it as the job dispatch voiceId", async () => {
    const onLaunch = vi.fn()
    await mountVoices({ tools: [TOOL, VOICED], onLaunch })
    expect(voiceSelect('burrow-voiced').value).toBe('narrator')
    expect(voiceSelect('burrow-blog').value).toBe('')
    click(tid('video-tool-burrow-voiced'))
    expect(onLaunch).toHaveBeenCalledWith(VOICED, undefined, undefined, { voiceId: 'narrator', sessionTitle: 'Voiced' })
  })

  it('a picked voice on a job tool goes to the dispatch payload, never a prompt line; Default sends none', async () => {
    const onLaunch = vi.fn()
    await mountVoices({ tools: [TOOL, VOICED], onLaunch })
    pick(voiceSelect('burrow-blog'), 'am_michael')
    click(tid('video-tool-burrow-blog'))
    expect(onLaunch).toHaveBeenLastCalledWith(TOOL, undefined, undefined, { voiceId: 'am_michael', sessionTitle: 'Blog video' })
    pick(voiceSelect('burrow-voiced'), '')
    click(tid('video-tool-burrow-voiced'))
    expect(onLaunch).toHaveBeenLastCalledWith(VOICED, undefined, undefined, { sessionTitle: 'Voiced' })
  })

  it('a tool without a job gets a Voice line as its additional instructions', async () => {
    const onLaunch = vi.fn()
    await mountVoices({ tools: [AGENT_TOOL], onLaunch })
    pick(voiceSelect('burrow-chat'), 'am_michael')
    click(tid('video-tool-burrow-chat'))
    expect(onLaunch).toHaveBeenCalledWith(AGENT_TOOL, 'Voice: am_michael', undefined, { sessionTitle: 'Chat video' })
  })

  it('the studio Voice stage adds a Voice line after Video style when picked, none for Default', async () => {
    const onLaunch = vi.fn()
    await mountVoices({ onLaunch })
    click(tid('project-home-generate'))
    await flush()
    click(document.querySelector<HTMLElement>('[data-testid="studio-stage"][data-stage="voice"]'))
    click(document.querySelector<HTMLElement>('[data-testid="voice-row"][data-voice="am_michael"] [role="radio"]'))
    click(document.querySelector<HTMLElement>('[data-testid="studio-stage"][data-stage="brief"]'))
    click(tid('studio-draft'))
    expect(onLaunch).toHaveBeenLastCalledWith(
      DEMO,
      'Video kind: Project demo\nVideo style: Auto\nVoice: am_michael\nVideo length: 30\nScript format: video-script/v1\nCharacter: on',
      undefined,
      pressOpts('Project demo'),
    )
    click(tid('studio-close'))
    click(tid('project-home-generate'))
    click(tid('studio-draft'))
    expect(onLaunch).toHaveBeenLastCalledWith(DEMO, DEMO_LINES, undefined, pressOpts('Project demo'))
  })

  it('a rejected voices:list toasts and leaves only Default', async () => {
    voicesList.mockRejectedValue(new Error('boom'))
    await mountVoices({ tools: [TOOL] })
    expect(Array.from(voiceSelect('burrow-blog').options).map((o) => o.value)).toEqual([''])
    expect(useToast.getState().toasts.some((t) => t.message.includes('Could not list voices: boom'))).toBe(true)
  })
})

describe('VideosPane tool entries: review panel, badges and Regenerate', () => {
  const TOOL: Macro = {
    ...DEMO,
    id: 'burrow-episode',
    label: 'Episode',
    agentName: 'burrow-video',
    surface: 'project-video',
    projects: ['/proj'],
    prompt: 'Make episode {{topic}}.',
    inputs: [{ name: 'topic', label: 'Topic', required: true }],
    job: { estimateMinutes: 10, review: true },
  }
  const MOLES = video('moles-ep', 'Moles episode', HOUR, { kind: 'episode', aspect: '9:16' })
  function review(entryId: string, status: VideoReview['status'], slug = `slug-${entryId}`): VideoReview {
    return {
      entryId,
      status,
      dispatch: {
        entryId,
        macroId: 'burrow-episode',
        epicId: 'epic-9',
        slug,
        stage: status === 'approved' ? 'final' : 'review',
        inputValues: { topic: 'Moles' },
        extraInstructions: '',
        dispatchedAt: isoAgo(HOUR),
      },
      material: status === 'building' ? null : { entryId, text: 'Script', images: [], savedAt: isoAgo(HOUR) },
      decision: null,
      job: null,
      canRetry: false,
    }
  }
  const toolStatus = (over: Partial<MacroJobStatus>) => status({ macroId: 'burrow-episode', ...over })
  const badgeOf = (scope: ParentNode | null) => scope?.querySelector('[data-testid="video-tool-badge"]')?.textContent ?? null
  const rowOf = (id: string) => rows().find((r) => r.getAttribute('data-id') === id) ?? null

  async function mountLoaded(over: Partial<VideosPaneProps>) {
    const c = mount(over)
    await act(async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve()
    })
    return c
  }

  it('shows the review panel above the library list for a waiting entry', async () => {
    reviewList.mockResolvedValue([review('new-ep', 'waiting')])
    await mountLoaded({ entries: [TOUR], tools: [TOOL] })
    const panel = tid('video-review-panel')!
    expect(panel.textContent).toContain('Waiting for your OK')
    expect(follows(panel, tid('project-home-library')!)).toBe(true)
    expect(reviewList).toHaveBeenCalledWith({ cwd: '/proj' })
  })

  it('badges each tool entry: Building, Waiting for review, Failed: <reason>, Done', async () => {
    reviewList.mockResolvedValue([
      review('moles-ep', 'approved'),
      review('build-ep', 'building'),
      review('wait-ep', 'waiting'),
      review('fail-ep', 'building', 'slug-fail'),
    ])
    await mountLoaded({
      entries: [MOLES, TOUR],
      tools: [TOOL],
      toolJobStatus: {
        'burrow-episode': toolStatus({ slug: 'slug-fail', entryId: 'fail-ep', state: 'failed', status: 'failed', reason: 'render timed out' }),
      },
    })
    expect(badgeOf(rowOf('moles-ep'))).toBe('Done')
    // A Demo Video entry has no review record, so no badge.
    expect(badgeOf(rowOf('product-tour'))).toBeNull()
    expect(badgeOf(tid('video-tool-entry-build-ep'))).toBe('Building')
    expect(badgeOf(tid('video-tool-entry-wait-ep'))).toBe('Waiting for review')
    expect(badgeOf(tid('video-tool-entry-fail-ep'))).toBe('Failed: render timed out')
  })

  it('a waiting entry the app approves itself reads Building starts by itself, else Waiting for review', () => {
    const waiting = review('wait-ep', 'waiting')
    expect(toolEntryBadge({ ...waiting, autoApproves: true }, undefined)).toEqual({ kind: 'building', text: 'Building starts by itself' })
    expect(toolEntryBadge({ ...waiting, autoApproves: false }, undefined)).toEqual({ kind: 'waiting', text: 'Waiting for review' })
    expect(toolEntryBadge(waiting, undefined)).toEqual({ kind: 'waiting', text: 'Waiting for review' })
  })

  it("a saved tool entry reads Building while the tool's job for it is pending / running", async () => {
    reviewList.mockResolvedValue([review('moles-ep', 'approved', 'slug-final')])
    for (const state of ['queued', 'running'] as const) {
      await mountLoaded({
        entries: [MOLES],
        tools: [TOOL],
        toolJobStatus: { 'burrow-episode': toolStatus({ slug: 'slug-final', entryId: 'moles-ep', state }) },
      })
      expect(badgeOf(rowOf('moles-ep'))).toBe('Building')
      act(() => root!.unmount())
      container!.remove()
    }
    root = null
    container = null
  })

  it("reloads the review list when a tool's job status changes", async () => {
    await mountLoaded({ entries: [TOUR], tools: [TOOL], toolJobStatus: { 'burrow-episode': toolStatus({ state: 'running' }) } })
    expect(reviewList).toHaveBeenCalledTimes(1)
    rerender({ entries: [TOUR], tools: [TOOL], toolJobStatus: { 'burrow-episode': toolStatus({ state: 'running' }) } })
    await flush()
    expect(reviewList).toHaveBeenCalledTimes(1)
    rerender({
      entries: [TOUR],
      tools: [TOOL],
      toolJobStatus: { 'burrow-episode': toolStatus({ state: 'done', status: 'awaiting_review' }) },
    })
    await flush()
    expect(reviewList).toHaveBeenCalledTimes(2)
  })

  it('Regenerate on a tool entry re-runs that tool with its recorded inputs and Replace entry, never Demo Video', async () => {
    reviewList.mockResolvedValue([review('moles-ep', 'approved')])
    const onLaunch = vi.fn()
    const onLaunched = vi.fn()
    await mountLoaded({ entries: [MOLES, TOUR], tools: [TOOL], onLaunch, onLaunched })
    click(rowOf('moles-ep'))
    click(tid('project-home-regenerate'))
    expect(tid('composer-generate')).toBeNull()
    expect(onLaunch).toHaveBeenCalledTimes(1)
    expect(onLaunch).toHaveBeenCalledWith(TOOL, 'Replace entry: moles-ep', { topic: 'Moles' }, { sessionTitle: 'Episode: Moles episode', epicId: 'epic-9' })
    expect(onLaunched).toHaveBeenCalledWith('burrow-episode', expect.objectContaining({ replaceEntryId: 'moles-ep' }))
  })

  /** A Demo Video entry that went through the review stage: its record names builtin-demo-video. */
  function demoReview(entryId: string, status: VideoReview['status'], slug = `slug-${entryId}`): VideoReview {
    const r = review(entryId, status, slug)
    return { ...r, dispatch: { ...r.dispatch!, macroId: 'builtin-demo-video', inputValues: {} } }
  }
  const TT = video('tt-1', 'Quick tour', HOUR, { kind: 'tiktok', aspect: '9:16', lengthS: 15, style: 'Kinetic typography' })

  it('badges a reviewed Demo Video entry from the Demo Video job: Building, Waiting for review, Failed: <reason>, Done', async () => {
    reviewList.mockResolvedValue([
      demoReview('tt-1', 'approved', 'slug-final'),
      demoReview('wait-tt', 'waiting'),
      demoReview('fail-tt', 'building', 'slug-fail'),
    ])
    await mountLoaded({
      entries: [TT, TOUR],
      tools: [TOOL],
      jobStatus: status({ slug: 'slug-fail', entryId: 'fail-tt', state: 'failed', status: 'failed', reason: 'audio too loud' }),
    })
    expect(badgeOf(rowOf('tt-1'))).toBe('Done')
    expect(badgeOf(rowOf('product-tour'))).toBeNull()
    // Demo Video scripts in progress show as studio rows, not tool entries.
    expect(tid('video-tool-entry-wait-tt')).toBeNull()
    expect(document.querySelector('[data-testid="video-studio-row"][data-entry="wait-tt"]')?.textContent).toContain('Script waiting for your OK')
    expect(document.querySelector('[data-testid="video-studio-row"][data-entry="fail-tt"]')?.textContent).toContain('Drafting the script')
  })

  it('a reviewed Demo Video entry turns its own row building while its Demo Video job runs, with no tools at all', async () => {
    reviewList.mockResolvedValue([demoReview('tt-1', 'approved', 'slug-final')])
    await mountLoaded({ entries: [TT], jobStatus: status({ slug: 'slug-final', entryId: 'tt-1', state: 'running', status: 'running' }) })
    expect(ids()).toEqual(['tt-1'])
    expect(tid('project-home-building-row', rowOf('tt-1')!)?.getAttribute('data-state')).toBe('running')
  })

  it("reloads the review list when the Demo Video job's status changes", async () => {
    await mountLoaded({ entries: [TT], jobStatus: status({ state: 'running', status: 'running' }) })
    expect(reviewList).toHaveBeenCalledTimes(1)
    rerender({ entries: [TT], jobStatus: status({ state: 'done', status: 'awaiting_review' }) })
    await flush()
    expect(reviewList).toHaveBeenCalledTimes(2)
  })

  it('reloads the review list when only autoApproves changes in the job status', async () => {
    const waiting = (autoApproves: boolean) => status({ state: 'done', status: 'awaiting_review', entryId: 'tt-1', autoApproves })
    await mountLoaded({ entries: [TT], jobStatus: waiting(true) })
    rerender({ entries: [TT], jobStatus: waiting(true) })
    await flush()
    expect(reviewList).toHaveBeenCalledTimes(1)
    rerender({ entries: [TT], jobStatus: waiting(false) })
    await flush()
    expect(reviewList).toHaveBeenCalledTimes(2)
  })

  it('Regenerate on a reviewed Demo Video entry opens the studio pre-filled from its meta', async () => {
    reviewList.mockResolvedValue([demoReview('tt-1', 'approved')])
    const onLaunch = vi.fn()
    await mountLoaded({ entries: [TT, TOUR], tools: [TOOL], onLaunch })
    const regen = tid('project-home-regenerate') as HTMLButtonElement
    expect(regen.disabled).toBe(false)
    click(regen)
    expect(tid('studio-draft')).not.toBeNull()
    expect(onLaunch).not.toHaveBeenCalled()
    click(tid('studio-draft'))
    expect(onLaunch).toHaveBeenCalledTimes(1)
    const [m, extra] = onLaunch.mock.calls[0]
    expect(m).toBe(DEMO)
    expect(extra).toContain('Video style: Kinetic typography')
    expect(extra).toContain('Video length: 15')
    expect(extra.split('\n').at(-1)).toBe('Replace entry: tt-1')
  })

  it("a tool entry's Regenerate is disabled while that tool builds that entry; a Demo Video entry keeps the studio Regenerate", async () => {
    reviewList.mockResolvedValue([review('moles-ep', 'approved')])
    const onLaunch = vi.fn()
    await mountLoaded({
      entries: [MOLES, TOUR],
      tools: [TOOL],
      onLaunch,
      toolJobStatus: { 'burrow-episode': toolStatus({ state: 'running', entryId: 'another-ep' }) },
    })
    click(rowOf('moles-ep'))
    expect((tid('project-home-regenerate') as HTMLButtonElement).disabled).toBe(false)
    rerender({ entries: [MOLES, TOUR], tools: [TOOL], onLaunch, toolJobStatus: { 'burrow-episode': toolStatus({ state: 'running', entryId: 'moles-ep' }) } })
    expect((tid('project-home-regenerate') as HTMLButtonElement).disabled).toBe(true)
    click(rowOf('product-tour'))
    click(tid('project-home-regenerate'))
    click(tid('studio-draft'))
    expect(onLaunch).toHaveBeenCalledWith(DEMO, `${TOUR_LINES}\nReplace entry: product-tour`, undefined, pressOpts('Product tour'))
  })

  describe('season-complete outcomes', () => {
    const OUTCOME = { id: 'tt-season', outcome: 'season-complete' as const, text: 'All 8 episodes are out.', at: isoAgo(HOUR) }

    it('shows each outcome above the library as a neutral notice with "Season complete" and its text', async () => {
      await mountLoaded({ entries: [TOUR], outcomes: [OUTCOME] })
      const notice = tid('video-outcome-tt-season')!
      expect(notice.textContent).toContain('Season complete')
      expect(notice.textContent).toContain('All 8 episodes are out.')
      expect(notice.className).not.toMatch(/red/)
      expect(follows(notice, tid('project-home-library')!)).toBe(true)
    })

    it('shows the notice on the empty state too, and none without outcomes', async () => {
      await mountLoaded({ entries: [], outcomes: [OUTCOME] })
      expect(tid('video-outcome-tt-season')).not.toBeNull()
      act(() => root!.unmount())
      await mountLoaded({ entries: [TOUR] })
      expect(tid('video-outcomes')).toBeNull()
    })

    it('a review entry with an outcome badges "Season complete" instead of Building or Failed', async () => {
      reviewList.mockResolvedValue([review('tt-season', 'building', 'slug-tt'), review('other-ep', 'building')])
      await mountLoaded({
        entries: [TOUR],
        tools: [TOOL],
        outcomes: [OUTCOME],
        toolJobStatus: {
          'burrow-episode': toolStatus({ slug: 'slug-tt', entryId: 'tt-season', state: 'failed', status: 'failed', reason: 'no video' }),
        },
      })
      expect(badgeOf(tid('video-tool-entry-tt-season'))).toBe('Season complete')
      expect(badgeOf(tid('video-tool-entry-other-ep'))).toBe('Building')
    })
  })
})

describe('kindLabel — Real content', () => {
  it("reads 'real-content' as 'Real content'", () => {
    expect(kindLabel('real-content')).toBe('Real content')
  })
})

describe('VideosPane Edit script & rebuild', () => {
  const SAVED = {
    contract: 'video-script/v1' as const,
    claims: [],
    lines: [{ id: 'l1', text: 'Saved tour line.', claimId: null, keystone: 'Hook', seconds: 1 }],
  }
  const demoReview = (script: VideoReview['script']): VideoReview => ({
    entryId: 'product-tour',
    status: 'approved',
    dispatch: { entryId: 'product-tour', macroId: 'builtin-demo-video', epicId: 'e', slug: 's', stage: 'final', inputValues: {}, extraInstructions: '', dispatchedAt: isoAgo(HOUR) },
    material: null,
    decision: null,
    job: null,
    canRetry: false,
    script,
  })
  const settle = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve() })

  it('is hidden without a saved script', async () => {
    reviewList.mockResolvedValue([demoReview(null)])
    mount({ entries: [TOUR] })
    await settle()
    expect(tid('project-home-regenerate')).not.toBeNull()
    expect(tid('edit-script-rebuild')).toBeNull()
  })

  it('opens the studio at Script pre-filled with the saved script', async () => {
    reviewList.mockResolvedValue([demoReview(SAVED)])
    mount({ entries: [TOUR] })
    await settle()
    expect(tid('edit-script-rebuild')?.textContent).toBe('Edit script & rebuild')
    act(() => tid('edit-script-rebuild')!.click())
    await settle()
    expect(tid('studio-body')?.getAttribute('data-stage')).toBe('script')
    expect(tids('script-line-text').map((t) => (t as HTMLTextAreaElement).value)).toEqual(['Saved tour line.'])
  })
})

describe('VideosPane several videos at once', () => {
  const run = (slug: string, state: MacroJobRun['state'], entryId: string | null, over: Partial<MacroJobRun> = {}): MacroJobRun => ({
    slug, state, entryId, epicId: `epic-${slug}`, status: state, reason: state === 'failed' ? `${slug} broke` : null, startedAt: null, finishedAt: null, ...over,
  })
  const withRuns = (...runs: MacroJobRun[]): MacroJobStatus => ({ ...status({ ...runs[0], macroId: DEMO.id }), runs })
  const record = (entryId: string, slug: string, lines: string[], over: Partial<VideoReview> = {}): VideoReview => ({
    entryId,
    status: 'building',
    dispatch: { entryId, macroId: DEMO.id, epicId: `epic-of-${entryId}`, slug, stage: 'review', inputValues: {}, extraInstructions: lines.join('\n'), dispatchedAt: isoAgo(HOUR) },
    material: null,
    decision: null,
    job: null,
    canRetry: false,
    ...over,
  })
  const settle = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve() })
  const buildingRows = () => tids('project-home-building-row').map((r) => [col(r, 'title'), r.getAttribute('data-state'), tid('video-duration', r)?.textContent ?? null])
  const disabled = (id: string) => (tid(id) as HTMLButtonElement).disabled
  const failedTexts = () => tids('project-home-build-failed').map((f) => tid('project-home-job-status', f)?.textContent)
  const failedNames = () => texts('project-home-build-failed-title')

  it('two running and one queued build show three rows with their own title, length, state and session; Generate stays enabled', async () => {
    reviewList.mockResolvedValue([
      record('search', '3-search', ['Video kind: Feature', 'Video target: Search', 'Video length: 60']),
      record('post', '2-post', ['Video kind: Blog post', 'Video target: blog/big-launch.md', 'Video length: 30']),
    ])
    const onOpenSession = vi.fn()
    mount({
      jobStatus: withRuns(run('4-new', 'queued', null), run('3-search', 'running', 'search'), run('2-post', 'running', 'post')),
      lastLaunch: WHITEBOARD_LAUNCH,
      onOpenSession,
    })
    await settle()
    expect(ids()).toEqual([`${BUILDING_ROW_ID}:4-new`, 'search', 'post', 'product-tour', 'release-notes', 'broken'])
    expect(buildingRows()).toEqual([
      // The only run without a record takes this window's launch.
      ['How it works, on a whiteboard', 'queued', '1:00'],
      ['Search spotlight', 'running', '1:00'],
      ['big launch', 'running', '0:30'],
    ])
    expect(disabled('project-home-generate')).toBe(false)
    click(rows()[2])
    expect(tid('project-home-building-title')?.textContent).toBe('big launch')
    click(tid('project-home-open-session'))
    expect(onOpenSession).toHaveBeenCalledWith('epic-2-post')
    click(rows()[3])
    expect([disabled('project-home-regenerate'), tid('project-home-video-title')?.textContent]).toEqual([false, 'Product tour'])
  })

  it('two runs without a review record both use the macro label, never the last launch', () => {
    mount({ jobStatus: withRuns(run('2-b', 'queued', null), run('1-a', 'running', null)), lastLaunch: WHITEBOARD_LAUNCH })
    expect(buildingRows()).toEqual([['Demo Video', 'queued', null], ['Demo Video', 'running', null]])
  })

  it('a review run and a final run of one entry collapse to the one with the highest queue number', () => {
    mount({ jobStatus: withRuns(run('9-final', 'queued', 'search'), run('10-redraft', 'running', 'search')) })
    expect(ids()).toEqual(['search', 'product-tour', 'release-notes', 'broken'])
    expect(tid('project-home-building-row')?.getAttribute('data-state')).toBe('running')
  })

  it('a rebuild turns its own row building beside a new video, and only that video is locked', async () => {
    reviewList.mockResolvedValue([record('product-tour', '1-tour', ['Video kind: Feature', 'Video target: Tour'])])
    mount({ jobStatus: withRuns(run('2-new', 'queued', null), run('1-tour', 'running', 'product-tour')) })
    await settle()
    expect(ids()).toEqual([`${BUILDING_ROW_ID}:2-new`, 'product-tour', 'release-notes', 'broken'])
    expect(tids('project-home-building-row')).toHaveLength(2)
    expect(current()).toEqual(['true', null, null, null])
    click(rows()[1])
    expect(tid('project-home-building-title')?.textContent).toBe('Product tour')
    expect(tid('project-home-regenerate')).toBeNull()
    click(rows()[2])
    expect(disabled('project-home-regenerate')).toBe(false)
  })

  it('two rebuilds of one kind each show their own saved title, in the row and the panel', async () => {
    reviewList.mockResolvedValue([
      record('product-tour', '1-tour', ['Video kind: Project demo']),
      record('release-notes', '2-notes', ['Video kind: Project demo']),
    ])
    mount({ jobStatus: withRuns(run('2-notes', 'queued', 'release-notes'), run('1-tour', 'running', 'product-tour')) })
    await settle()
    expect(buildingRows().map((r) => r[0])).toEqual(['Product tour', 'Release notes'])
    click(rows()[1])
    expect(tid('project-home-building-title')?.textContent).toBe('Release notes')
    expect(tid('project-home-video-title')?.textContent).toBe('Release notes')
  })

  it('a rebuild of a saved entry with unreadable meta keeps the dispatch title', async () => {
    reviewList.mockResolvedValue([record('broken', '1-b', ['Video kind: Feature', 'Video target: Search'])])
    mount({ jobStatus: withRuns(run('1-b', 'running', 'broken')) })
    await settle()
    expect(buildingRows().map((r) => r[0])).toEqual(['Search spotlight'])
  })

  it.each([['the list', ENTRIES], ['the empty state', []]])('each failed row in %s starts with the name of its video', async (_where, entries) => {
    reviewList.mockResolvedValue([
      record('search', '3-search', ['Video kind: Feature', 'Video target: Search']),
      record('post', '2-post', ['Video kind: Blog post', 'Video target: blog/big-launch.md']),
    ])
    mount({ entries, jobStatus: withRuns(run('3-search', 'failed', 'search'), run('2-post', 'failed', 'post')), onOpenSession: vi.fn() })
    await settle()
    expect(texts('project-home-build-failed')).toEqual([
      'Search spotlightFailed: 3-search brokeOpen session',
      'big launchFailed: 2-post brokeOpen session',
    ])
  })

  it('a failed rebuild is named by its saved title', () => {
    mount({ jobStatus: withRuns(run('1-tour', 'failed', 'product-tour')) })
    expect(failedNames()).toEqual(['Product tour'])
  })

  it('a failed run without a review record takes the launch only when that launch can be no other run', () => {
    const ended = { finishedAt: isoAgo(1_000) }
    const one = run('2-b', 'failed', null, ended)
    mount({ jobStatus: withRuns(one), lastLaunch: WHITEBOARD_LAUNCH })
    expect(failedNames()).toEqual(['How it works, on a whiteboard'])
    rerender({ jobStatus: withRuns(one) })
    expect(failedNames()).toEqual(['Demo Video'])
    rerender({ jobStatus: withRuns(one, run('1-a', 'failed', null, ended)), lastLaunch: WHITEBOARD_LAUNCH })
    expect(failedNames()).toEqual(['Demo Video', 'Demo Video'])
    // No recorded end: it may be older than the launch.
    rerender({ jobStatus: withRuns(run('1-a', 'failed', null)), lastLaunch: WHITEBOARD_LAUNCH })
    expect(failedNames()).toEqual(['Demo Video'])
  })

  it('a declined launch puts the studio back on the Brief with Draft script enabled', async () => {
    mount({ onLaunch: vi.fn(async () => false) })
    click(tid('project-home-generate'))
    click(tid('studio-draft'))
    await settle()
    expect(tid('studio-body')?.getAttribute('data-stage')).toBe('brief')
    expect(disabled('studio-draft')).toBe(false)
  })

  it('a pick of a new build survives its entry becoming known, and a press picks the newest new video', () => {
    const older = run('1-a', 'running', null)
    mount({ jobStatus: withRuns(run('2-b', 'queued', null), older) })
    click(rows()[1])
    rerender({ jobStatus: withRuns(run('2-b', 'queued', null), { ...older, entryId: 'a-entry' }) })
    expect(current().slice(0, 2)).toEqual([null, 'true'])
    click(tid('project-home-generate'))
    click(tid('studio-draft'))
    click(tid('studio-close'))
    rerender({ jobStatus: withRuns(run('4-tour', 'queued', 'product-tour'), run('3-c', 'queued', null), older) })
    expect(rows().find((r) => r.getAttribute('aria-current'))?.getAttribute('data-id')).toBe(`${BUILDING_ROW_ID}:3-c`)
  })

  it('a failed run keeps its reason row and session while another video runs, until the next press', () => {
    const onOpenSession = vi.fn()
    const jobStatus = withRuns(run('2-b', 'running', 'b'), run('1-a', 'failed', 'a', { finishedAt: isoAgo(60_000) }))
    mount({ jobStatus, onOpenSession })
    expect(failedTexts()).toEqual(['Failed: 1-a broke'])
    expect(tids('project-home-building-row')).toHaveLength(1)
    click(tid('project-home-job-session', tid('project-home-build-failed')!))
    expect(onOpenSession).toHaveBeenCalledWith('epic-1-a')
    rerender({ jobStatus, lastLaunch: { ...WHITEBOARD_LAUNCH, at: Date.now() } })
    expect(failedTexts()).toEqual([])
  })

  it('shows at most the 3 newest failures, and none a later run of the same entry replaced', () => {
    const failed = (n: number, entryId: string | null = `e${n}`) => run(`${n}-f`, 'failed', entryId)
    mount({
      jobStatus: withRuns(run('9-again', 'queued', 'e8'), failed(8), run('7-done', 'done', 'e6'), failed(6), failed(5), failed(4, null), failed(3), failed(2)),
    })
    expect(failedTexts()).toEqual(['Failed: 5-f broke', 'Failed: 4-f broke', 'Failed: 3-f broke'])
  })

  it('an earlier done run does not hide a later failure of the same entry', () => {
    mount({ jobStatus: withRuns(run('5-f', 'failed', 'product-tour'), run('4-done', 'done', 'product-tour')) })
    expect(failedTexts()).toEqual(['Failed: 5-f broke'])
  })

  it('a status without runs still shows its one row', () => {
    mount({ jobStatus: status({ state: 'running', status: 'running' }) })
    expect(tids('project-home-building-row')).toHaveLength(1)
  })

  it('reloads the reviews when an older run changes state', async () => {
    const newest = run('2-b', 'queued', null)
    mount({ jobStatus: withRuns(newest, run('1-a', 'running', 'a')) })
    await settle()
    expect(reviewList).toHaveBeenCalledTimes(1)
    rerender({ jobStatus: withRuns(newest, run('1-a', 'done', 'a')) })
    await settle()
    expect(reviewList).toHaveBeenCalledTimes(2)
  })

  it('cuts a long session title to 80 characters', () => {
    const onLaunch = vi.fn()
    mount({ entries: [video('long', 'L'.repeat(200), HOUR)], onLaunch })
    click(tid('project-home-regenerate'))
    click(tid('studio-draft'))
    expect(onLaunch.mock.calls[0][3].sessionTitle).toBe(`Demo Video: ${'L'.repeat(68)}`)
  })

  it("Regenerate… of a reviewed video passes that entry's session", async () => {
    reviewList.mockResolvedValue([record('product-tour', '1-tour', ['Video kind: Feature'], { status: 'approved' })])
    const onLaunch = vi.fn()
    mount({ onLaunch })
    await settle()
    click(tid('project-home-regenerate'))
    await settle()
    click(tid('studio-draft'))
    expect(onLaunch.mock.calls[0][3]).toEqual(pressOpts('Product tour', 'epic-of-product-tour'))
  })

  it("a stale redraft of a just-drafted video reuses its session, though this pane never loaded its record", async () => {
    const onLaunch = vi.fn()
    mount({ onLaunch })
    await settle()
    click(tid('project-home-generate'))
    click(tid('studio-draft'))
    expect(onLaunch.mock.calls[0][3]).toEqual(pressOpts('Project demo'))
    const script = { contract: 'video-script/v1', claims: [], lines: [{ id: 'l1', text: 'Hi.', claimId: null, keystone: 'Hook', seconds: 1 }] }
    const drafted = record('fresh', '1-fresh', DEMO_LINES.split('\n'), {
      status: 'waiting',
      material: { entryId: 'fresh', text: JSON.stringify(script), images: [], savedAt: new Date().toISOString() },
    })
    drafted.dispatch!.dispatchedAt = new Date(Date.now() + 5).toISOString()
    reviewList.mockResolvedValue([drafted])
    rerender({ onLaunch, jobStatus: withRuns(run('1-fresh', 'done', 'fresh')) })
    await settle()
    click(document.querySelector<HTMLElement>('[data-testid="studio-stage"][data-stage="brief"]'))
    type(tid('studio-focus'), 'End on the install line')
    click(tid('studio-draft'))
    expect(onLaunch.mock.calls[1][1]).toContain('Replace entry: fresh')
    expect(onLaunch.mock.calls[1][3]).toEqual(expect.objectContaining({ epicId: 'epic-of-fresh' }))
  })
})

/** A launch whose answer the test gives later. */
function deferred() {
  let answer!: (started: boolean) => void
  const promise = new Promise<boolean>((resolve) => { answer = resolve })
  return { onLaunch: vi.fn(() => promise), answer: (started: boolean) => act(async () => { answer(started); await promise }) }
}

describe('VideosPane stores a launch only once it has started', () => {
  const FAILED = status({ state: 'failed', status: 'failed', reason: 'boom', finishedAt: isoAgo(60_000) })
  const TOOL: Macro = { ...DEMO, id: 'burrow-blog', label: 'Blog video', surface: 'project-video', projects: ['/proj'], prompt: 'Go.', job: { estimateMinutes: 10 } }

  /** Keeps launches per macro and the selection, as ProjectHome and ProjectPagesSection do. */
  function Host({ over, onLaunched, onSelect }: { over: Partial<VideosPaneProps>; onLaunched: (id: string, l: BuildLaunch) => void; onSelect: (id: string) => void }) {
    const [launches, setLaunches] = useState<Record<string, BuildLaunch>>({})
    const [selectedId, setSelectedId] = useState<string | null>('release-notes')
    return (
      <VideosPane
        {...props(over)}
        selectedId={selectedId}
        onSelect={(id) => { onSelect(id); setSelectedId(id) }}
        lastLaunch={launches['builtin-demo-video']}
        toolLaunches={launches}
        onLaunched={(id, l) => { onLaunched(id, l); setLaunches((all) => ({ ...all, [id]: l })) }}
      />
    )
  }
  function mountHost(over: Partial<VideosPaneProps>) {
    const onLaunched = vi.fn()
    const onSelect = vi.fn()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    act(() => root!.render(<Host over={over} onLaunched={onLaunched} onSelect={onSelect} />))
    return { onLaunched, onSelect }
  }
  const draft = () => {
    click(tid('project-home-generate'))
    click(tid('studio-draft'))
  }
  const closeStudio = () => { if (tid('studio-close')) click(tid('studio-close')) }

  it('a declined Draft script keeps the earlier failed row and the selection', async () => {
    const { onLaunch, answer } = deferred()
    const { onLaunched, onSelect } = mountHost({ onLaunch, jobStatus: FAILED })
    draft()
    expect(onLaunch).toHaveBeenCalledTimes(1)
    await answer(false)
    closeStudio()
    expect(onLaunched).not.toHaveBeenCalled()
    expect(onSelect).not.toHaveBeenCalled()
    expect(tid('project-home-build-failed')?.textContent).toContain('boom')
    expect(current()).toEqual([null, 'true', null])
  })

  it('a started Draft script is stored with the time of the press, then selects its row', async () => {
    const { onLaunch, answer } = deferred()
    const { onLaunched, onSelect } = mountHost({ onLaunch, jobStatus: FAILED })
    draft()
    const pressedBy = Date.now()
    expect(onLaunched).not.toHaveBeenCalled()
    expect(onSelect).not.toHaveBeenCalled()
    await new Promise((r) => setTimeout(r, 10))
    await answer(true)
    closeStudio()
    expect(onLaunched.mock.calls).toEqual([['builtin-demo-video', expect.objectContaining({ title: 'Project demo' })]])
    expect(onLaunched.mock.calls[0][1].at).toBeLessThanOrEqual(pressedBy)
    expect(onSelect.mock.calls).toEqual([[BUILDING_ROW_ID]])
    expect(tid('project-home-build-failed')).toBeNull()
  })

  it.each([false, true])('a tool press answered %s keeps or replaces its failed line', async (started) => {
    const { onLaunch, answer } = deferred()
    const { onLaunched, onSelect } = mountHost({ onLaunch, tools: [TOOL], toolJobStatus: { [TOOL.id]: { ...FAILED, macroId: TOOL.id } } })
    click(tid('video-tool-burrow-blog'))
    expect(onLaunched).not.toHaveBeenCalled()
    await answer(started)
    expect(onLaunched).toHaveBeenCalledTimes(started ? 1 : 0)
    expect(tid('video-tool-status-burrow-blog') === null).toBe(started)
    expect(onSelect).not.toHaveBeenCalled()
    expect(current()).toEqual([null, 'true', null])
  })

  it.each([false, true])("a tool entry's Regenerate answered %s is stored only when it started", async (started) => {
    reviewList.mockResolvedValue([
      { entryId: 'release-notes', status: 'approved', dispatch: { macroId: TOOL.id, epicId: 'epic-9', slug: 's', inputValues: {} } } as unknown as VideoReview,
    ])
    const { onLaunch, answer } = deferred()
    const { onLaunched } = mountHost({ onLaunch, tools: [TOOL] })
    await flush()
    click(tid('project-home-regenerate'))
    expect(onLaunch).toHaveBeenCalledTimes(1)
    expect(onLaunched).not.toHaveBeenCalled()
    await answer(started)
    expect(onLaunched.mock.calls).toEqual(started ? [[TOOL.id, expect.objectContaining({ replaceEntryId: 'release-notes' })]] : [])
  })

  it('an answer after a cwd change is stored through the press-time onLaunched and selects nothing', async () => {
    const { onLaunch, answer } = deferred()
    const [first, second, onSelect] = [vi.fn(), vi.fn(), vi.fn()]
    mount({ onLaunch, onLaunched: first, onSelect, selectedId: null })
    draft()
    rerender({ cwd: '/other', onLaunch, onLaunched: second, onSelect, selectedId: null })
    await answer(true)
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).not.toHaveBeenCalled()
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('an answer after the pane unmounted is stored and selects nothing', async () => {
    const { onLaunch, answer } = deferred()
    const [onLaunched, onSelect] = [vi.fn(), vi.fn()]
    mount({ onLaunch, onLaunched, onSelect, selectedId: null })
    draft()
    act(() => root!.render(null))
    await answer(true)
    expect(onLaunched).toHaveBeenCalledTimes(1)
    expect(onSelect).not.toHaveBeenCalled()
  })
})
