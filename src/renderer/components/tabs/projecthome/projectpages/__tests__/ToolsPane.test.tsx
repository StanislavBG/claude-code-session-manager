// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { ToolsPane } from '../ToolsPane'
import { useToast } from '../../../../../state/toast'
import { usePromptSessions } from '../../../../../state/promptSessions'
import { useMdFixNotes } from '../../../../../state/mdFixNotes'
import { useChat } from '../../../../../state/chat'
import { useScheduleState } from '../../../../../state/scheduleState'
import { __resetScheduledPrdsForTests } from '../../../../../lib/useScheduledPrds'
import { localDate } from '../MdLastReview'
import type { AgentPersona, Macro, MdCensus, MdDoc, MdDocRole, MdNetwork, MdNetworkResult, MdReviewRecord, MdReviewResult } from '../../../../../../preload/api'

const CWD = '/p/alpha'

const persona = (name: string, tags: string[]): AgentPersona => ({
  name, description: null, tools: [], model: null, effort: null, color: null, tags: tags as AgentPersona['tags'],
  projects: [], action: null, actionLabel: null, path: '', body: '', shadowedIn: [],
})

function macro(over: Partial<Macro> = {}): Macro {
  return {
    id: 'm',
    label: 'M',
    agentName: 'sm',
    tag: 'discussion',
    prompt: 'Go.',
    projects: ['*'],
    surface: 'project-home',
    createdAt: '',
    updatedAt: '',
    ...over,
  }
}

const REVIEW = macro({
  id: 'builtin-review-md-network',
  label: 'Review MD network',
  builtin: true,
  prompt: 'Review. Scope: {{scope}}. Mode: {{mode}}.',
  inputs: [
    { name: 'scope', label: 'Scope', default: 'the whole project', required: true },
    { name: 'mode', label: 'Mode', options: ['Full review', 'Drift check'], default: 'Full review', required: true },
  ],
})
const FIX = macro({ id: 'builtin-fix-md-network', label: 'Fix MD network', builtin: true, tag: 'bug', prompt: 'Fix.' })
const HOME = macro({ id: 'builtin-project-home', label: 'Project Home', builtin: true, agentName: 'project-home-builder', tag: 'project-home-builder' })
const DEMO = macro({ id: 'builtin-demo-video', label: 'Demo Video', builtin: true, agentName: 'demo-video-builder', tag: 'project-home-builder' })
const SWEEP = macro({ id: 'sweep', label: 'Sweep', agentName: 'dev-lead', tag: 'bug' })
const ASK = macro({
  id: 'ask',
  label: 'Ask',
  tag: 'feature',
  prompt: 'Do {{topic}}',
  inputs: [{ name: 'topic', label: 'Topic', required: false }],
})
const MATRIX_TOOL = macro({ id: 'builtin-competitor-matrix', label: 'Competitor matrix', builtin: true })
const SESSIONS_ONLY = macro({ id: 'sessions-only', label: 'Elsewhere', surface: 'sessions' })

function mdDoc(path: string, role: MdDocRole, depth: number | null): MdDoc {
  return {
    path, role, depth, lines: 10, bytes: 200, lastCommitMs: null, commits: 1, linkedFrom: depth === null ? 0 : 1,
    codeRefs: 0, codeRefFiles: [], deadRefs: [], ambiguousRefs: [], changedSince: [], collection: null,
  }
}

/** A minimal census over the fixture's docs: 60 tracked, 58 in the network, 2 unlinked, no records. */
function census(counts: Partial<MdCensus['counts']> = {}): MdCensus {
  return {
    docs: [mdDoc('CLAUDE.md', 'map', 0), mdDoc('src/CLAUDE.md', 'scoped', 1), mdDoc('plugins/CLAUDE.md', 'scoped', 1), mdDoc('notes/a.md', 'doc', null)],
    collections: [],
    counts: { tracked: 60, network: 58, records: 0, unlinked: 2, byRole: { map: 1, scoped: 2, agent: 0, record: 0, doc: 57 }, ...counts },
    gitWindow: { commits: 0, oldestMs: null },
    warnings: [],
  }
}

/** A scan of 58 docs / 20 links with three findings (two broken links, one orphan group). */
const NET: MdNetwork = {
  ok: true,
  root: 'CLAUDE.md',
  nodes: [
    { id: 'CLAUDE.md', path: 'CLAUDE.md', depth: 0, type: 'hub', linksOut: 2, linkedFrom: 0 },
    { id: 'src/CLAUDE.md', path: 'src/CLAUDE.md', depth: 1, type: 'owner', linksOut: 1, linkedFrom: 1 },
    { id: 'plugins/CLAUDE.md', path: 'plugins/CLAUDE.md', depth: 1, type: 'owner', linksOut: 0, linkedFrom: 1 },
  ],
  edges: [
    { from: 'CLAUDE.md', to: 'src/CLAUDE.md' },
    { from: 'CLAUDE.md', to: 'plugins/CLAUDE.md' },
    { from: 'src/CLAUDE.md', to: 'src/gone.md', broken: true },
  ],
  findings: [
    { type: 'broken-link', file: 'src/CLAUDE.md', line: 4, target: 'gone.md', to: 'src/gone.md', where: 'src/CLAUDE.md:4 → gone.md', detail: 'The link target doesn’t exist.' },
    { type: 'broken-link', file: 'src/CLAUDE.md', line: 9, target: 'gone.md', to: 'src/gone.md', where: 'src/CLAUDE.md:9 → gone.md', detail: 'The link target doesn’t exist.' },
    { type: 'orphan', where: 'notes/', count: 1, paths: ['notes/a.md'], detail: 'No link path from CLAUDE.md reaches this doc, so agents starting there never find it.' },
  ],
  docs: 58,
  links: 20,
  scopes: ['src/', 'plugins/'],
  census: census(),
}
const NOTE = 'A review reports first and changes no files until you approve. Fix starts a session that makes the change.'
const INFO = `60 tracked docs · 58 in the network · 2 unlinked · 20 links · 3 findings. ${NOTE}`

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const save = vi.fn()
const listPersonas = vi.fn()
const mdNetwork = vi.fn<(payload: { cwd: string }) => Promise<MdNetworkResult>>()
/** The scan payload for `cwd` with no folder overrides. */
const scanOf = (cwd: string) => ({ cwd })
/** In-memory ui-prefs files, by path (window.api.config). */
let prefsFiles: Record<string, unknown> = {}
const readJson = vi.fn()
const writeJson = vi.fn()
const PREFS = `${CWD}/session-manager-operations/ui-prefs/prefs.json`
const matrix = vi.fn()
const mdReview = vi.fn<(payload: { cwd: string; epicIds?: string[] }) => Promise<MdReviewResult>>()
const open = vi.fn()
const read = vi.fn()
const listPrds = vi.fn()

beforeEach(() => {
  save.mockReset()
  save.mockResolvedValue({})
  listPersonas.mockReset()
  listPersonas.mockResolvedValue([persona('sm', ['discussion', 'feature'])])
  // Tests that are not about the link map keep the scan pending (no late state updates).
  mdNetwork.mockReset()
  mdNetwork.mockReturnValue(new Promise<MdNetworkResult>(() => {}))
  open.mockReset()
  open.mockResolvedValue({ ok: true })
  read.mockReset()
  read.mockResolvedValue({ ok: true, text: '# Doc', size: 5 })
  matrix.mockReset()
  matrix.mockReturnValue(new Promise(() => {}))
  mdReview.mockReset()
  mdReview.mockReturnValue(new Promise<MdReviewResult>(() => {}))
  usePromptSessions.setState({ sessions: {}, events: {} })
  useMdFixNotes.setState({ notes: {} })
  useChat.setState({ chats: {} })
  useScheduleState.setState({ snapshot: null, loaded: false })
  __resetScheduledPrdsForTests()
  listPrds.mockReset()
  listPrds.mockResolvedValue([])
  useToast.setState({ toasts: [], history: [], unreadCount: 0 })
  prefsFiles = {}
  readJson.mockReset()
  readJson.mockImplementation(async (path: string) => (path in prefsFiles ? { exists: true, data: prefsFiles[path] } : { exists: false }))
  writeJson.mockReset()
  writeJson.mockImplementation(async (path: string, data: unknown) => {
    prefsFiles[path] = data
  })
  ;(window as unknown as { api: unknown }).api = {
    config: { readJson, writeJson },
    macros: { save },
    agents: { listPersonas, onChanged: () => () => {} },
    projectPages: { mdNetwork, matrix, mdReview },
    shell: { open },
    files: { read },
    schedule: { listPrds },
  }
})

let container: HTMLDivElement | null = null
let root: Root | null = null

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  container = null
  root = null
})

type Props = React.ComponentProps<typeof ToolsPane>

/** Mounts once, then re-renders the same root (as ProjectPagesSection does when the macro list refreshes). */
function render(over: Partial<Props> = {}) {
  const props: Props = { cwd: CWD, macros: [REVIEW, SWEEP], launching: null, onLaunch: vi.fn(), ...over }
  if (!root) {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  }
  act(() => root!.render(<ToolsPane {...props} />))
  return props
}

const flush = () => act(async () => { await Promise.resolve() })
/** Lets every pending promise (the mdNetwork scan) settle inside act. */
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })
const q = (id: string) => container!.querySelector(`[data-testid="${id}"]`) as HTMLElement | null
const rows = () => Array.from(container!.querySelectorAll('[data-testid="project-home-tool"]')) as HTMLButtonElement[]
const rowIds = () => rows().map((r) => r.getAttribute('data-macro-id'))
const row = (id: string) => container!.querySelector(`[data-testid="project-home-tool"][data-macro-id="${id}"]`) as HTMLButtonElement
const selectedIds = () => rows().filter((r) => r.getAttribute('aria-current') === 'true').map((r) => r.getAttribute('data-macro-id'))
const modeButtons = () => Array.from(container!.querySelectorAll('[data-testid="project-home-review-mode"]')) as HTMLButtonElement[]
const pressedMode = () => modeButtons().filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.textContent)

function setSelect(sel: HTMLSelectElement, v: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(sel, v)
    sel.dispatchEvent(new Event('change', { bubbles: true }))
  })
}
function setText(el: HTMLInputElement | HTMLTextAreaElement, v: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  act(() => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, v)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('ToolsPane list', () => {
  it('lists Review MD network first, then the other project-home macros, without the two library builtins', () => {
    render({ macros: [ASK, HOME, SWEEP, REVIEW, DEMO, SESSIONS_ONLY] })
    expect(rowIds()).toEqual(['builtin-review-md-network', 'ask', 'sweep'])
    const header = q('project-home-tools-header')!
    expect(header.textContent?.startsWith('TOOLS')).toBe(true)
    expect(q('project-home-tools-count')!.textContent).toBe('3')
    expect(q('project-home-tools-footnote')!.textContent).toBe('Every Project Home tool shows up here in every project. What it generates stays with each project.')
    expect(q('project-home-add-tool')!.textContent).toContain('Add a tool')
  })

  it("never lists a 'project-video' macro, with the built-in rows and footnote unchanged", () => {
    const VIDEO_TOOL = macro({ id: 'video-tool', label: 'Shorts', surface: 'project-video', projects: ['/p/alpha'], job: { estimateMinutes: 10 } })
    render({ macros: [REVIEW, VIDEO_TOOL, MATRIX_TOOL, HOME, DEMO] })
    expect(rowIds()).toEqual(['builtin-review-md-network', 'builtin-competitor-matrix'])
    expect(q('project-home-tools-count')!.textContent).toBe('2')
    expect(q('project-home-tools')!.textContent).not.toContain('Shorts')
    expect(q('project-home-tools-footnote')!.textContent).toBe('Every Project Home tool shows up here in every project. What it generates stays with each project.')
  })

  it('shows each row with its label and agent', () => {
    render({ macros: [REVIEW, SWEEP] })
    expect(row('sweep').textContent).toContain('Sweep')
    expect(row('sweep').textContent).toContain('dev-lead')
    expect(row(REVIEW.id).textContent).toContain('Review MD network')
  })

  it('selects the first row by default and switches the content on click', () => {
    render({ macros: [REVIEW, SWEEP] })
    expect(selectedIds()).toEqual([REVIEW.id])
    expect(q('project-home-tool-title')!.textContent).toBe('Review MD network')
    act(() => row('sweep').click())
    expect(selectedIds()).toEqual(['sweep'])
    expect(q('project-home-tool-title')!.textContent).toBe('Sweep')
    expect(q('project-home-run-review')).toBeNull()
  })

  it('keeps the selection while its macro stays in a refreshed list, else falls back to the first row', () => {
    render({ macros: [REVIEW, SWEEP] })
    act(() => row('sweep').click())
    render({ macros: [REVIEW, ASK, { ...SWEEP }] })
    expect(selectedIds()).toEqual(['sweep'])
    render({ macros: [REVIEW, ASK] })
    expect(selectedIds()).toEqual([REVIEW.id])
  })

  it('with no tools shows a zero count, Add a tool, the footnote and an empty content pane', () => {
    render({ macros: [HOME, DEMO] })
    expect(rowIds()).toEqual([])
    expect(q('project-home-tools-count')!.textContent).toBe('0')
    expect(q('project-home-add-tool')).not.toBeNull()
    expect(q('project-home-tools-footnote')).not.toBeNull()
    expect(q('project-home-tools-empty')).not.toBeNull()
  })
})

describe('ToolsPane Competitor matrix', () => {
  it('renders CompetitorMatrixView for the competitor matrix tool with cwd, job status and launch wiring', () => {
    const onLaunch = vi.fn()
    const job = { macroId: MATRIX_TOOL.id, epicId: 'e', slug: 's', state: 'running' as const, status: 'running', reason: null, startedAt: null, finishedAt: null }
    render({ macros: [REVIEW, MATRIX_TOOL, SWEEP], onLaunch, jobStatus: { [MATRIX_TOOL.id]: job }, onOpenSession: vi.fn() })
    expect(q('competitor-matrix')).toBeNull()
    act(() => row(MATRIX_TOOL.id).click())
    expect(q('competitor-matrix')).not.toBeNull()
    expect(q('competitor-matrix')!.getAttribute('data-has-session-handler')).toBe('true')
    expect(matrix.mock.calls).toEqual([[{ cwd: CWD }]])
    expect(q('competitor-matrix-status')!.textContent).toContain('Researching…')
    expect((q('competitor-matrix-run') as HTMLButtonElement).disabled).toBe(true)
    expect(q('project-home-run-tool')).toBeNull()
    expect(q('project-home-run-review')).toBeNull()
  })
})

describe('ToolsPane generic tool', () => {
  it('shows the title bar (label, mono "<agent> · <tag>") and Run calls onLaunch(macro) only', () => {
    const onLaunch = vi.fn()
    render({ macros: [SWEEP], onLaunch })
    expect(q('project-home-tool-title')!.textContent).toBe('Sweep')
    expect(q('project-home-tool-sub')!.textContent).toBe('dev-lead · bug')
    expect(q('project-home-tool-sub')!.className).toContain('font-mono')
    expect(q('macro-inputs-form')).toBeNull()
    act(() => q('project-home-run-tool')!.click())
    expect(onLaunch.mock.calls).toEqual([[SWEEP]])
  })

  it('a tool with inputs shows MacroInputsForm (no Run); submit launches with the values', () => {
    const onLaunch = vi.fn()
    render({ macros: [ASK], onLaunch })
    expect(q('macro-inputs-form')).not.toBeNull()
    expect(q('project-home-run-tool')).toBeNull()
    setText(q('macro-input-topic') as HTMLInputElement, 'cats')
    act(() => q('macro-inputs-start')!.click())
    expect(onLaunch.mock.calls).toEqual([[ASK, undefined, { topic: 'cats' }]])
  })

  it('Cancel on the inputs form resets it to the defaults without launching', () => {
    const onLaunch = vi.fn()
    render({ macros: [ASK], onLaunch })
    setText(q('macro-input-topic') as HTMLInputElement, 'cats')
    act(() => q('macro-inputs-cancel')!.click())
    expect((q('macro-input-topic') as HTMLInputElement).value).toBe('')
    expect(q('macro-inputs-form')).not.toBeNull()
    expect(onLaunch).not.toHaveBeenCalled()
  })

  it('Run is disabled while any macro launches and reads Starting… for its own', () => {
    render({ macros: [SWEEP], launching: 'other' })
    const run = q('project-home-run-tool') as HTMLButtonElement
    expect(run.disabled).toBe(true)
    expect(run.textContent).toContain('Run')
    render({ macros: [SWEEP], launching: 'sweep' })
    expect((q('project-home-run-tool') as HTMLButtonElement).textContent).toContain('Starting…')
  })
})

describe('ToolsPane Review MD network', () => {
  it('shows the title bar, Scope select (default + scanned scopes), Mode from the input, and the description', async () => {
    mdNetwork.mockResolvedValue(NET)
    render({ macros: [REVIEW, SWEEP] })
    expect(q('project-home-tool-title')!.textContent).toBe('Review MD network')
    expect(q('project-home-tool-sub')!.textContent).toBe('built-in macro · sm')
    expect(Array.from((q('project-home-review-scope') as HTMLSelectElement).options).map((o) => o.value)).toEqual(['the whole project'])
    await settle()
    expect(q('project-home-tool-sub')!.textContent).toBe('built-in macro · sm · 3 findings')
    const scope = q('project-home-review-scope') as HTMLSelectElement
    expect(Array.from(scope.options).map((o) => o.value)).toEqual(['the whole project', 'src/', 'plugins/'])
    expect(scope.value).toBe('the whole project')
    expect(modeButtons().map((b) => b.textContent)).toEqual(['Full review', 'Drift check'])
    expect(pressedMode()).toEqual(['Full review'])
    expect(q('project-home-review-description')!.textContent).toBe(
      'Maps CLAUDE.md and every doc it leads to, so agents start from one short entry map and find each fact in exactly one place — with nothing stale.',
    )
    expect(q('macro-inputs-form')).toBeNull()
  })

  it('Run review launches with the default scope and mode', () => {
    const onLaunch = vi.fn()
    render({ macros: [REVIEW], onLaunch })
    act(() => q('project-home-run-review')!.click())
    expect(onLaunch.mock.calls).toEqual([[REVIEW, undefined, { scope: 'the whole project', mode: 'Full review' }]])
  })

  it('Run review sends the picked scope and mode', async () => {
    mdNetwork.mockResolvedValue(NET)
    const onLaunch = vi.fn()
    render({ macros: [REVIEW], onLaunch })
    await settle()
    setSelect(q('project-home-review-scope') as HTMLSelectElement, 'src/')
    act(() => modeButtons().find((b) => b.textContent === 'Drift check')!.click())
    expect(pressedMode()).toEqual(['Drift check'])
    act(() => q('project-home-run-review')!.click())
    expect(onLaunch.mock.calls).toEqual([[REVIEW, undefined, { scope: 'src/', mode: 'Drift check' }]])
  })

  it('reads the scope default and mode options/default from the live macro, never a fixed list', () => {
    const live = macro({
      ...REVIEW,
      inputs: [
        { name: 'scope', label: 'Scope', default: 'docs only', required: true },
        { name: 'mode', label: 'Mode', options: ['Quick', 'Deep', 'Audit'], default: 'Deep', required: true },
      ],
    })
    const onLaunch = vi.fn()
    render({ macros: [live], onLaunch })
    expect(Array.from((q('project-home-review-scope') as HTMLSelectElement).options).map((o) => o.value)).toEqual(['docs only'])
    expect(modeButtons().map((b) => b.textContent)).toEqual(['Quick', 'Deep', 'Audit'])
    expect(pressedMode()).toEqual(['Deep'])
    act(() => q('project-home-run-review')!.click())
    expect(onLaunch.mock.calls).toEqual([[live, undefined, { scope: 'docs only', mode: 'Deep' }]])
  })

  it('a scope that a refreshed scan no longer lists falls back to the default', async () => {
    mdNetwork.mockResolvedValueOnce({ ...NET, scopes: ['src/'] }).mockResolvedValueOnce({ ...NET, scopes: ['plugins/'] })
    render({ macros: [REVIEW] })
    await settle()
    setSelect(q('project-home-review-scope') as HTMLSelectElement, 'src/')
    expect((q('project-home-review-scope') as HTMLSelectElement).value).toBe('src/')
    act(() => q('project-home-review-refresh')!.click())
    await settle()
    expect(Array.from((q('project-home-review-scope') as HTMLSelectElement).options).map((o) => o.value)).toEqual([
      'the whole project',
      'plugins/',
    ])
    expect((q('project-home-review-scope') as HTMLSelectElement).value).toBe('the whole project')
  })

  it('Run review is disabled while any macro launches and reads Starting… for its own', () => {
    render({ macros: [REVIEW], launching: 'sweep' })
    const run = q('project-home-run-review') as HTMLButtonElement
    expect(run.disabled).toBe(true)
    expect(run.textContent).toContain('Run review')
    render({ macros: [REVIEW], launching: REVIEW.id })
    expect((q('project-home-run-review') as HTMLButtonElement).textContent).toContain('Starting…')
  })
})

describe('ToolsPane Review MD network link map', () => {
  const infoText = () => q('project-home-review-info-text')!.textContent
  const toasts = () => useToast.getState().toasts.map((t) => [t.kind, t.message])
  const meta = (id: string) => row(id).querySelector('[data-testid="project-home-tool-meta"]')!.textContent

  it('scans mdNetwork({ cwd }) once when the view mounts, shows Scanning docs… until it lands, then the strip and both cards', async () => {
    const scan = deferred<MdNetworkResult>()
    mdNetwork.mockReturnValue(scan.promise)
    render({ macros: [REVIEW, SWEEP] })
    expect(infoText()).toBe('Scanning docs…')
    // The scan starts on mount and sends only the cwd.
    expect(mdNetwork.mock.calls).toEqual([[scanOf(CWD)]])
    await settle()
    expect(mdNetwork.mock.calls).toEqual([[scanOf(CWD)]])
    expect(infoText()).toBe('Scanning docs…')
    expect(q('md-link-map-svg')).toBeNull()
    expect(q('md-fix-list')).toBeNull()
    render({ macros: [REVIEW, { ...SWEEP }] })
    expect(mdNetwork).toHaveBeenCalledTimes(1)
    await act(async () => { scan.resolve(NET) })
    expect(infoText()).toBe(INFO)
    expect(q('md-link-map-svg')).not.toBeNull()
    expect(q('md-fix-list')!.querySelectorAll('[data-testid="md-fix-row"]')).toHaveLength(3)
  })

  it('shows "<n> findings" on the Review row and reports the count through onFindingsCount', async () => {
    mdNetwork.mockResolvedValue(NET)
    const onFindingsCount = vi.fn()
    render({ macros: [REVIEW, SWEEP], onFindingsCount })
    expect(meta(REVIEW.id)).toBe('sm')
    await settle()
    expect(meta(REVIEW.id)).toBe('3 findings')
    expect(meta('sweep')).toBe('dev-lead')
    expect(onFindingsCount.mock.calls).toEqual([[CWD, 3]])
  })

  it('counts fix-list rows, duplicates included, on the row meta, title, info strip and onFindingsCount', async () => {
    mdNetwork.mockResolvedValue({ ...NET, duplicates: [{ a: 'src/CLAUDE.md', b: 'plugins/CLAUDE.md', sharedRuns: 4, samples: [] }] })
    const onFindingsCount = vi.fn()
    render({ macros: [REVIEW, SWEEP], onFindingsCount })
    await settle()
    expect(meta(REVIEW.id)).toBe('4 findings')
    expect(q('project-home-tool-sub')!.textContent).toBe('built-in macro · sm · 4 findings')
    expect(infoText()).toBe(INFO.replace('3 findings', '4 findings'))
    expect(q('md-fix-list')!.querySelectorAll('[data-testid="md-fix-row"]')).toHaveLength(4)
    expect(onFindingsCount.mock.calls).toEqual([[CWD, 4]])
  })

  it('does not scan while another tool is shown; scans once Review MD network is picked, not again on switching back', async () => {
    mdNetwork.mockResolvedValue(NET)
    render({ macros: [SWEEP] })
    act(() => row('sweep').click())
    render({ macros: [REVIEW, SWEEP] })
    expect(selectedIds()).toEqual(['sweep'])
    expect(mdNetwork).not.toHaveBeenCalled()
    act(() => row(REVIEW.id).click())
    await settle()
    expect(mdNetwork.mock.calls).toEqual([[scanOf(CWD)]])
    act(() => row('sweep').click())
    act(() => row(REVIEW.id).click())
    await settle()
    expect(mdNetwork).toHaveBeenCalledTimes(1)
    expect(infoText()).toBe(INFO)
  })

  it('scans again for a new cwd', async () => {
    mdNetwork.mockResolvedValue(NET)
    render({ macros: [REVIEW] })
    await settle()
    render({ macros: [REVIEW], cwd: '/p/beta' })
    await settle()
    expect(mdNetwork.mock.calls).toEqual([[scanOf(CWD)], [scanOf('/p/beta')]])
  })

  it('Refresh scans again, reads Scanning docs… and disables itself until the new result lands', async () => {
    const second = deferred<MdNetworkResult>()
    mdNetwork.mockResolvedValueOnce(NET).mockReturnValueOnce(second.promise)
    render({ macros: [REVIEW] })
    await settle()
    const refresh = q('project-home-review-refresh') as HTMLButtonElement
    expect(refresh.disabled).toBe(false)
    act(() => refresh.click())
    expect(mdNetwork).toHaveBeenCalledTimes(2)
    expect(infoText()).toBe('Scanning docs…')
    expect((q('project-home-review-refresh') as HTMLButtonElement).disabled).toBe(true)
    // The last map stays up while the new scan runs.
    expect(q('md-link-map-svg')).not.toBeNull()
    // A scan without a census keeps the bare doc count.
    await act(async () => { second.resolve({ ...NET, docs: 60, findings: [], census: undefined as unknown as MdCensus }) })
    expect(infoText()).toBe(`60 docs · 20 links · 0 findings. ${NOTE}`)
    expect(meta(REVIEW.id)).toBe('0 findings')
  })

  it('names records in the strip only when the census has some', async () => {
    mdNetwork.mockResolvedValue({ ...NET, census: census({ tracked: 400, network: 58, records: 330, unlinked: 12 }) })
    render({ macros: [REVIEW] })
    await settle()
    expect(infoText()).toBe(`400 tracked docs · 58 in the network · 330 records · 12 unlinked · 20 links · 3 findings. ${NOTE}`)
  })

  it('{ ok:false } shows its error text with no toast, and re-renders do not rescan', async () => {
    mdNetwork.mockResolvedValue({ ok: false, error: 'no CLAUDE.md at the project root' })
    const onFindingsCount = vi.fn()
    render({ macros: [REVIEW], onFindingsCount })
    await settle()
    expect(infoText()).toContain('no CLAUDE.md at the project root')
    expect(q('md-link-map-svg')).toBeNull()
    expect(toasts()).toEqual([])
    render({ macros: [{ ...REVIEW }], onFindingsCount })
    render({ macros: [REVIEW, SWEEP], onFindingsCount })
    await settle()
    expect(mdNetwork).toHaveBeenCalledTimes(1)
    expect(toasts()).toEqual([])
    expect(onFindingsCount.mock.calls).toEqual([[CWD, null]])
    expect(meta(REVIEW.id)).toBe('sm')
  })

  it('a rejected scan shows its error and toasts it once', async () => {
    mdNetwork.mockRejectedValue(new Error('invalid cwd'))
    render({ macros: [REVIEW] })
    await settle()
    expect(infoText()).toContain('invalid cwd')
    render({ macros: [{ ...REVIEW }] })
    await settle()
    expect(toasts()).toEqual([['error', 'Could not map docs: invalid cwd']])
  })
})

describe('ToolsPane Add a tool', () => {
  it('opens the macro editor preset to Surface: Project Home in the content pane; Cancel closes it', async () => {
    render({ macros: [REVIEW, SWEEP] })
    act(() => q('project-home-add-tool')!.click())
    await flush()
    expect(q('macro-editor')).not.toBeNull()
    expect((q('macro-surface') as HTMLSelectElement).value).toBe('project-home')
    expect(q('project-home-run-review')).toBeNull()
    expect(selectedIds()).toEqual([])
    act(() => q('macro-cancel')!.click())
    expect(q('macro-editor')).toBeNull()
    expect(q('project-home-run-review')).not.toBeNull()
  })

  it('saves a project-home macro for every project, then closes', async () => {
    render({ macros: [REVIEW] })
    act(() => q('project-home-add-tool')!.click())
    await flush()
    expect(listPersonas).toHaveBeenCalled()
    setText(q('macro-label') as HTMLInputElement, 'Lint')
    setText(q('macro-prompt') as HTMLTextAreaElement, 'Run lint')
    await act(async () => { q('macro-save')!.click() })
    expect(save).toHaveBeenCalledTimes(1)
    expect(save.mock.calls[0][0]).toEqual(
      expect.objectContaining({ label: 'Lint', agentName: 'sm', prompt: 'Run lint', projects: ['*'], surface: 'project-home' }),
    )
    expect(q('macro-editor')).toBeNull()
  })

  it('picking a row closes the editor', async () => {
    render({ macros: [REVIEW, SWEEP] })
    act(() => q('project-home-add-tool')!.click())
    await flush()
    act(() => row('sweep').click())
    expect(q('macro-editor')).toBeNull()
    expect(selectedIds()).toEqual(['sweep'])
  })

  it('is disabled without a cwd', () => {
    render({ cwd: null })
    expect((q('project-home-add-tool') as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('ToolsPane Review MD network explorer', () => {
  const b = (id: string) => document.body.querySelector(`[data-testid="${id}"]`) as HTMLElement | null
  const click = (el: Element | null) => {
    if (!el) throw new Error('missing element')
    act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  }
  const cardNode = (id: string) => q('md-link-map')!.querySelector(`[data-testid="md-link-map-node"][data-node-id="${id}"]`)

  it('Expand opens the full-screen explorer with nothing selected; Close closes it', async () => {
    mdNetwork.mockResolvedValue(NET)
    render({ macros: [REVIEW] })
    await settle()
    expect(b('md-explorer')).toBeNull()
    click(q('md-link-map-expand'))
    expect(b('md-explorer')).not.toBeNull()
    expect(b('project-home-review-inspector-hint')!.textContent).toBe('Click a doc on the map, or pick one in List, to preview it.')
    expect(b('md-doc-preview')).toBeNull()
    click(b('md-explorer-close'))
    expect(b('md-explorer')).toBeNull()
  })

  it('a node click on the card opens the explorer preselected, and the inspector shows the doc preview', async () => {
    mdNetwork.mockResolvedValue(NET)
    render({ macros: [REVIEW] })
    await settle()
    click(cardNode('src/CLAUDE.md'))
    await settle()
    expect(b('md-explorer')).not.toBeNull()
    expect(b('md-explorer-inspector')!.querySelector('[data-testid="md-doc-preview"]')).not.toBeNull()
    expect(b('md-doc-preview-path')!.textContent).toBe('src/CLAUDE.md')
    expect(read).toHaveBeenCalledWith('/p/alpha/src/CLAUDE.md')
  })

  it('an id that is not a census doc (a missing target) shows the stand-in inspector, not the preview', async () => {
    mdNetwork.mockResolvedValue(NET)
    render({ macros: [REVIEW] })
    await settle()
    click(cardNode('missing:src/gone.md'))
    expect(b('md-doc-preview')).toBeNull()
    const other = b('project-home-review-inspector-other')!
    expect(other.textContent).toContain('src/gone.md')
    expect(other.textContent).toContain('LINKED FROM · 1')
    click(Array.from(other.querySelectorAll('button')).find((x) => x.textContent === 'src/CLAUDE.md')!)
    await settle()
    expect(b('md-doc-preview-path')!.textContent).toBe('src/CLAUDE.md')
  })

  it('the List view shows the census table; picking a row previews it and marks it selected', async () => {
    mdNetwork.mockResolvedValue(NET)
    render({ macros: [REVIEW] })
    await settle()
    click(cardNode('src/CLAUDE.md'))
    await settle()
    click(b('md-explorer-view-docs'))
    expect(b('md-doc-table')).not.toBeNull()
    const rowEl = (p: string) => document.body.querySelector(`[data-testid="md-doc-table-row"][data-path="${p}"]`) as HTMLElement
    expect(rowEl('src/CLAUDE.md').getAttribute('aria-selected')).toBe('true')
    click(rowEl('notes/a.md'))
    await settle()
    expect(b('md-doc-preview-path')!.textContent).toBe('notes/a.md')
    expect(rowEl('notes/a.md').getAttribute('aria-selected')).toBe('true')
    expect(rowEl('src/CLAUDE.md').getAttribute('aria-selected')).toBe('false')
  })
})

describe('ToolsPane Review MD network explorer', () => {
  const b = (id: string) => document.body.querySelector(`[data-testid="${id}"]`) as HTMLElement | null
  const click = (el: Element | null) => {
    if (!el) throw new Error('missing element')
    act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  }
  const cardNode = (id: string) => q('md-link-map')!.querySelector(`[data-testid="md-link-map-node"][data-node-id="${id}"]`)

  it('the explorer has no review tray and its preview and docs table carry no curation controls', async () => {
    mdNetwork.mockResolvedValue(NET)
    render({ macros: [REVIEW] })
    await settle()
    click(cardNode('src/CLAUDE.md'))
    await settle()
    expect(b('md-explorer')).not.toBeNull()
    expect(b('md-curation-tray')).toBeNull()
    expect(b('md-doc-preview')).not.toBeNull()
    expect(b('md-doc-preview-curation')).toBeNull()
    click(b('md-explorer-view-docs'))
    expect(b('md-doc-table')).not.toBeNull()
    expect(b('md-doc-table-verdict')).toBeNull()
    expect(b('md-doc-table-folder-records')).toBeNull()
  })

  it('a stale mdCuration ui-prefs entry does not change the scan payload', async () => {
    prefsFiles[PREFS] = { mdCuration: { verdicts: {}, notes: {}, reviewedAt: {}, recordFolders: ['logs/'], docFolders: ['notes/'] } }
    mdNetwork.mockResolvedValue(NET)
    render({ macros: [REVIEW] })
    await settle()
    expect(mdNetwork.mock.calls).toEqual([[scanOf(CWD)]])
  })
})

describe('ToolsPane Review MD network last review', () => {
  const b = (id: string) => document.body.querySelector(`[data-testid="${id}"]`) as HTMLElement | null
  const RECORD_PATH = 'session-manager-operations/reviews/docs/2026-11-15-md-network.md'
  const VALIDATION = 'session-manager-operations/reviews/validation/epic-rev-1/2026-11-15-validate.md'
  const RECORD: MdReviewRecord = {
    date: '2026-11-15', mode: 'Full review', modeKind: 'Full review', scope: 'the whole project', session: null,
    baseCommit: 'bab11306fe9757cbdc1d7a40862d63c0bc30829d', owner: 'Bilko', map: 'CLAUDE.md',
    driftCheckCommand: 'node script/drift-check.cjs --root .', findingsCounts: { 'broken-link': 0 }, censusSummary: '83 files',
    verdicts: [{ doc: 'CLAUDE.md', verdict: 'KEEP-OWNER', owner: 'map' }], decisions: ['Approved.'], followUpPrds: ['md-claude-map'],
    nextReviewDue: '2027-02-15', nextReviewNote: null,
  }
  const OK: MdReviewResult = { ok: true, record: RECORD, recordPath: RECORD_PATH, validation: { 'epic-rev-1': [VALIDATION] } }
  const seedSessions = () =>
    usePromptSessions.setState({
      sessions: {
        'epic-rev-1': { id: 'epic-rev-1', cwd: CWD, createdAt: '2026-11-14T10:00:00.000Z', source: { producer: 'new-epic-ui', macroId: REVIEW.id } } as never,
        'epic-other': { id: 'epic-other', cwd: CWD, createdAt: '2026-11-14T10:00:00.000Z', source: { producer: 'new-epic-ui', macroId: 'sweep' } } as never,
        'epic-elsewhere': { id: 'epic-elsewhere', cwd: '/p/beta', createdAt: '2026-11-14T10:00:00.000Z', source: { producer: 'new-epic-ui', macroId: REVIEW.id } } as never,
      },
    })
  afterEach(() => vi.useRealTimers())

  it('reads the record once per cwd with this project\'s review session ids, again only on Refresh', async () => {
    seedSessions()
    mdNetwork.mockResolvedValue(NET)
    mdReview.mockResolvedValue(OK)
    render({ macros: [REVIEW, SWEEP] })
    await settle()
    expect(mdReview.mock.calls).toEqual([[{ cwd: CWD, epicIds: ['epic-rev-1'] }]])
    expect(q('md-last-review-line')!.getAttribute('data-path')).toBe(RECORD_PATH)
    render({ macros: [{ ...REVIEW }, SWEEP] })
    act(() => row('sweep').click())
    act(() => row(REVIEW.id).click())
    await settle()
    expect(mdReview).toHaveBeenCalledTimes(1)
    act(() => q('project-home-review-refresh')!.click())
    await settle()
    expect(mdReview).toHaveBeenCalledTimes(2)
    expect(mdNetwork).toHaveBeenCalledTimes(2)
  })

  it('does not read the record while another tool shows', async () => {
    render({ macros: [SWEEP] })
    await settle()
    expect(mdReview).not.toHaveBeenCalled()
  })

  it('shows the no-record line', async () => {
    mdReview.mockResolvedValue({ ok: true, record: null, recordPath: null, validation: {} })
    render({ macros: [REVIEW] })
    await settle()
    expect(q('md-last-review-none')!.textContent).toBe('No review yet — Run review starts one.')
  })

  it('Open record and Open validation record open the explorer inspector on their paths', async () => {
    seedSessions()
    mdNetwork.mockResolvedValue(NET)
    mdReview.mockResolvedValue(OK)
    render({ macros: [REVIEW] })
    await settle()
    act(() => q('md-last-review-open')!.click())
    expect(b('md-explorer')).not.toBeNull()
    expect(b('project-home-review-inspector-other')!.textContent).toContain(RECORD_PATH)
    act(() => b('md-explorer-close')!.click())
    expect(q('md-last-review-open-validation')!.getAttribute('data-path')).toBe(VALIDATION)
    act(() => q('md-last-review-open-validation')!.click())
    expect(b('project-home-review-inspector-other')!.textContent).toContain(VALIDATION)
  })

  it('Run drift check shows only when overdue and launches Drift check with the record path and command', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2027, 1, 15, 12))
    mdReview.mockResolvedValue(OK)
    render({ macros: [REVIEW] })
    await settle()
    expect(q('md-last-review-due')).toBeNull()
    act(() => root!.unmount())
    root = null
    container?.remove()
    vi.setSystemTime(new Date(2027, 1, 16, 12))
    const props = render({ macros: [REVIEW] })
    await settle()
    act(() => q('md-last-review-drift-check')!.click())
    expect(props.onLaunch).toHaveBeenCalledTimes(1)
    const [m, extra, inputs] = (props.onLaunch as ReturnType<typeof vi.fn>).mock.calls[0]
    expect(m).toBe(REVIEW)
    expect(extra).toContain(RECORD_PATH)
    expect(extra).toContain('node script/drift-check.cjs --root .')
    expect(inputs).toEqual({ scope: 'the whole project', mode: 'Drift check' })
  })

  it('{ ok:false } shows inline with no toast; a rejected read shows inline and toasts once', async () => {
    mdReview.mockResolvedValue({ ok: false, error: 'refusing an ephemeral cwd' })
    render({ macros: [REVIEW] })
    await settle()
    expect(q('md-last-review-error')!.textContent).toContain('refusing an ephemeral cwd')
    expect(useToast.getState().toasts).toEqual([])
    act(() => root!.unmount())
    root = null
    container?.remove()
    mdReview.mockRejectedValue(new Error('ipc down'))
    render({ macros: [REVIEW] })
    await settle()
    render({ macros: [{ ...REVIEW }] })
    await settle()
    expect(q('md-last-review-error')!.textContent).toContain('ipc down')
    expect(useToast.getState().toasts.map((t) => [t.kind, t.message])).toEqual([['error', 'Could not read the review record: ipc down']])
  })
})

describe('ToolsPane Review MD network review runs', () => {
  const epic = (id: string, createdAt: string, over: Record<string, unknown> = {}) =>
    ({ id, cwd: CWD, status: 'active', createdAt, source: { producer: 'new-epic-ui', macroId: REVIEW.id }, ...over }) as never
  const OLD = '2026-11-10T18:00:00.000Z'
  const NEW = '2026-11-14T18:00:00.000Z'
  const seed = () =>
    usePromptSessions.setState({
      sessions: {
        'epic-old': epic('epic-old', OLD),
        'epic-new': epic('epic-new', NEW),
        'epic-other': epic('epic-other', NEW, { source: { producer: 'new-epic-ui', macroId: 'sweep' } }),
        'epic-elsewhere': epic('epic-elsewhere', NEW, { cwd: '/p/beta' }),
      },
    })
  const OK: MdReviewResult = { ok: true, record: null, recordPath: null, validation: { 'epic-old': ['v/epic-old/validate.md'] } }
  const RECORD_FOR_LINE: MdReviewRecord = {
    date: '2026-11-15', mode: 'Full review', modeKind: 'Full review', scope: null, session: null, baseCommit: null, owner: null,
    map: null, driftCheckCommand: null, findingsCounts: {}, censusSummary: null, verdicts: [], decisions: [], followUpPrds: [],
    nextReviewDue: null, nextReviewNote: null,
  }
  const meta = () => row(REVIEW.id).querySelector('[data-testid="project-home-tool-meta"]')!.textContent

  it('folds the runs into the review line: count, newest run\'s Open, no REVIEW RUNS section', async () => {
    seed()
    mdReview.mockResolvedValue({ ...OK, record: RECORD_FOR_LINE, recordPath: 'r.md' })
    const onOpenSession = vi.fn()
    render({ macros: [REVIEW], onOpenSession })
    await settle()
    expect(q('md-review-runs')).toBeNull()
    expect(container!.textContent).not.toContain('REVIEW RUNS')
    expect(q('md-last-review-line')!.textContent).toBe('Last review 2026-11-15 · Full review · 2 runs')
    expect(q('md-last-review-open-run')!.getAttribute('data-epic-id')).toBe('epic-new')
    act(() => q('md-last-review-open-run')!.click())
    expect(onOpenSession).toHaveBeenCalledWith('epic-new')
  })

  it('shows one none-yet line with no runs and no record', async () => {
    mdReview.mockResolvedValue({ ok: true, record: null, recordPath: null, validation: {} })
    render({ macros: [REVIEW] })
    await settle()
    expect(q('md-last-review-open-run')).toBeNull()
    expect(q('md-last-review-none')!.textContent).toBe('No review yet — Run review starts one.')
  })

  it('row meta adds the last run date and status; findings count alone without runs', async () => {
    mdNetwork.mockResolvedValue(NET)
    mdReview.mockResolvedValue(OK)
    render({ macros: [REVIEW] })
    await settle()
    const findings = meta()
    expect(findings).toMatch(/^\d+ findings?$/)
    act(() => seed())
    await settle()
    expect(meta()).toBe(`${findings} · last run ${localDate(new Date(NEW))} · reported`)
  })

  it('refetches the review read with the run ids when the id list changes', async () => {
    mdReview.mockResolvedValue(OK)
    render({ macros: [REVIEW] })
    await settle()
    expect(mdReview.mock.calls).toEqual([[{ cwd: CWD, epicIds: [] }]])
    act(() => seed())
    await settle()
    expect(mdReview.mock.calls[1]).toEqual([{ cwd: CWD, epicIds: ['epic-new', 'epic-old'] }])
    expect(meta()).toBe(`sm · last run ${localDate(new Date(NEW))} · reported`)
    act(() => usePromptSessions.setState({ sessions: { ...usePromptSessions.getState().sessions } }))
    await settle()
    expect(mdReview).toHaveBeenCalledTimes(2)
  })
})

describe('ToolsPane Review MD network fixes', () => {
  /** Three findings with distinct ids: two broken links and an orphan group. */
  const FIXABLE: MdNetwork = {
    ...NET,
    findings: [
      NET.findings[0],
      { type: 'broken-link', file: 'plugins/CLAUDE.md', line: 2, target: 'lost.md', to: 'plugins/lost.md', where: 'plugins/CLAUDE.md:2 → lost.md', detail: 'The link target doesn’t exist.' },
      NET.findings[2],
    ],
  }
  const GONE = 'broken-link:src/CLAUDE.md -> gone.md'
  const LOST = 'broken-link:plugins/CLAUDE.md -> lost.md'
  const ORPHAN = 'orphan:notes/'
  const MISSING = 'The Fix MD network hot key is missing. Restart Session Manager to restore it.'
  const all = (id: string) => Array.from(container!.querySelectorAll(`[data-testid="${id}"]`)) as HTMLButtonElement[]
  const fixAll = () => q('md-fix-all') as HTMLButtonElement
  const findingIds = (text: string) => text.split('\n').filter((l) => l.startsWith('Finding: ')).map((l) => l.slice('Finding: '.length))
  const mount = async (over: Partial<Props> = {}) => {
    const onLaunch = vi.fn()
    render({ macros: [REVIEW, FIX, SWEEP], onLaunch, ...over })
    await settle()
    return onLaunch
  }
  const comment = (i: number, text: string) => {
    act(() => all('md-fix-comment')[i].click())
    setText(q('md-fix-note') as unknown as HTMLTextAreaElement, text)
  }
  const fixSession = (id: string, finding: string, over: Record<string, unknown> = {}) =>
    ({
      id, cwd: CWD, status: 'active', createdAt: '2026-11-14T18:00:00.000Z', goalText: `Fix.\n\nFinding: ${finding}\nDetail`,
      source: { producer: 'new-epic-ui', macroId: FIX.id }, ...over,
    }) as never

  beforeEach(() => {
    mdNetwork.mockResolvedValue(FIXABLE)
  })

  it('never lists or counts the fix macro as a tool', async () => {
    await mount()
    expect(rowIds()).toEqual([REVIEW.id, 'sweep'])
    expect(q('project-home-tools-count')!.textContent).toBe('2')
  })

  it('Fix launches the live fix macro once with that one finding', async () => {
    const onLaunch = await mount()
    act(() => all('md-fix-fix')[1].click())
    expect(onLaunch).toHaveBeenCalledTimes(1)
    expect(onLaunch.mock.calls[0]).toHaveLength(2)
    expect(onLaunch.mock.calls[0][0]).toBe(FIX)
    expect(findingIds(onLaunch.mock.calls[0][1])).toEqual([LOST])
    expect(useToast.getState().toasts).toEqual([])
  })

  it('Fix all launches once with every finding and the typed comment', async () => {
    const onLaunch = await mount()
    comment(0, 'Point it at docs/new.md')
    act(() => fixAll().click())
    expect(onLaunch).toHaveBeenCalledTimes(1)
    const [m, text] = onLaunch.mock.calls[0]
    expect(m).toBe(FIX)
    expect(findingIds(text)).toEqual([GONE, LOST, ORPHAN])
    expect(text.split(`Finding: ${LOST}`)[0]).toContain("Owner's note: Point it at docs/new.md")
  })

  it('leaves rows with an open fix session out of Fix all, keeps their own Fix, and opens that session', async () => {
    usePromptSessions.setState({
      sessions: {
        'epic-fix': fixSession('epic-fix', GONE),
        'epic-done': fixSession('epic-done', LOST, { status: 'completed' }),
        'epic-beta': fixSession('epic-beta', ORPHAN, { cwd: '/p/beta' }),
      },
    })
    const onOpenSession = vi.fn()
    const onLaunch = await mount({ onOpenSession })
    expect(all('md-fix-fixing').map((e) => e.textContent)).toEqual(['Fix session open'])
    const covered = all('md-fix-row')[0]
    act(() => Array.from(covered.querySelectorAll('button')).find((x) => x.textContent === 'Open session')!.click())
    expect(onOpenSession.mock.calls).toEqual([['epic-fix']])
    expect(fixAll().textContent).toBe('Fix all (2)')
    act(() => fixAll().click())
    expect(findingIds(onLaunch.mock.calls[0][1])).toEqual([LOST, ORPHAN])
    act(() => all('md-fix-fix')[0].click())
    expect(onLaunch).toHaveBeenCalledTimes(2)
    expect(findingIds(onLaunch.mock.calls[1][1])).toEqual([GONE])
  })

  it('without the fix macro the buttons are disabled and say why', async () => {
    const onLaunch = await mount({ macros: [REVIEW, SWEEP] })
    const buttons = [fixAll(), ...all('md-fix-fix')]
    expect(buttons).toHaveLength(4)
    for (const button of buttons) {
      expect(button.disabled).toBe(true)
      expect(button.title).toBe(MISSING)
      act(() => button.click())
    }
    expect(onLaunch).not.toHaveBeenCalled()
  })

  it('disables the fix buttons while any macro launches', async () => {
    await mount({ launching: 'sweep' })
    expect([fixAll(), ...all('md-fix-fix')].every((x) => x.disabled)).toBe(true)
  })

  it('keeps comments across a tool switch and apart per project', async () => {
    const onLaunch = await mount()
    comment(0, 'alpha note')
    act(() => row('sweep').click())
    act(() => row(REVIEW.id).click())
    await settle()
    expect(all('md-fix-comment').map((e) => e.textContent)).toEqual(['Comment added', 'Comment', 'Comment'])
    render({ macros: [REVIEW, FIX, SWEEP], onLaunch, cwd: '/p/beta' })
    await settle()
    expect(all('md-fix-comment').map((e) => e.textContent)).toEqual(['Comment', 'Comment', 'Comment'])
    act(() => fixAll().click())
    expect(onLaunch.mock.calls[0][1]).not.toContain('alpha note')
    render({ macros: [REVIEW, FIX, SWEEP], onLaunch })
    await settle()
    expect(all('md-fix-comment')[0].textContent).toBe('Comment added')
  })

  describe('after the launch reports its result', () => {
    const big = (i: number) => ({ ...NET.findings[2], where: `d${i}/`, detail: 'x'.repeat(8000) }) as MdNetwork['findings'][number]
    const LEFT_OUT = ['info', 'This request holds 2 of 3 findings. Press Fix all again for the rest.']
    const toasts = () => useToast.getState().toasts.map((t) => [t.kind, t.message])
    const notes = () => useMdFixNotes.getState().notes[CWD]
    const NOTES = { 'orphan:d0/': 'zero', 'orphan:d1/': 'one', 'orphan:d2/': 'two' }
    /** Three findings of which two fit, each with a comment. */
    const mountBig = async (onLaunch: Props['onLaunch'], ids = [0, 1, 2]) => {
      mdNetwork.mockResolvedValue({ ...NET, findings: ids.map(big) })
      useMdFixNotes.setState({ notes: { [CWD]: { ...NOTES }, '/p/beta': { ...NOTES } } })
      await mount({ onLaunch })
    }

    it('true: toasts how many findings the request holds and clears only the included comments', async () => {
      const launch = deferred<boolean>()
      const onLaunch = vi.fn(() => launch.promise)
      await mountBig(onLaunch)
      act(() => fixAll().click())
      expect(onLaunch).toHaveBeenCalledTimes(1)
      expect(findingIds((onLaunch.mock.calls as unknown[][])[0][1] as string)).toEqual(['orphan:d0/', 'orphan:d1/'])
      await settle()
      expect(toasts()).toEqual([])
      expect(notes()).toEqual(NOTES)
      launch.resolve(true)
      await settle()
      expect(toasts()).toEqual([LEFT_OUT])
      expect(notes()).toEqual({ 'orphan:d2/': 'two' })
      expect(useMdFixNotes.getState().notes['/p/beta']).toEqual(NOTES)
    })

    it.each<[string, () => void | Promise<boolean>]>([
      ['false', () => Promise.resolve(false)],
      ['nothing', () => undefined],
      ['a rejection', () => Promise.reject(new Error('boom'))],
    ])('%s: no toast and every comment kept', async (_label, onLaunch) => {
      await mountBig(vi.fn(onLaunch))
      act(() => fixAll().click())
      await settle()
      expect(toasts()).toEqual([])
      expect(notes()).toEqual(NOTES)
    })

    it('keeps a comment edited while the launch was pending', async () => {
      const launch = deferred<boolean>()
      await mountBig(vi.fn(() => launch.promise))
      act(() => fixAll().click())
      act(() => useMdFixNotes.getState().setNote(CWD, 'orphan:d0/', 'zero, revised'))
      launch.resolve(true)
      await settle()
      expect(notes()).toEqual({ 'orphan:d0/': 'zero, revised', 'orphan:d2/': 'two' })
    })

    it('works after the pane unmounted, as a real start navigates away', async () => {
      const launch = deferred<boolean>()
      await mountBig(vi.fn(() => launch.promise))
      act(() => fixAll().click())
      act(() => root!.unmount())
      root = null
      launch.resolve(true)
      await settle()
      expect(toasts()).toEqual([LEFT_OUT])
      expect(notes()).toEqual({ 'orphan:d2/': 'two' })
    })

    it('clears a sent comment even when a left-out row shares its id', async () => {
      await mountBig(vi.fn(() => Promise.resolve(true)), [0, 1, 0])
      act(() => fixAll().click())
      await settle()
      expect(toasts()).toEqual([LEFT_OUT])
      expect(notes()).toEqual({ 'orphan:d2/': 'two' })
    })
  })

  it('the strip names accepted duplicates only when there are some', async () => {
    mdNetwork.mockResolvedValueOnce({ ...FIXABLE, acceptedDuplicates: 2 }).mockResolvedValueOnce({ ...FIXABLE, acceptedDuplicates: 0 })
    await mount()
    expect(q('project-home-review-info-text')!.textContent).toBe(INFO.replace('3 findings', '3 findings · 2 kept on purpose'))
    act(() => q('project-home-review-refresh')!.click())
    await settle()
    expect(q('project-home-review-info-text')!.textContent).toBe(INFO)
  })
})
