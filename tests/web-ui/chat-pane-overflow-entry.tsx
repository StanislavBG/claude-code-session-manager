// Bundle entry for chat-pane-overflow-shots.spec.ts. Mounts EpicDetail's real scroller classes +
// EPIC_FEED_COLUMN_CLASS holding the real Turn and EpicQueuePanel with 300+ char unbroken content.
import { createRoot } from 'react-dom/client'
import { Turn } from '../../src/renderer/components/ChatTranscriptTurn'
import { EpicQueuePanel } from '../../src/renderer/components/epics/EpicQueuePanel'
import { EPIC_FEED_COLUMN_CLASS } from '../../src/renderer/components/epics/feedColumn'
import type { ChatTurn, PromptTicket, TabChat } from '../../src/renderer/state/chat'

const LONG = 'x'.repeat(40) + 'Unbrokentokenwithnospaces'.repeat(12) + 'y'.repeat(40)
const AT = Date.parse('2026-12-05T18:00:00Z')
const CWD = '/home/user/Projects/burrow'

function fallback(target: any, path: string): any {
  return new Proxy(target, {
    get(t, k) {
      if (typeof k === 'symbol' || k in t) {
        const v = t[k as any]
        return v && typeof v === 'object' ? fallback(v, `${path}.${String(k)}`) : v
      }
      return fallback(async () => undefined, `${path}.${String(k)}`)
    },
  })
}
;(window as any).api = fallback({
  shell: { open: async () => ({ ok: true }) },
  transcripts: { readRef: async () => ({ ok: false }) },
}, '')

const turns: ChatTurn[] = [
  { id: 'a1', role: 'assistant', text: `Here is the answer: ${LONG} and the rest of the prose.`, at: AT },
  { id: 'q1', role: 'event', kind: 'queue-operation', text: LONG, at: AT, signal: { value: 'enqueue', text: LONG } },
  { id: 't1', role: 'event', kind: 'tool_use', text: LONG, at: AT, signal: { tool: { kind: 'tool', label: LONG } } },
  { id: 'u1', role: 'user', text: 'so', at: AT },
]

// Collapsible tool strip (fb_mxr85eyp follow-up): expanded chips must stay inside the pane too.
const stripTurn: ChatTurn = {
  id: 'a2', role: 'assistant', text: 'Done.', at: AT,
  toolUses: [{ id: 'tu1', kind: 'tool', label: LONG, detail: LONG }, { id: 'tu2', kind: 'mcp', label: 'Read', detail: '' }],
}

const ticket = (id: string, status: PromptTicket['status']): PromptTicket =>
  ({ id, tabId: 'ep', sessionId: 'cs', cwd: CWD, text: LONG, status, createdAt: AT })
const chat = { activeTicket: ticket('t-active', 'running'), queue: [ticket('t-q1', 'queued')], ticketHistory: [] } as unknown as TabChat

createRoot(document.getElementById('root')!).render(
  <div style={{ height: '100vh', display: 'flex' }}>
    <div style={{ width: 352, flexShrink: 0 }} />
    <div className="flex min-w-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-5 py-5" data-testid="epic-detail-body">
        <div className={EPIC_FEED_COLUMN_CLASS} data-testid="epic-feed-column">
          {turns.map((t) => <Turn key={t.id} turn={t} cwd={CWD} tabId="ep" sessionId="cs" />)}
          <Turn turn={stripTurn} cwd={CWD} tabId="ep" sessionId="cs" toolStripVariant="collapsible" />
          <EpicQueuePanel chat={chat} />
        </div>
      </div>
    </div>
  </div>,
)
