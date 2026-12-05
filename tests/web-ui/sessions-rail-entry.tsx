// Bundle entry for the real-Chromium sessions-rail spec (sessions-rail-shots.spec.ts).
// Mounts the real EpicQueueControls (so the real filter bar + footer render inside EpicQueue)
// over a stub window.api, with worst-case fixture rows. Density comes from location.hash
// ('#compact' | '#comfortable') and is set through useEpicsPrefs. Nothing touches a real disk.
import { createRoot } from 'react-dom/client'
import { EpicQueueControls } from '../../src/renderer/components/epics/EpicQueueControls'
import { useEpicsPrefs } from '../../src/renderer/state/epicsPrefs'
import { useUiChromePrefs } from '../../src/renderer/state/uiChromePrefs'
import type { PromptSession, PromptSessionEvent } from '../../src/renderer/state/promptSessions'
import type { EpicSnapshots } from '../../src/renderer/lib/epicDerive'

const CWD = '/home/user/Projects/burrow'
const NOW = Date.parse('2026-12-05T18:00:00Z')
const at = (minAgo: number) => new Date(NOW - minAgo * 60_000).toISOString()
const LONG_BRANCH = 'sm-epic/' + 'worktree-branch-name-that-keeps-going-and-going-x'.padEnd(52, 'z')
const LONG_TITLE = 'A'.repeat(40) + 'Unbrokentitlewithnospacesatallthatmustnotpushtherailsideways' + 'B'.repeat(20)
const PIPELINE = 'pipeline-with-a-really-long-name-forty-c'.slice(0, 40)

const base = (id: string, title: string, extra: Partial<PromptSession> = {}): PromptSession => ({
  id, cwd: CWD, goalText: `${title}\n\nGoal body for ${id}.`, claudeSessionId: `cs-${id}`,
  status: 'active', createdAt: at(120), completedAt: null, tag: 'feature', ...extra,
})

const EPICS: PromptSession[] = [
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
  base('ep-both', 'Compact row with both tags on it', {
    source: {
      producer: 'cross-project-feedback', fromCwd: '/home/user/Projects/another-project-with-long-name',
      startedBy: { kind: 'script', route: '/admin/macro/run', caller: { pipeline: PIPELINE } },
    } as any,
  }),
  base('ep-home', 'Project home builder page', { tag: 'project-home-builder' as any }),
  base('ep-long', LONG_TITLE),
  base('ep-queued', 'Queued row waiting for the scheduler'),
]

const events: Record<string, PromptSessionEvent[]> = {
  'ep-refuted': [{ id: 'ev1', promptSessionId: 'ep-refuted', at: at(30), kind: 'response', validation: 'refuted', text: 'refuted' } as any],
}

const snapshots: EpicSnapshots = {
  sessions: Object.fromEntries(EPICS.map((e) => [e.id, e])),
  chats: {},
  jobs: [{ id: 'j1', slug: '9001-queued', status: 'pending', sourcePromptId: 'ep-queued' } as any],
  prds: [],
  events,
}

const compact = location.hash === '#compact'
useEpicsPrefs.setState({ hydrate: async () => {}, compact, group: 'status', sort: 'recent', pins: {} })
useUiChromePrefs.setState({ hydrate: async () => {} } as any)

function fallback(target: any, path: string): any {
  return new Proxy(target, {
    get(t, k) {
      if (typeof k === 'symbol' || k in t) {
        const v = t[k as any]
        return v && typeof v === 'object' ? fallback(v, `${path}.${String(k)}`) : v
      }
      console.warn(`[stub-api] unmodelled window.api${path}.${String(k)}`)
      return fallback(async () => undefined, `${path}.${String(k)}`)
    },
  })
}
;(window as any).api = fallback({
  agents: { listPersonas: async () => [], onChanged: () => () => {} },
  macros: { list: async () => [], onChanged: () => () => {} },
}, '')

createRoot(document.getElementById('root')!).render(
  <div style={{ height: '100vh', display: 'flex' }}>
    <EpicQueueControls cwd={CWD} epics={EPICS} snapshots={snapshots} events={events} selectedId="ep-worktree" onSelect={() => {}} onNew={() => {}} now={NOW} />
    <div style={{ flex: 1 }} />
  </div>,
)
