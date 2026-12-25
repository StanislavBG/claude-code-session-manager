// Bundle entry for the real-Chromium sidebar spec (sessions-rail-shots.spec.ts).
// Mounts the real AlmanacSidebar on the project face, so the menu, hot keys bar and session list are
// the shipped ones, over a stub window.api with worst-case rows plus 60 generated ones. The sidebar
// width comes from location.hash ('#252'). Nothing touches a real disk.
import { createRoot } from 'react-dom/client'
import { AlmanacSidebar } from '../../src/renderer/components/layout/AlmanacSidebar'
import { useChat } from '../../src/renderer/state/chat'
import { useEpicUsage } from '../../src/renderer/state/epicUsage'
import { useEpicsPrefs } from '../../src/renderer/state/epicsPrefs'
import { useLayout } from '../../src/renderer/state/layout'
import { useScheduleState } from '../../src/renderer/state/scheduleState'
import { useSessions } from '../../src/renderer/state/sessions'
import { useSessionSelection } from '../../src/renderer/state/sessionSelection'
import { useUiChromePrefs } from '../../src/renderer/state/uiChromePrefs'
import { usePromptSessions, type PromptSession, type PromptSessionEvent } from '../../src/renderer/state/promptSessions'
import type { Macro } from '../../src/preload/api'

const CWD = '/home/user/Projects/burrow'
const NOW = Date.now() // the sidebar takes no `now` prop, so ages are relative to the real clock
const at = (minAgo: number) => new Date(NOW - minAgo * 60_000).toISOString()
const LONG_BRANCH = 'sm-epic/' + 'worktree-branch-name-that-keeps-going-and-going-x'.padEnd(52, 'z')
const LONG_TITLE = 'A'.repeat(40) + 'Unbrokentitlewithnospacesatallthatmustnotpushtherailsideways' + 'B'.repeat(20)
const PIPELINE = 'pipeline-with-a-really-long-name-forty-c'.slice(0, 40)

const base = (id: string, title: string, extra: Partial<PromptSession> = {}): PromptSession => ({
  id, cwd: CWD, goalText: `${title}\n\nGoal body for ${id}.`, claudeSessionId: `cs-${id}`,
  status: 'active', createdAt: at(120), completedAt: null, tag: 'feature', ...extra,
})

const WORST: PromptSession[] = [
  base('ep-worktree', 'Active worktree with a long branch name', {
    worktree: { dir: `/home/user/.wt/${LONG_BRANCH}`, branch: LONG_BRANCH, baseCwd: CWD, status: 'active' },
  }),
  base('ep-refuted', 'A PRD claimed success and the validator refuted it'),
  base('ep-inbound', 'Inbound reply from another project', {
    tag: 'bug',
    source: { producer: 'cross-project-feedback', fromCwd: '/home/user/Projects/another-project-with-long-name', fromEpicId: 'abc12345' } as any,
  }),
  base('ep-script', 'Started by a script with a long pipeline', {
    source: { producer: 'new-epic-ui', startedBy: { kind: 'script', route: '/admin/macro/run', caller: { pipeline: PIPELINE, runId: 'r-1' } } } as any,
  }),
  base('ep-both', 'Slim row with both tags on it at once', {
    source: {
      producer: 'cross-project-feedback', fromCwd: '/home/user/Projects/another-project-with-long-name',
      startedBy: { kind: 'script', route: '/admin/macro/run', caller: { pipeline: PIPELINE } },
    } as any,
  }),
  base('ep-home', 'Project home builder page', { tag: 'project-home-builder' as any }),
  base('ep-long', LONG_TITLE),
  base('ep-queued', 'Queued row waiting for the scheduler'),
]

// 60 more ordinary rows: 20 running, 20 queued, 20 idle, with ages from minutes to months.
const GENERATED = Array.from({ length: 60 }, (_, i) =>
  base(`gen-${String(i).padStart(2, '0')}`, `Generated session ${i + 1} with an everyday sentence as its title`, {
    createdAt: at(i < 20 ? i * 3 + 1 : i < 40 ? i * 60 : i * 2880),
  }))
// Three of the idle ones wait on an answer, so the head bar has a "need you" count.
const NEEDS = GENERATED.slice(45, 48).map((e) => e.id)
const EPICS = [...WORST, ...GENERATED]

const events: Record<string, PromptSessionEvent[]> = {
  'ep-refuted': [{ id: 'ev1', promptSessionId: 'ep-refuted', at: at(30), kind: 'response', validation: 'refuted', text: 'refuted' } as any],
}

const jobs = [
  { id: 'j1', slug: '9001-queued', status: 'pending', sourcePromptId: 'ep-queued', cwd: CWD },
  ...GENERATED.slice(0, 40).map((e, i) => ({
    id: `jg${i}`, slug: `${9100 + i}-gen`, status: i < 20 ? 'running' : 'pending', sourcePromptId: e.id, cwd: CWD,
  })),
]

const macro = (id: string, label: string, extra: Partial<Macro> = {}): Macro => ({
  id, label, agentName: 'sm', tag: 'feature', prompt: `Run ${label}.`, projects: [CWD], surface: 'sessions',
  createdAt: at(9000), updatedAt: at(9000), ...extra,
})
const MACROS: Macro[] = [
  macro('m-long', 'Process every piece of new user feedback and report it all b'),
  macro('m-all', 'Release check', { projects: ['*'] }),
  macro('m-short', 'Fix'),
  macro('m-docs', 'Refresh the docs'),
  macro('m-triage', 'Triage failures'),
  macro('m-builtin', 'Weekly review', { builtin: true }),
  macro('m-elsewhere', 'Hidden in this project', { projects: ['/home/user/Projects/other'] }),
]
if (MACROS[0].label.length !== 60) throw new Error(`long hot key label is ${MACROS[0].label.length} characters`)

// Seeded before the first render; every hydrate is a no-op so nothing overwrites the fixture.
const noop = async () => {}
useEpicsPrefs.setState({ hydrate: noop, group: 'status', sort: 'recent', pins: { 'ep-long': true } })
useUiChromePrefs.setState({ hydrate: noop, hydrated: true, sidebarWidth: Number(location.hash.slice(1)) || 252 })
usePromptSessions.setState({
  hydrate: noop, hydrateArchived: noop, events,
  sessions: Object.fromEntries(EPICS.map((e) => [e.id, e])),
})
useChat.setState({
  chats: Object.fromEntries(NEEDS.map((id) => [id, { turns: [], running: false, queuedPosition: 0, ticketHistory: [{ status: 'needs-input' }] } as any])),
})
// Context at 20%, 50% and 85% of the window in turn, so ep-both and ep-long both carry a gauge.
useEpicUsage.setState({
  fetch: async () => [],
  usage: Object.fromEntries(EPICS.map((e, i) => [e.id, {
    inputTokens: 1000, outputTokens: 500, lastContext: [80_000, 200_000, 340_000][i % 3], contextWindow: 400_000,
  }])),
})
useScheduleState.setState({ snapshot: { jobs } as any })
useSessions.setState({
  tabs: [{
    id: 'tab-1', sessionId: 'tab-1', label: 'burrow', cwd: CWD, pid: null, status: 'dormant',
    exitCode: null, startupCommand: null, presetId: null, generation: 0,
  }],
  activeTabId: 'tab-1',
})
useLayout.setState({ navFace: 'project', epicsWorkspaceOpen: true })
useSessionSelection.setState({ selectedByCwd: { [CWD]: 'ep-worktree' } })

function fallback(target: any, path: string): any {
  return new Proxy(target, {
    get(t, k) {
      if (typeof k === 'symbol' || k in t) {
        const v = t[k as any]
        return v && typeof v === 'object' ? fallback(v, `${path}.${String(k)}`) : v
      }
      // Every subscription returns a synchronous unsubscribe, never a Promise.
      if (/^on[A-Z]/.test(k)) return () => () => {}
      return fallback(async () => undefined, `${path}.${String(k)}`)
    },
  })
}
;(window as any).api = fallback({
  agents: { listPersonas: async () => [] },
  app: { homeDir: async () => '/home/user', gitBranch: async () => 'feature/a-long-branch-name-that-has-to-truncate' },
  config: {
    listDir: async () => ({ ok: true, entries: [], error: null }),
    readJson: async () => ({ exists: false, data: null }),
  },
  macros: { list: async () => MACROS },
  schedule: { listPrds: async () => [], state: async () => ({ jobs }) },
}, '')

createRoot(document.getElementById('root')!).render(
  <div style={{ height: '100vh', display: 'flex' }}>
    <AlmanacSidebar active="terminal" onNavigate={() => {}} onNewSession={() => {}} />
    <div style={{ flex: 1 }} />
  </div>,
)
