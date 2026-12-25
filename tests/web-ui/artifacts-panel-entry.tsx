// Bundle entry for artifacts-panel-shots.spec.ts. Mounts the REAL EpicsWorkspace beside the real project
// sidebar, over a stub window.api holding 300 artifacts across 12 sessions. The spec's bundle points
// smfileUrl at http://fx.test/smfile/<path>, which it answers with small fixture files. Nothing touches a real disk.
import { createRoot } from 'react-dom/client'
import { AlmanacSidebar } from '../../src/renderer/components/layout/AlmanacSidebar'
import { EpicsWorkspace } from '../../src/renderer/components/epics/EpicsWorkspace'
import { useChatPanelStore } from '../../src/renderer/state/chatPanel'
import { useChat, type ChatTurn, type TabChat } from '../../src/renderer/state/chat'
import { useEpicsPrefs } from '../../src/renderer/state/epicsPrefs'
import { useLayout } from '../../src/renderer/state/layout'
import { useSessions } from '../../src/renderer/state/sessions'
import { useSessionSelection } from '../../src/renderer/state/sessionSelection'
import { useUiChromePrefs } from '../../src/renderer/state/uiChromePrefs'
import { usePromptSessions, type PromptSession } from '../../src/renderer/state/promptSessions'
import type { ArtifactEntry } from '../../src/preload/api'

const CWD = '/home/user/Projects/burrow'
const NOW = Date.now()
const at = (minAgo: number) => new Date(NOW - minAgo * 60_000).toISOString()
const SESSIONS = 12
const PER_SESSION = 25 // 12 × 25 = 300

const epicId = (i: number) => `ep-${String(i).padStart(2, '0')}`
const title = (i: number) =>
  i === 0 ? 'Quarterly report pack with charts, a walkthrough video and every source table attached' : `Session ${i} with an everyday sentence as its title`

const EPICS: PromptSession[] = Array.from({ length: SESSIONS }, (_, i) => ({
  id: epicId(i), cwd: CWD, goalText: `${title(i)}\n\nGoal body for session ${i}.`, claudeSessionId: `cs-${epicId(i)}`,
  status: 'active', createdAt: at(60 + i * 600), completedAt: null, tag: 'feature',
}))

// The first four rows of a session are the ones the spec opens; the rest are filler of every kind.
const LONG = 'unbroken-artifact-name-that-must-truncate-'.repeat(4)
const HEAD: [string, string, string][] = [
  ['report.html', 'doc', 'Quarterly report'],
  ['notes.md', 'doc', 'Release notes'],
  ['chart.png', 'image', 'Report chart'],
  ['walkthrough.webm', 'video', 'Report walkthrough'],
  [`${LONG}.html`, 'doc', ''],
  ['long.png', 'image', `Report image ${'with a very long human title '.repeat(6)}`],
]
const TAIL: [string, string][] = [['html', 'doc'], ['png', 'image'], ['webm', 'video'], ['mp3', 'audio'], ['csv', 'data'], ['zip', 'other']]
const ARTIFACTS: ArtifactEntry[] = EPICS.flatMap((e, s) =>
  Array.from({ length: PER_SESSION }, (_, i): ArtifactEntry => {
    const [ext, tailKind] = TAIL[i % TAIL.length]
    const [name, kind, label] = HEAD[i] ?? [`output-${i}.${ext}`, tailKind, `Output ${i} of session ${s}`]
    return { name, kind, title: label || null, size: 1500 + i * 997, createdAt: at(s * 600 + i * 7 + 1), ownerId: e.id, epicTitle: title(s) }
  }))
if (ARTIFACTS.length !== 300) throw new Error(`fixture has ${ARTIFACTS.length} artifacts`)

const MARKDOWN = [
  '# Release notes', '', 'Fixture markdown body: the panel shows this text.', '',
  '| Area | Before | After |', '| --- | --- | --- |', '| Sidebar | two columns | one |', '| Artifacts | in the file explorer | in the panel |', '',
  '```', `const wide = '${'x'.repeat(160)}'`, '```', '', 'A closing paragraph with ordinary words that wraps. '.repeat(12),
].join('\n')

const turns: ChatTurn[] = [
  { id: 'u1', role: 'user', at: NOW - 50 * 60_000, text: 'Build the quarterly report pack.' },
  { id: 'a1', role: 'assistant', at: NOW - 40 * 60_000, text: `## Report pack\n\n${'The report, its chart and the walkthrough video are ready to read. '.repeat(8)}\n\n1. Report\n2. Chart\n3. Walkthrough` },
  { id: 'u2', role: 'user', at: NOW - 30 * 60_000, text: 'Add the release notes too.' },
  { id: 'a2', role: 'assistant', at: NOW - 20 * 60_000, text: 'Added `notes.md` to the pack.' },
]
const chat = {
  turns, running: false, queuedPosition: 0, started: true, stream: '', liveToolUses: [], queue: [], activeTicket: null, ticketHistory: [],
} as unknown as TabChat

// Seeded before the first render; every hydrate is a no-op so nothing overwrites the fixture.
const noop = async () => {}
useEpicsPrefs.setState({ hydrate: noop })
// `#width=320` opens the panel at that width; without it the default applies.
const panelWidth = Number(/width=(\d+)/.exec(location.hash)?.[1])
useUiChromePrefs.setState({ hydrate: noop, hydrated: true, sidebarWidth: 252, ...(panelWidth ? { rightPanelWidth: panelWidth } : {}) })
usePromptSessions.setState({ hydrate: noop, hydrateArchived: noop, events: {}, sessions: Object.fromEntries(EPICS.map((e) => [e.id, e])) })
useChat.setState({ chats: { [epicId(0)]: chat }, hydratedTabs: { [epicId(0)]: true } })
useSessions.setState({
  tabs: [{
    id: 'tab-1', sessionId: 'tab-1', label: 'burrow', cwd: CWD, pid: null, status: 'dormant',
    exitCode: null, startupCommand: null, presetId: null, generation: 0,
  }],
  activeTabId: 'tab-1',
})
useLayout.setState({ navFace: 'project', epicsWorkspaceOpen: true, focusedPanelId: 'terminal' })
useSessionSelection.setState({ selectedByCwd: { [CWD]: epicId(0) } })
// Lets the spec open file tabs, which otherwise come from cards in the chat.
;(window as any).openFileTab = (label: string, kind: 'image' | 'video' | 'doc') =>
  useChatPanelStore.getState().openItem(epicId(0), { id: label, label, kind, path: `${CWD}/${label}` })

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
  app: { homeDir: async () => '/home/user', gitBranch: async () => 'main' },
  artifacts: { list: async () => ({ ok: true, artifacts: ARTIFACTS }) },
  config: {
    exists: async () => true,
    listDir: async () => ({ ok: true, entries: [], error: null }),
    readJson: async () => ({ ok: true, exists: false, raw: '', data: null, mtimeMs: 0 }),
  },
  files: { read: async () => ({ ok: true, text: MARKDOWN, size: MARKDOWN.length }) },
  macros: { list: async () => [] },
  pty: {
    alive: async () => [],
    onData: (_id: string, cb: (data: string) => void) => {
      const t = setTimeout(() => cb('Claude Code\r\n\r\n> Terminal fixture line\r\n'), 0)
      return () => clearTimeout(t)
    },
    spawn: async () => ({ reattached: true }), // so no launch command is typed
  },
  schedule: { listPrds: async () => [], state: async () => ({ jobs: [] }) },
  transcripts: { usageFor: async () => ({}), readRef: async () => ({ ok: false }), subscribe: async () => ({ ok: true }), buffer: async () => [], unsubscribe: async () => undefined },
}, '')

createRoot(document.getElementById('root')!).render(
  <div style={{ height: '100vh', display: 'flex' }}>
    <AlmanacSidebar active="terminal" onNavigate={() => {}} onNewSession={() => {}} />
    <div data-testid="page" style={{ flex: 1, minWidth: 0 }}><EpicsWorkspace /></div>
  </div>,
)
