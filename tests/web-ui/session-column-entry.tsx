// Bundle entry for session-column-shots.spec.ts. Mounts the REAL session page (ChatPanelFrame + EpicDetail + approval bar or
// composer) the way EpicsWorkspace does, beside a stand-in sidebar. Scene by location.hash: '#proposed' = a proposal from
// another project, waiting for approval; anything else = an active session mid-turn. Sample data only.
import { createRoot } from 'react-dom/client'
import { ChatPanelFrame, ChatPanelHost, ChatPanelProvider } from '../../src/renderer/components/chat/ChatPanel'
import { EpicApprovalBar } from '../../src/renderer/components/epics/EpicApprovalBar'
import { EpicComposer } from '../../src/renderer/components/epics/EpicComposer'
import { EpicDetail } from '../../src/renderer/components/epics/EpicDetail'
import type { EpicSnapshots } from '../../src/renderer/lib/epicDerive'
import { useChat, type ChatTurn, type TabChat } from '../../src/renderer/state/chat'
import { usePromptSessions, type PromptSession, type PromptSessionEvent } from '../../src/renderer/state/promptSessions'

const EPIC = 'ep-column'
const SID = 'cs-column'
const CWD = '/home/user/Projects/orchard'
const T0 = Date.parse('2026-12-18T17:00:00Z')
const at = (min: number) => T0 + min * 60_000
const iso = (min: number) => new Date(at(min)).toISOString()
const proposed = location.hash === '#proposed'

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
  shell: { open: async () => ({ ok: true }) },
  artifacts: { list: async () => ({ ok: true, artifacts: [] }) },
  schedule: { listPrds: async () => [] },
  config: { readJson: async () => ({ ok: true, exists: false, raw: '', data: null, mtimeMs: 0 }) },
  desktop: { getSettings: async () => ({ ok: false }) },
  transcripts: {
    readRef: async () => ({ ok: false }),
    subscribe: async () => ({ ok: true }),
    buffer: async () => [],
    unsubscribe: async () => undefined,
  },
}, '')

const LONG = 'The harvest report reads the basket weights twice, once per row and once per page, so a long season takes minutes to open. '
const LONG_REPLY = [
  '## Weights are read twice', '', LONG.repeat(3), '',
  '1. `src/report/rows.ts` loads the weights for every row.',
  '2. `src/report/page.ts` loads them again for the total.', '',
  LONG.repeat(5),
].join('\n')

const tool = (id: string, label: string, detail: string, result: string) => ({ id, kind: 'tool' as const, label, detail, result })
const turns: ChatTurn[] = proposed ? [] : [
  { id: 'u1', role: 'user', at: at(0), text: 'The harvest report is slow to open. Find out why.' },
  {
    id: 'a1', role: 'assistant', at: at(4), text: LONG_REPLY,
    toolUses: [
      tool('r1', 'Read', 'src/report/rows.ts', 'export function rows(season) { return season.baskets.map((basket) => weigh(basket, season.scale)) }'),
      tool('g1', 'Grep', 'loadWeights src/report src/season src/baskets --include=*.ts', 'src/report/page.ts:42: const weights = await loadWeights(season.id, { fresh: true, units: "kg" })'),
      tool('b1', 'Bash', 'npx vitest run src/report', '12 passed'),
    ],
  },
  { id: 'u2', role: 'user', at: at(6), text: 'Good. Read them once.' },
]

const chat = {
  turns, running: !proposed, queuedPosition: 0, started: !proposed,
  stream: proposed ? '' : 'Moving the read up to the page…', liveToolUses: [], queue: [], activeTicket: null, ticketHistory: [],
} as unknown as TabChat

const epic = {
  id: EPIC, cwd: CWD, claudeSessionId: SID, createdAt: iso(0), completedAt: null, tag: 'bug', agentType: 'sm',
  goalText: 'The harvest report takes minutes to open on a long season',
  status: proposed ? 'proposed' : 'active',
  ...(proposed ? {
    source: {
      producer: 'cross-project-feedback',
      fromCwd: '/home/user/Projects/sample',
      fromEpicId: 'ep-sender',
      replyTo: { cwd: '/home/user/Projects/sample', epicId: 'ep-sender', claudeSessionId: 'cs-sender' },
      proposal: {
        ask: 'Read the basket weights once per report, not once per row.',
        motivation: LONG.repeat(4).trim(),
        where: ['src/report/rows.ts', 'src/report/page.ts'],
        plan: ['Load the weights in the page.', 'Pass them to every row.'],
        acceptanceCriteria: ['A season of 5,000 baskets opens in under two seconds.', 'The totals do not change.'],
        outOfScope: ['The look of the report'],
        ownerQuote: null, originAsk: null, series: null,
      },
    },
  } : {}),
} as unknown as PromptSession

const events: PromptSessionEvent[] = proposed ? [] : [
  { id: 'e0', promptSessionId: EPIC, causedByEventId: null, at: iso(0), kind: 'prompt', text: epic.goalText } as PromptSessionEvent,
]

useChat.setState({ chats: { [EPIC]: chat }, hydratedTabs: { [EPIC]: true } })
usePromptSessions.setState({ sessions: { [EPIC]: epic }, events: { [EPIC]: events } } as any)

const snapshots: EpicSnapshots = { sessions: { [EPIC]: epic }, chats: { [EPIC]: chat }, jobs: [], prds: [], events: { [EPIC]: events } }

createRoot(document.getElementById('root')!).render(
  <div style={{ height: '100vh', display: 'flex' }}>
    <ChatPanelProvider scopeId={EPIC} sessionId={EPIC} cwd={CWD}>
      <ChatPanelFrame
        list={<div data-testid="stand-in-sidebar" className="border-r border-line bg-bg-elev" style={{ width: 324, flexShrink: 0 }} />}
        panel={<ChatPanelHost linkRoot={CWD} />}
      >
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <EpicDetail promptSession={epic} onQuote={() => {}} />
          {proposed
            ? <EpicApprovalBar epic={epic} />
            : <EpicComposer epic={epic} snapshots={snapshots} quote={LONG} onClearQuote={() => {}} />}
        </div>
      </ChatPanelFrame>
    </ChatPanelProvider>
  </div>,
)
