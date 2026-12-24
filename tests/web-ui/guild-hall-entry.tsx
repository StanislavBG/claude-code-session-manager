// Bundle entry for the real-Chromium Guild Hall screenshot spec. Mounts the real Home page over a
// stub window.api (claude-config-entry pattern). location.hash picks the world:
//   #empty      no slot holders, no hold, no usage -> "No agents on the board".
//   #populated  the DESIGN_SPEC sample (design-mocks/guild-hall-modern/mock-logic.js): 7 holders in
//               4 rooms — Self (bilko-outreach, validator), session-manager (sm chat on a feature Epic,
//               plan-reviewer), burrow (dev-lead, validator), Other projects (1 unknown) — plus idle
//               projects Bilko, 3PMahjong, starry-night-2, Hatch-Day; slots 7/10; weekly 36% held at
//               threshold 27; session 27.2%; 48 outside quest rows + 1 needs-input chat
//               ticket on that Epic (49 quest rows; 'Needs me · 1').
import { createRoot } from 'react-dom/client'
import { Home } from '../../src/renderer/components/tabs/Home'
import { useScheduleState } from '../../src/renderer/state/scheduleState'
import { usePromptSessions } from '../../src/renderer/state/promptSessions'
import { useChat } from '../../src/renderer/state/chat'
import { useSessions } from '../../src/renderer/state/sessions'
import { useBilling } from '../../src/renderer/state/billing'

const populated = location.hash === '#populated'
const P = (name: string) => `/home/user/Projects/${name}`
const CWD = P('Self')
// Tab order = room order; rooms with no agents become the idle row in this order.
const PROJECTS = ['Self', 'session-manager', 'burrow', 'Bilko', '3PMahjong', 'starry-night-2', 'Hatch-Day']
const EPIC = 'epic-sm-1'
const at = new Date().toISOString()
const inDays = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString()

const job = (slug: string, project: string, agentType: string) => ({
  slug, title: `PRD ${slug}`, cwd: P(project), status: 'running', error: null, agentType,
})
const jobs = populated
  ? [
      job('201-outreach', 'Self', 'bilko-outreach'),
      job('202-validate', 'Self', 'validator'),
      job('203-plan-review', 'session-manager', 'plan-reviewer'),
      job('204-build', 'burrow', 'dev-lead'),
      job('205-validate', 'burrow', 'validator'),
    ]
  : []
// Slot order matches the mock's Slot 1..7; the last holder matches no job -> unknown / Other projects.
const holders = populated
  ? [
      { owner: 'scheduler:201-outreach', at },
      { owner: 'scheduler:202-validate', at },
      { owner: `chat:${EPIC}`, at },
      { owner: 'scheduler:203-plan-review', at },
      { owner: 'scheduler:204-build', at },
      { owner: 'scheduler:205-validate', at },
      { owner: 'scheduler:299-orphan', at },
    ]
  : []

const snapshot = {
  config: { firePolicy: 'when-available', utilizationThreshold: 90 },
  jobs, lastRunAt: null, nextReset: null, paused: null, utilization: populated ? 36 : 0,
  effectiveConcurrency: { value: 10, source: 'config' },
  effectiveUtilizationThreshold: populated ? 27 : null,
  utilizationHold: populated ? { window: 'seven_day', percent: 36, threshold: 27, resetsAt: inDays(3) } : null,
}

const billing = populated
  ? {
      kind: 'ok',
      data: {
        usage: {
          seven_day: { utilization: 36, resets_at: inDays(3) },
          five_hour: { utilization: 27.2, resets_at: new Date(Date.now() + 2 * 3_600_000).toISOString() },
        },
      },
    }
  : null

const needsItems = populated
  ? Array.from({ length: 48 }, (_, i) => ({
      app: 'kiln', id: `q${i + 1}`, title: i === 0 ? 'Pick a name for the new idea' : `Open question ${i + 1}`,
      why: 'Two candidates scored the same.', link: null, options: ['Ember', 'Anvil'], externalRef: null,
      status: 'open', answer: null, createdAt: at, updatedAt: at, answeredAt: null,
    }))
  : []

const ok = async () => ({ ok: true })
const api = {
  app: { homeDir: async () => '/home/user', cwd: async () => CWD, version: async () => '0.0.0' },
  config: {
    listDir: async () => [], readText: async () => ({ exists: false, text: '' }), exists: async () => false,
    watch: () => {}, unwatch: () => {}, onChanged: () => () => {},
  },
  schedule: {
    state: async () => snapshot,
    onState: () => () => {},
    onStall: () => () => {},
    sessionSlots: async () => ({ total: populated ? 10 : 5, inUse: holders.length, holders, min: 0, max: 10, default: 5, envOverride: false }),
    setConfig: ok,
    setSessionSlots: ok,
  },
  needsYou: { list: async () => ({ items: needsItems }), onChanged: () => () => {}, answer: ok, confirmTool: ok },
  promptSessions: { loadActiveIndex: async () => ({ ok: true, sessions: [] }) },
  billing: { fetch: async () => billing },
  logs: { write: () => {} },
  transcripts: { subscribe: async () => ({ ok: true, path: null }), unsubscribe: () => {}, onEvent: () => () => {}, buffer: async () => [] },
  shell: { open: ok },
}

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
;(window as any).api = fallback(api, '')

useScheduleState.setState({ snapshot: snapshot as any, loaded: true })
if (populated) {
  useBilling.setState({ data: billing as any })
  useSessions.setState({
    tabs: PROJECTS.map((name, i) => ({
      id: `tab-${i}`, sessionId: `sess-${i}`, label: name, cwd: P(name),
      pid: null, status: 'dormant', exitCode: null, startupCommand: null,
    })) as any,
  })
  usePromptSessions.setState({
    sessions: { [EPIC]: { id: EPIC, cwd: P('session-manager'), goalText: 'Plan the next release', status: 'active', agentType: 'sm', tag: 'feature' } as any },
  })
  useChat.setState({
    chats: { [EPIC]: { turns: [], running: true, queuedPosition: 0, started: true, stream: '', liveToolUses: [], queued: [],
      // One needs-input ticket -> buildNeedsYouRows yields one row with epicId = EPIC -> 'Needs me · 1'.
      ticketHistory: [{ id: 't-1', tabId: EPIC, cwd: P('session-manager'), status: 'needs-input', text: 'Which release branch should I cut?' }] } as any },
  })
}

createRoot(document.getElementById('root')!).render(
  <div style={{ height: '100vh' }}>
    <Home />
  </div>,
)
