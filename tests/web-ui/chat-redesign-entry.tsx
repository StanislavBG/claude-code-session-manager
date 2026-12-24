// Bundle entry for chat-redesign-shots.spec.ts. Mounts the REAL EpicDetail + EpicComposer, inside the workspace's panel frame, for a sample
// Epic shaped like the chat-redesign design scenarios (design-mocks/chat-redesign/renders/02–10), with
// useChat / usePromptSessions seeded before render and window.api stubbed (every on* = no-op unsubscribe).
import { createRoot } from 'react-dom/client'
import { ChatPanelFrame, ChatPanelHost, ChatPanelProvider } from '../../src/renderer/components/chat/ChatPanel'
import { EpicDetail } from '../../src/renderer/components/epics/EpicDetail'
import { EpicComposer } from '../../src/renderer/components/epics/EpicComposer'
import { useChat, type ChatTurn, type PromptTicket, type TabChat } from '../../src/renderer/state/chat'
import { usePromptSessions, type PromptSession, type PromptSessionEvent } from '../../src/renderer/state/promptSessions'
import type { EpicSnapshots } from '../../src/renderer/lib/epicDerive'

const EPIC = 'ep-redesign'
const SID = 'cs-redesign'
const CWD = '/home/user/Projects/self'
const T0 = Date.parse('2026-12-18T17:00:00Z')
const at = (min: number) => T0 + min * 60_000
const iso = (min: number) => new Date(at(min)).toISOString()
const TITLE = 'A tool Self marks public in tool-risk.json was callable by a subagent in a headless Portfolio macro run'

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
  artifacts: { list: async () => ({ ok: true, artifacts: ['plan.md', 'notes.md'].map((name) => ({ name, ownerId: EPIC, epicTitle: TITLE, kind: 'doc', size: 2048, createdAt: iso(9) })) }) },
  schedule: { listPrds: async () => [] },
  config: { readJson: async () => ({ ok: true, exists: false, raw: '', data: null, mtimeMs: 0 }) },
  transcripts: {
    readRef: async () => ({ ok: false }),
    subscribe: async () => ({ ok: true }),
    buffer: async () => [],
    unsubscribe: async () => undefined,
  },
}, '')

const tool = (id: string, label: string, detail: string) => ({ id, kind: 'tool' as const, label, detail })
const LONG_REPLY = [
  '## Root cause',
  '',
  'The headless Portfolio macro run spawns its subagent with the **parent\'s** tool list, and `tool-risk.json` is only consulted for the top-level job. A tool Self marks `public` therefore stayed callable one level down.',
  '',
  '1. `src/main/lib/toolRisk.cjs` resolves marks per job, not per spawned agent.',
  '2. The subagent launcher copies `allowedTools` verbatim.',
  '3. No test covered a nested spawn.',
  '',
  '## Fix',
  '',
  'Resolve the marks once per spawn and pass the filtered list down; add a nested-spawn test. '.repeat(4),
].join('\n')

const turns: ChatTurn[] = [
  { id: 'u1', role: 'user', at: at(0), text: `${TITLE}. Screenshot attached: /home/user/Projects/self/session-manager-operations/prompt-sessions/attachments/1ix0dbmw9td-image.png` },
  { id: 'th1', role: 'event', kind: 'content_thinking', at: at(1), text: 'Checking how tool-risk marks reach a subagent…', signal: { text: 'Checking how tool-risk marks reach a subagent spawned inside a headless macro run.' } as any },
  {
    id: 'a1', role: 'assistant', at: at(2), text: 'I read the risk resolver, searched for every spawn site, ran the existing tests and wrote a failing nested-spawn test.',
    toolUses: [
      tool('r1', 'Read', 'src/main/lib/toolRisk.cjs'),
      tool('g1', 'Grep', 'allowedTools src/main'),
      tool('b1', 'Bash', 'npx vitest run src/main/lib/__tests__/toolRisk.test.ts'),
      tool('w1', 'Write', 'src/main/lib/__tests__/toolRisk.nested.test.ts'),
    ],
  },
  { id: 'tu1', role: 'event', kind: 'tool_use', at: at(3), text: 'Bash', signal: { tool: { kind: 'tool', label: 'Bash' } } as any },
  { id: 'q1', role: 'question', at: at(5), text: 'Should a subagent inherit marks from the parent job, or resolve its own from its persona?', questions: ['Should a subagent inherit marks from the parent job, or resolve its own from its persona?'] },
  { id: 'u2', role: 'user', at: at(7), text: 'Resolve its own from its persona.' },
  { id: 'a2', role: 'assistant', at: at(9), text: LONG_REPLY, outcome: 'PRD ready for review',
    toolUses: [
      { ...tool('r2', 'Read', 'src/main/lib/toolRisk.cjs'), result: 'module.exports = { resolveMarks, … }' },
      { ...tool('g2', 'Grep', 'spawnSubagent src/main'), result: 'src/main/lib/subagent.cjs:42: spawnSubagent(job, allowedTools)' },
      { ...tool('b2', 'Bash', 'npx vitest run src/main/lib/__tests__/toolRisk.nested.test.ts'), result: '1 failed | 0 passed' },
    ],
  },
]

const ticket = (id: string, status: PromptTicket['status'], text: string): PromptTicket =>
  ({ id, tabId: EPIC, sessionId: SID, cwd: CWD, text, status, createdAt: at(10) })

// Scene seeds by location.hash: '#open-question' = q1 still open (no later user turn, idle);
// '#streaming' = a running turn with streamed text and one live tool, so LiveStep renders below the text.
const scene = location.hash.slice(1)
const sceneTurns = scene === 'open-question' ? turns.slice(0, turns.findIndex((t) => t.id === 'q1') + 1) : turns
const chat = {
  turns: sceneTurns, running: true, queuedPosition: 0, started: true,
  stream: 'Writing the nested-spawn fix…', liveToolUses: [tool('l1', 'Edit', 'src/main/lib/toolRisk.cjs')], lastEventKind: 'tool',
  queue: [ticket('t-q1', 'queued', 'Also add a doc note in tool-risk.md')],
  activeTicket: ticket('t-a', 'running', 'Implement the fix'),
  ticketHistory: [],
} as unknown as TabChat
if (scene === 'open-question') Object.assign(chat, { running: false, stream: '', liveToolUses: [], activeTicket: null, queue: [], lastEventKind: undefined })
if (scene === 'streaming') Object.assign(chat, { running: true, stream: 'Running the toolRisk suites to confirm the nested-spawn fix…', liveToolUses: [{
  ...tool('l1', 'Bash', 'npx vitest run src/main/lib/__tests__/toolRisk.nested.test.ts src/main/lib/__tests__/toolRisk.test.ts --reporter=verbose --no-coverage --pool=forks'),
  startedAt: Date.now() - 180_000, // computed at load so the elapsed timer reads 3:xx
}] })

const ev = (id: string, min: number, caused: string | null, extra: Partial<PromptSessionEvent>): PromptSessionEvent =>
  ({ id, promptSessionId: EPIC, causedByEventId: caused, at: iso(min), kind: 'response', ...extra }) as PromptSessionEvent
const events: PromptSessionEvent[] = [
  ev('e0', 0, null, { kind: 'prompt', text: TITLE }),
  // Open question: updates land before the first assistant turn (a1, at(2)) so 'N updates' renders above Claude's reply (render 03).
  ev('e1', scene === 'open-question' ? 0.5 : 11, 'e0', { prdSlug: '5901-nested-spawn-risk', text: 'Gate failed: toolRisk.nested.test.ts — 1 failing check', outcome: 'failed' }),
  ev('e2', scene === 'open-question' ? 1 : 14, 'e1', { prdSlug: '5901-nested-spawn-risk', text: 'Gate passed: all checks green', outcome: 'completed' }),
]

const epic = {
  id: EPIC, cwd: CWD, goalText: TITLE, claudeSessionId: SID, status: 'active',
  createdAt: iso(0), completedAt: null, tag: 'bug', agentType: 'architect',
} as unknown as PromptSession

useChat.setState({ chats: { [EPIC]: chat }, hydratedTabs: { [EPIC]: true } })
usePromptSessions.setState({ sessions: { [EPIC]: epic }, events: { [EPIC]: events } } as any)

const snapshots: EpicSnapshots = { sessions: { [EPIC]: epic }, chats: { [EPIC]: chat }, jobs: [], prds: [], events: { [EPIC]: events } }

createRoot(document.getElementById('root')!).render(
  <div style={{ height: '100vh', display: 'flex' }}>
    <ChatPanelProvider scopeId={EPIC} sessionId={EPIC} cwd={CWD}>
      <ChatPanelFrame panel={<ChatPanelHost linkRoot={CWD} />}>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="min-h-0 flex-1 flex flex-col">
            <EpicDetail promptSession={epic} onQuote={() => {}} />
          </div>
          <EpicComposer epic={epic} snapshots={snapshots} />
        </div>
      </ChatPanelFrame>
    </ChatPanelProvider>
  </div>,
)
