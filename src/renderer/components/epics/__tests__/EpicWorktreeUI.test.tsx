// @vitest-environment jsdom
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { flushAsync } from '../../../testUtils/domFlush'
import { fakePromptSessionsCreate } from '../../../testUtils/fakePromptSessionsCreate'

/**
 * PRD 1035 — surfacing the per-Epic git worktree isolation checkpoint
 * (PRDs 1032-1034) in the UI: EpicDetail's compact meta line (branch, with a
 * status suffix when not plain 'active') and its conflict banner +
 * Resolve-in-Terminal action. There is no manual "Merge to main" / "Retry
 * merge" button — merging is done in git. Mirrors EpicDetail.test.tsx's
 * window.api stub pattern.
 */

vi.mock('@xterm/xterm', () => {
  class FakeTerm {
    cols = 80
    rows = 24
    options: Record<string, unknown> = {}
    write = vi.fn()
    focus = vi.fn()
    dispose = vi.fn()
    loadAddon = vi.fn()
    open = vi.fn()
    onData = vi.fn(() => () => {})
    onResize = vi.fn(() => () => {})
  }
  return { Terminal: FakeTerm }
})
vi.mock('@xterm/addon-fit', () => {
  class FakeFit {
    fit = vi.fn()
  }
  return { FitAddon: FakeFit }
})

function installWindowApiMock(opts: { mergeToMain?: ReturnType<typeof vi.fn> } = {}) {
  const mergeToMain = opts.mergeToMain ?? vi.fn().mockResolvedValue({ ok: true, status: 'merged', integrated: true })
  const api = {
    app: { gitBranch: vi.fn().mockResolvedValue(null), homeDir: vi.fn().mockResolvedValue('/home/bilko') },
    agents: {
      listPersonas: vi.fn().mockResolvedValue([]),
      resolveModelInfo: vi.fn().mockResolvedValue({
        agentType: null,
        modelAlias: null,
        modelSource: 'fallback',
        resolvedModelId: null,
        resolvedFrom: null,
        effortEnvReachable: false,
        personaEffort: null,
        personaEffortSource: null,
      }),
    },
    epicDelegationStats: { get: vi.fn().mockResolvedValue({ prdsQueued: 0, inlineEdits: 0 }) },
    chat: {
      run: vi.fn().mockResolvedValue(undefined),
      cancel: vi.fn().mockResolvedValue(undefined),
      onQueued: vi.fn(),
      onRunStarted: vi.fn(),
      onOutput: vi.fn(),
      onToolUse: vi.fn(),
      onComplete: vi.fn(() => () => {}),
      onNeedsInput: vi.fn(),
      onError: vi.fn(),
      onNotice: vi.fn(),
      onExternalSend: vi.fn(),
      classifyTicket: vi.fn(async () => 'inline' as const),
      createPrd: vi.fn(async () => ({ ok: true as const, nn: 1, filename: '1-fake.md' })),
    },
    pty: {
      kill: vi.fn(),
      spawn: vi.fn().mockResolvedValue({ pid: 1, cwd: '/tmp/proj', reattached: false }),
      write: vi.fn(),
      resize: vi.fn(),
      onData: vi.fn(() => () => {}),
      onExit: vi.fn(() => () => {}),
    },
    transcripts: { pathFor: vi.fn().mockResolvedValue('/tmp/fake/transcript.jsonl'), exists: vi.fn().mockResolvedValue(true) },
    config: {
      exists: vi.fn().mockResolvedValue(true),
      readText: vi.fn().mockResolvedValue({ exists: false, text: '' }),
      readJson: vi.fn().mockResolvedValue({ exists: false, raw: '', data: null, parseError: null, mtimeMs: 0, error: null }),
      writeJson: vi.fn().mockResolvedValue({ ok: true }),
      watch: vi.fn(),
      unwatch: vi.fn(),
    },
    clipboard: { writeText: vi.fn().mockResolvedValue({ ok: true }) },
    logs: { write: vi.fn() },
    schedule: { listPrds: vi.fn().mockResolvedValue([]) },
    promptSessions: {
      create: fakePromptSessionsCreate(),
      onEventAppended: vi.fn(),
      mergeToMain,
    },
  }
  ;(window as unknown as { api: typeof api }).api = api
  return { api, mergeToMain }
}

let container: HTMLDivElement | null = null
let root: Root | null = null

function mount(el: React.ReactElement) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root!.render(el))
  return container
}

async function mountActiveEpicWithWorktree(worktree: import('../../../state/promptSessions').PromptSession['worktree']) {
  const { usePromptSessions } = await import('../../../state/promptSessions')
  const { EpicDetail } = await import('../EpicDetail')
  const proposed = await usePromptSessions
    .getState()
    .createPromptSession('/tmp/proj', 'Ship it\n\nGet it out the door.', 'feature')
  const approved = usePromptSessions.getState().approveProposed(proposed.id)!
  if (worktree) {
    usePromptSessions.setState({
      sessions: { ...usePromptSessions.getState().sessions, [approved.id]: { ...approved, worktree } },
    })
  }
  const session = usePromptSessions.getState().sessions[approved.id]
  const el = mount(createElement(EpicDetail, { promptSession: session }))
  return { el, session, usePromptSessions }
}

describe('Epic worktree isolation UI (PRD 1035)', () => {
  beforeEach(() => {
    vi.resetModules()
    delete (window as unknown as { api?: unknown }).api
    ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  })

  afterEach(() => {
    act(() => root?.unmount())
    container?.remove()
    container = null
    root = null
  })

  it('EpicDetail meta line shows the "No agent" chip, no branch and no "Merge to main" when the Epic has no worktree, no branch, and no agent', async () => {
    installWindowApiMock()
    const { el } = await mountActiveEpicWithWorktree(undefined)
    const metaLine = el.querySelector('[data-testid="epic-detail-meta-line"]')
    expect(metaLine).not.toBeNull()
    // agent/branch moved to chat-side-panel-activity; the meta line is kind · state · turns
    expect(metaLine!.textContent).toMatch(/^[A-Z][a-z ]+\s?· [\w ]+ · \d+ turns?$/)
    expect(metaLine!.textContent).not.toContain('No agent')
    expect(metaLine!.textContent).not.toContain('sm-epic/')
    expect(el.querySelector('[data-testid="epic-merge-to-main"]')).toBeNull()
    expect(el.textContent).not.toContain('Merge to main')
  })

  it('EpicDetail shows the branch in the compact meta line and NO "Merge to main" button when worktree.status is active', async () => {
    installWindowApiMock()
    const { el } = await mountActiveEpicWithWorktree({
      dir: '/tmp/worktrees/epic-x',
      branch: 'sm-epic/epic-x',
      baseCwd: '/tmp/proj',
      status: 'active',
    })
    const metaLine = el.querySelector('[data-testid="epic-detail-meta-line"]')
    // moved to chat-side-panel-activity
    expect(metaLine!.textContent).not.toContain('sm-epic/epic-x')
    expect(metaLine!.textContent).toMatch(/\d+ turns?$/)
    expect(el.querySelector('[data-testid="epic-merge-to-main"]')).toBeNull()
    expect(el.querySelector('[data-testid="epic-worktree-conflict-banner"]')).toBeNull()
  })

  it('shows the conflict banner with the reason, branch + Resolve-in-Terminal action (no retry) on needs_merge_resolution', async () => {
    installWindowApiMock()
    const { el } = await mountActiveEpicWithWorktree({
      dir: '/tmp/worktrees/epic-x',
      branch: 'sm-epic/epic-x',
      baseCwd: '/tmp/proj',
      status: 'needs_merge_resolution',
      conflictReason: 'both branches edited README.md line 4',
    })
    const banner = el.querySelector('[data-testid="epic-worktree-conflict-banner"]')
    expect(banner).not.toBeNull()
    expect(banner!.textContent).toContain('both branches edited README.md line 4')
    expect(el.querySelector('[data-testid="epic-worktree-resolve-in-terminal"]')).not.toBeNull()
    expect(banner!.textContent).toContain('sm-epic/epic-x')
    expect(el.querySelector('[data-testid="epic-worktree-retry-merge"]')).toBeNull()
    expect(el.querySelector('[data-testid="epic-merge-to-main"]')).toBeNull()
  })

  it('"Resolve in Terminal" switches the Epic into Terminal mode', async () => {
    installWindowApiMock()
    const { el } = await mountActiveEpicWithWorktree({
      dir: '/tmp/worktrees/epic-x',
      branch: 'sm-epic/epic-x',
      baseCwd: '/tmp/proj',
      status: 'needs_merge_resolution',
      conflictReason: 'conflict',
    })
    const resolveButton = el.querySelector('[data-testid="epic-worktree-resolve-in-terminal"]') as HTMLButtonElement
    await act(async () => {
      resolveButton.click()
      await flushAsync()
    })
    expect(el.querySelector('[data-testid="epic-terminal-pane-wrap"]')).not.toBeNull()
  })

  it.each([
    ['active', '/tmp/worktrees/epic-x', ['/tmp/proj']],
    ['needs_merge_resolution', '/tmp/worktrees/epic-x', ['/tmp/proj']],
    ['merged', '/tmp/proj', []],
  ] as const)('the workspace panel opens a doc against a worktree that is %s, in Terminal view too', async (status, linkRoot, fallbacks) => {
    installWindowApiMock()
    const links = await import('../../../lib/handleChatLinkClick')
    const readDoc = vi.spyOn(links, 'readLinkifiedFileText').mockResolvedValue('# Hi')
    const { usePromptSessions } = await import('../../../state/promptSessions')
    const { useSessionSelection } = await import('../../../state/sessionSelection')
    const { useChatPanelStore } = await import('../../../state/chatPanel')
    const { useEpicTerminal } = await import('../../../state/epicTerminal')
    const { EpicsWorkspace } = await import('../EpicsWorkspace')
    const p = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    const epic = usePromptSessions.getState().approveProposed(p.id)!
    const worktree = { dir: '/tmp/worktrees/epic-x', branch: 'sm-epic/epic-x', baseCwd: '/tmp/proj', status }
    usePromptSessions.setState({
      sessions: { [epic.id]: { ...epic, worktree } as typeof epic },
      hydrate: vi.fn().mockResolvedValue(undefined), hydrateArchived: vi.fn().mockResolvedValue(undefined),
    })
    useSessionSelection.getState().select('/tmp/proj', epic.id)
    useEpicTerminal.getState().setMode(epic.id, 'terminal')
    const el = mount(createElement(EpicsWorkspace as React.FC<{ cwd: string }>, { cwd: '/tmp/proj' }))
    await act(async () => { await flushAsync() })
    const host = el.querySelector('[data-testid="epic-terminal-host"]')
    expect(host).not.toBeNull()
    act(() => useChatPanelStore.getState().openItem(epic.id, { id: 'd', label: 'a.md', kind: 'doc', path: 'docs/a.md' }))
    await act(async () => { await flushAsync() })
    expect(readDoc).toHaveBeenCalledWith('docs/a.md', linkRoot, fallbacks)
    expect(el.querySelector('[data-testid="epic-terminal-host"]')).toBe(host)
  })
})

describe('EpicWorktreeChip label: small vs full', () => {
  it('small shows "isolated" only with branch in the title; full keeps the branch', async () => {
    const { EpicWorktreeChip } = await import('../epic-primitives')
    const wt = { dir: '/tmp/wt', branch: 'sm-epic/x', baseCwd: '/proj', status: 'active' } as any
    const el = mount(createElement('div', null,
      createElement(EpicWorktreeChip, { worktree: wt, small: true }),
      createElement(EpicWorktreeChip, { worktree: wt })))
    const [s, f] = Array.from(el.querySelectorAll('[data-testid="epic-worktree-chip"]'))
    expect(s.textContent).toBe('isolated')
    expect(s.getAttribute('title')).toBe('sm-epic/x · /tmp/wt')
    expect(f.textContent).toBe('isolated · sm-epic/x')
    expect(f.getAttribute('title')).toBe('sm-epic/x · /tmp/wt')
  })
})
