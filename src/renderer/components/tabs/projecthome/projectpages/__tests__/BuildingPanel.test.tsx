// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import {
  BuildFailedRow,
  BuildingPanel,
  failureShown,
  keepLaunch,
  launchFor,
  settledToast,
  useJobSettled,
  type BuildingPanelProps,
  type BuildLaunch,
} from '../BuildingPanel'
import type { MacroJobRun, MacroJobStatus } from '../../../../../../preload/api'

let container: HTMLDivElement | null = null
let root: Root | null = null

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  container = null
  root = null
})

function mount(node: React.ReactElement) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root!.render(node))
  return container
}
const rerender = (node: React.ReactElement) => act(() => root!.render(node))
const tid = (id: string, scope: ParentNode = document) => scope.querySelector<HTMLElement>(`[data-testid="${id}"]`)
const texts = (id: string, scope: ParentNode = document) =>
  Array.from(scope.querySelectorAll(`[data-testid="${id}"]`)).map((n) => n.textContent)
const isoAgo = (ms: number) => new Date(Date.now() - ms).toISOString()

const job = (over: Partial<MacroJobStatus> = {}): MacroJobStatus => ({
  macroId: 'builtin-demo-video',
  epicId: 'epic-1',
  slug: 'demo-video-build-1',
  state: 'queued',
  status: 'pending',
  reason: null,
  startedAt: null,
  finishedAt: null,
  ...over,
})

const run = (slug: string, state: MacroJobRun['state'], over: Partial<MacroJobRun> = {}): MacroJobRun => ({
  slug,
  epicId: `epic-${slug}`,
  entryId: null,
  state,
  status: state === 'done' ? 'completed' : state,
  reason: null,
  startedAt: null,
  finishedAt: null,
  ...over,
})

const VIDEO_LINES = [
  'Video kind: Project demo',
  'Video style: Animated whiteboard',
  'Video length: 60',
  'Character: on',
  'Draw the main process and renderer',
]
const PAGE_LINES = ['Page: Overview', 'Audience: Newcomers', 'Length: Standard', 'Read from: README & docs']

const PAGE_TEXT =
  "The sm agent is reading the project. It saves the page with one project_page_write call, and it shows up here when it's done — you can keep working meanwhile."
const videoText = (len: string) =>
  `The sm agent is writing ${len} animation. Before it’s saved it is checked for length, loudness and any network access.`

function panel(over: Partial<BuildingPanelProps> = {}) {
  return <BuildingPanel kind="video" title="How it works, on a whiteboard" lines={VIDEO_LINES} jobStatus={job()} {...over} />
}

describe('BuildingPanel', () => {
  it('queued: pulse + QUEUED, the serif title, the video explanation, a 4px bar, the sent lines and Waiting to start', () => {
    mount(panel({ onOpenSession: vi.fn() }))
    const el = tid('project-home-building')!
    expect(el.getAttribute('data-state')).toBe('queued')
    expect(tid('project-home-building-state', el)?.textContent).toBe('QUEUED')
    expect(tid('project-home-building-pulse', tid('project-home-building-state', el)!)).not.toBeNull()
    const title = tid('project-home-building-title', el)!
    expect(title.textContent).toBe('How it works, on a whiteboard')
    expect(title.className).toContain('font-serif')
    expect(tid('project-home-building-text', el)?.textContent).toBe(videoText('a one-minute'))
    const bar = tid('project-home-building-bar', el)!
    expect(bar.className).toContain('h-[4px]')
    expect(bar.getAttribute('role')).toBe('progressbar')
    const box = tid('project-home-building-lines', el)!
    expect(box.firstElementChild?.textContent).toBe('Sent to the builder')
    expect(texts('project-home-building-line', box)).toEqual(VIDEO_LINES)
    expect(tid('project-home-building-elapsed', el)?.textContent).toBe('Waiting to start')
  })

  it('running: BUILDING and Started <ago>; Open session calls onOpenSession with the job epic', () => {
    const onOpenSession = vi.fn()
    mount(panel({ jobStatus: job({ state: 'running', status: 'running', startedAt: isoAgo(60_000) }), onOpenSession }))
    const el = tid('project-home-building')!
    expect(el.getAttribute('data-state')).toBe('running')
    expect(tid('project-home-building-state', el)?.textContent).toBe('BUILDING')
    expect(tid('project-home-building-elapsed', el)?.textContent).toBe('Started 1m ago')
    const open = tid('project-home-building-session', el)!
    expect(open.textContent).toBe('Open session')
    act(() => open.click())
    expect(onOpenSession.mock.calls).toEqual([['epic-1']])
  })

  it('a 30-second video says so; a page uses the page builder explanation', () => {
    mount(panel({ lines: VIDEO_LINES.map((l) => (l === 'Video length: 60' ? 'Video length: 30' : l)) }))
    expect(tid('project-home-building-text')?.textContent).toBe(videoText('a 30-second'))
    rerender(<BuildingPanel kind="page" title="Overview" lines={PAGE_LINES} jobStatus={job({ macroId: 'builtin-project-home' })} />)
    expect(tid('project-home-building-text')?.textContent).toBe(PAGE_TEXT)
    expect(texts('project-home-building-line')).toEqual(PAGE_LINES)
  })

  it('without the sent lines (an app reload) omits the box; a video of unknown length gets no length word', () => {
    mount(panel({ title: 'Demo Video', lines: undefined }))
    expect(tid('project-home-building-title')?.textContent).toBe('Demo Video')
    expect(tid('project-home-building-lines')).toBeNull()
    expect(tid('project-home-building-text')?.textContent).toBe(videoText('an'))
    rerender(panel({ lines: [] }))
    expect(tid('project-home-building-lines')).toBeNull()
  })

  it('names the macro agent when given one', () => {
    mount(<BuildingPanel kind="page" title="FAQ" agentName="docs-builder" jobStatus={job()} />)
    expect(tid('project-home-building-text')?.textContent).toBe(PAGE_TEXT.replace('The sm agent', 'The docs-builder agent'))
  })

  it('shows no Open session without an Epic or a handler', () => {
    mount(panel({ jobStatus: job({ epicId: null }), onOpenSession: vi.fn() }))
    expect(tid('project-home-building-session')).toBeNull()
    expect(tid('project-home-building-elapsed')?.textContent).toBe('Waiting to start')
    rerender(panel({ onOpenSession: undefined }))
    expect(tid('project-home-building-session')).toBeNull()
  })
})

describe('failureShown', () => {
  const failed = (finishedAt: string | null, startedAt: string | null = null) =>
    job({ state: 'failed', status: 'failed', reason: 'boom', finishedAt, startedAt })
  const launch = (at: number): BuildLaunch => ({ title: 't', lines: [], at })

  it('shows only a failed job', () => {
    expect(failureShown(undefined, undefined)).toBe(false)
    expect(failureShown(job({ state: 'running' }), undefined)).toBe(false)
    expect(failureShown(job({ state: 'done' }), undefined)).toBe(false)
    expect(failureShown(failed(isoAgo(1000)), undefined)).toBe(true)
  })

  it('hides a failure once a later launch from this window supersedes it, never the launch that failed', () => {
    const finished = Date.now() - 10_000
    const f = failed(new Date(finished).toISOString())
    expect(failureShown(f, launch(finished - 60_000))).toBe(true)
    expect(failureShown(f, launch(finished + 1))).toBe(false)
    // No finish time: fall back to the start time, else keep showing it.
    expect(failureShown(failed(null, new Date(finished).toISOString()), launch(finished + 1))).toBe(false)
    expect(failureShown(failed(null, null), launch(Date.now()))).toBe(true)
  })
})

function Settled({ cwd, jobs, onSettled }: { cwd: string | null; jobs: Record<string, MacroJobStatus>; onSettled: (s: MacroJobStatus) => void }) {
  useJobSettled(cwd, jobs, onSettled)
  return null
}

describe('useJobSettled', () => {
  const page = (state: MacroJobStatus['state'], slug = 'project-home-build-a') => ({
    'builtin-project-home': job({ macroId: 'builtin-project-home', slug, state }),
  })

  it('reports a job once when it goes from queued / running to done — never on first sight or for an unchanged snapshot', () => {
    const seen: string[] = []
    const on = (s: MacroJobStatus) => seen.push(`${s.macroId} ${s.slug} ${s.state}`)
    mount(<Settled cwd="/proj" jobs={page('done', 'project-home-build-old')} onSettled={on} />)
    rerender(<Settled cwd="/proj" jobs={page('queued')} onSettled={on} />)
    rerender(<Settled cwd="/proj" jobs={page('running')} onSettled={on} />)
    expect(seen).toEqual([])
    rerender(<Settled cwd="/proj" jobs={page('done')} onSettled={on} />)
    // A fresh snapshot object of the same finished job, and a re-render with a new callback.
    rerender(<Settled cwd="/proj" jobs={page('done')} onSettled={on} />)
    rerender(<Settled cwd="/proj" jobs={page('done')} onSettled={(s) => on(s)} />)
    expect(seen).toEqual(['builtin-project-home project-home-build-a done'])
  })

  it('reports a failure, and a job that finished straight from queued', () => {
    const seen: string[] = []
    const on = (s: MacroJobStatus) => seen.push(`${s.macroId} ${s.state}`)
    mount(<Settled cwd="/proj" jobs={{ ...page('running'), 'builtin-demo-video': job({ state: 'queued' }) }} onSettled={on} />)
    rerender(<Settled cwd="/proj" jobs={{ ...page('failed'), 'builtin-demo-video': job({ state: 'done' }) }} onSettled={on} />)
    expect(seen).toEqual(['builtin-project-home failed', 'builtin-demo-video done'])
  })

  it('never reports across a project switch or a different job', () => {
    const seen: string[] = []
    const on = (s: MacroJobStatus) => seen.push(s.state)
    mount(<Settled cwd="/a" jobs={page('running', 'same')} onSettled={on} />)
    rerender(<Settled cwd="/b" jobs={page('done', 'same')} onSettled={on} />)
    rerender(<Settled cwd="/b" jobs={page('running', 'b-1')} onSettled={on} />)
    rerender(<Settled cwd="/b" jobs={page('done', 'b-2')} onSettled={on} />)
    expect(seen).toEqual([])
  })

  const videos = (...runs: MacroJobRun[]) => ({ 'builtin-demo-video': job({ slug: runs[0].slug, state: runs[0].state, runs }) })

  it('reports each of two builds that finish in different snapshots, once, as its own run', () => {
    const on = vi.fn()
    mount(<Settled cwd="/proj" jobs={videos(run('b', 'queued'), run('a', 'running'), run('old', 'done'))} onSettled={on} />)
    // `a` ends while the newest job `b` still runs.
    rerender(<Settled cwd="/proj" jobs={videos(run('b', 'running'), run('a', 'done', { entryId: 'vid-a' }), run('old', 'done'))} onSettled={on} />)
    expect(on.mock.calls).toEqual([[{ macroId: 'builtin-demo-video', ...run('a', 'done', { entryId: 'vid-a' }) }]])
    rerender(<Settled cwd="/proj" jobs={videos(run('b', 'failed'), run('a', 'done', { entryId: 'vid-a' }))} onSettled={on} />)
    rerender(<Settled cwd="/proj" jobs={videos(run('b', 'failed'), run('a', 'done', { entryId: 'vid-a' }))} onSettled={on} />)
    expect(on.mock.calls.map(([s]) => `${s.slug} ${s.state}`)).toEqual(['a done', 'b failed'])
  })

  it('reports both of two builds that finish in the same snapshot', () => {
    const on = vi.fn()
    mount(<Settled cwd="/proj" jobs={videos(run('b', 'queued'), run('a', 'running'))} onSettled={on} />)
    rerender(<Settled cwd="/proj" jobs={videos(run('b', 'done'), run('a', 'done'))} onSettled={on} />)
    expect(on.mock.calls.map(([s]) => s.slug)).toEqual(['b', 'a'])
  })

  it('never reports runs on first sight or across a project switch', () => {
    const on = vi.fn()
    mount(<Settled cwd="/a" jobs={videos(run('a', 'running'))} onSettled={on} />)
    rerender(<Settled cwd="/b" jobs={videos(run('a', 'done'))} onSettled={on} />)
    rerender(<Settled cwd="/b" jobs={videos(run('new', 'done'), run('a', 'done'))} onSettled={on} />)
    expect(on).not.toHaveBeenCalled()
  })

  const draft = (autoApproves: boolean, over: Partial<MacroJobRun> = {}) =>
    videos(run('a', 'done', { entryId: 'vid-a', status: 'awaiting_review', autoApproves, ...over }))

  it('reports a waiting draft once when the app stops approving it itself, and the toast then asks for an OK', () => {
    const on = vi.fn()
    mount(<Settled cwd="/proj" jobs={draft(true)} onSettled={on} />)
    rerender(<Settled cwd="/proj" jobs={draft(true)} onSettled={on} />)
    expect(on).not.toHaveBeenCalled()
    rerender(<Settled cwd="/proj" jobs={draft(false)} onSettled={on} />)
    rerender(<Settled cwd="/proj" jobs={draft(false)} onSettled={on} />)
    expect(on).toHaveBeenCalledTimes(1)
    const status: MacroJobStatus = on.mock.calls[0][0]
    expect(status.slug).toBe('a')
    expect(settledToast({ status, runs: draft(false)['builtin-demo-video'].runs, launch: undefined, label: 'Demo Video', savedTitle: undefined }))
      .toBe('Demo Video: waiting for your OK in Project Home ▸ Video')
  })

  it.each([
    ['a first sighting', {}, draft(false), '/proj'],
    ['a project switch', draft(true), draft(false), '/other'],
    ['another run', draft(true), draft(false, { slug: 'b' }), '/proj'],
    ['a run that leaves awaiting_review', draft(true), draft(false, { status: 'completed', autoApproves: undefined }), '/proj'],
    ['false to true', draft(false), draft(true), '/proj'],
  ])('reports nothing for %s', (_name, before, after, cwd) => {
    const on = vi.fn()
    mount(<Settled cwd="/proj" jobs={before} onSettled={on} />)
    rerender(<Settled cwd={cwd} jobs={after} onSettled={on} />)
    expect(on).not.toHaveBeenCalled()
  })
})

describe('keepLaunch', () => {
  it('keeps a launch while any run of the macro is queued or running', () => {
    expect(keepLaunch(job({ state: 'done', runs: [run('b', 'done'), run('a', 'queued')] }))).toBe(true)
    expect(keepLaunch(job({ state: 'done', runs: [run('b', 'done'), run('a', 'running')] }))).toBe(true)
    expect(keepLaunch(job({ state: 'done', runs: [run('b', 'done'), run('a', 'failed')] }))).toBe(false)
  })

  it('goes by the macro state without runs, and drops it with no job at all', () => {
    expect(keepLaunch(job({ state: 'running' }))).toBe(true)
    expect(keepLaunch(job({ state: 'done' }))).toBe(false)
    expect(keepLaunch(undefined)).toBe(false)
  })
})

describe('launchFor', () => {
  it('leaves out a launch pressed after the run ended, and keeps it otherwise', () => {
    const launch: BuildLaunch = { title: 't', lines: [], at: Date.parse('2026-12-24T12:00:00Z') }
    expect(launchFor(job({ state: 'done', finishedAt: '2026-12-24T11:59:00Z' }), launch)).toBeUndefined()
    expect(launchFor(job({ state: 'done', finishedAt: '2026-12-24T12:01:00Z' }), launch)).toBe(launch)
    expect(launchFor(job({ state: 'done' }), launch)).toBe(launch)
  })
})

describe('settledToast', () => {
  const T = Date.parse('2026-12-24T12:00:00Z')
  const at = (ms: number) => new Date(T + ms).toISOString()
  const launch: BuildLaunch = { title: 'Launch title', lines: [], at: T }
  const settled = (r: MacroJobRun): MacroJobStatus => ({ macroId: 'builtin-demo-video', ...r })
  const text = (r: MacroJobRun, runs: MacroJobRun[] | undefined, over: { launch?: BuildLaunch; savedTitle?: string } = { launch }) =>
    settledToast({ status: settled(r), runs, label: 'Demo Video', launch: over.launch, savedTitle: over.savedTitle })

  it('names the saved video first, then the launch title, then the macro label', () => {
    const a = run('a', 'done', { entryId: 'vid-a', finishedAt: at(5) })
    expect(text(a, [a], { launch, savedTitle: 'Saved title' })).toBe('“Saved title” is ready')
    expect(text(a, [a])).toBe('“Launch title” is ready')
    expect(text(a, undefined)).toBe('“Launch title” is ready')
    expect(text(a, [a], {})).toBe('“Demo Video” is ready')
  })

  it('uses the macro label, never the one launch title, when several videos are in play', () => {
    const a = run('a', 'done', { entryId: 'vid-a', finishedAt: at(5) })
    expect(text(a, [run('b', 'running', { entryId: 'vid-b' }), a])).toBe('“Demo Video” is ready')
    // Both ended since the launch: in one snapshot or in two, the title could be either one's.
    const b = run('b', 'done', { entryId: 'vid-b', finishedAt: at(3) })
    expect(text(a, [a, b])).toBe('“Demo Video” is ready')
    expect(text(b, [a, b])).toBe('“Demo Video” is ready')
    // A video that ended before the launch is not in play.
    expect(text(a, [a, run('old', 'done', { entryId: 'vid-old', finishedAt: at(-5) })])).toBe('“Launch title” is ready')
  })

  it('says a review run waits for your OK, never that it is ready', () => {
    const r = run('a', 'done', { entryId: 'vid-a', status: 'awaiting_review', finishedAt: at(5) })
    expect(text(r, [r], { savedTitle: 'Saved title' })).toBe('Saved title: waiting for your OK in Project Home ▸ Video')
    expect(text(r, [r], {})).toBe('Demo Video: waiting for your OK in Project Home ▸ Video')
  })

  it('asks for no OK when the draft approves itself', () => {
    const r = run('a', 'done', { entryId: 'vid-a', status: 'awaiting_review', finishedAt: at(5) })
    expect(text({ ...r, autoApproves: true }, [r], { savedTitle: 'Saved title' })).toBeNull()
    expect(text({ ...r, autoApproves: false }, [r], {})).toBe('Demo Video: waiting for your OK in Project Home ▸ Video')
  })

  it('stays quiet for a review run whose entry already has its final run queued or running', () => {
    const r = run('a-review', 'done', { entryId: 'vid-a', finishedAt: at(5) })
    expect(text(r, [run('a-final', 'queued', { entryId: 'vid-a' }), r])).toBeNull()
    expect(text(r, [run('a-final', 'running', { entryId: 'vid-a' }), r])).toBeNull()
    // Another entry's run, or runs with no entry, never silence it.
    expect(text(r, [run('b', 'queued', { entryId: 'vid-b' }), r])).not.toBeNull()
    expect(text(run('x', 'done'), [run('y', 'queued'), run('x', 'done')])).not.toBeNull()
  })

  it('says nothing for a cancelled draft, neither ready nor waiting', () => {
    const r = run('a', 'done', { entryId: 'vid-a', status: 'cancelled', finishedAt: at(5) })
    expect(text(r, [r], { launch, savedTitle: 'Saved title' })).toBeNull()
    expect(text(r, undefined)).toBeNull()
  })

  it('says nothing for a failed run', () => {
    expect(text(run('a', 'failed'), [run('a', 'failed')])).toBeNull()
  })
})

describe('BuildFailedRow', () => {
  const failed = job({ state: 'failed', status: 'failed', reason: 'boom' })

  it('starts with the title when it gets one', () => {
    mount(<BuildFailedRow status={failed} title="Product tour" onOpenSession={vi.fn()} />)
    expect(tid('project-home-build-failed')?.textContent).toBe('Product tourFailed: boomOpen session')
  })

  it('without a title shows only the reason line', () => {
    mount(<BuildFailedRow status={failed} onOpenSession={vi.fn()} />)
    expect(tid('project-home-build-failed-title')).toBeNull()
    expect(tid('project-home-build-failed')?.textContent).toBe('Failed: boomOpen session')
    expect(tid('project-home-build-failed')?.children).toHaveLength(1)
  })
})
