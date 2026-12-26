/**
 * Home — the Guild Hall (route `overview`): a scrolling DOM page (DESIGN_SPEC
 * guild-hall-modern) — header with search, Quest board and Start agent, the
 * usage hold banner, stat cards, the Guild board (one column per room, one card
 * per slot holder; lib/guildBoard.ts) and the Idle projects row.
 *
 * The Quest board is a collapsible right-hand panel holding the Needs-you list
 * (lib/homeNeedsYou.ts). Refresh model: `useDashboardRefresh` re-reads sources
 * each time the page is opened (at most every 30 s); a failure set toasts once.
 */

import { memo, useMemo, useEffect, useState, type ReactNode } from 'react'
import type { NavKey } from '../../lib/navKey'
import { useScheduleState } from '../../state/scheduleState'
import { usePromptSessions } from '../../state/promptSessions'
import { useChatSignals } from '../../lib/useChatSignals'
import { useKnownProjects } from '../../lib/useKnownProjects'
import { buildNeedsYouRows, TOOL_CONFIRM_APP, type NeedsYouRow } from '../../lib/homeNeedsYou'
import { useOutsideNeedsYou } from '../../lib/useOutsideNeedsYou'
import { usePanelFocus } from '../../lib/panelFocus'
import { useDashboardRefresh } from '../../lib/useDashboardRefresh'
import { useChatPanelStore } from '../../state/chatPanel'
import { openProjectSession, openProjectTab } from '../../lib/homeOpenProject'
import { useSessionSlots } from '../../lib/useSessionSlots'
import { guildRooms, holderCwd } from '../../lib/guildRooms'
import { useSessions, groupTabsByCwd } from '../../state/sessions'
import { useLayout } from '../../state/layout'
import { useLive, type LiveTab } from '../../state/live'
import { useChat, type TabChat } from '../../state/chat'
import { Z } from '../../lib/zLayers'
import { usePagedList } from '../../lib/usePagedList'
import { Pager } from '../ui/Pager'
import { AgentSprite } from './home/AgentSprite'
import { GuildHoldBanner, GuildStatCards } from './home/GuildUsageRow'
import { buildGuildBoard, filterGuildBoard, type GuildBoardFilter, type BoardAgent } from '../../lib/guildBoard'
import { isAgentName } from '../../lib/missionTag'
import { toast } from '../../state/toast'
import type { ScheduleJob } from '../../../preload/api'

const EMPTY_JOBS: ScheduleJob[] = []
const EMPTY_HOLDERS: { owner: string; at: string }[] = []

interface HomeProps {
  onNavigate?: (k: NavKey) => void
  /** App's New Session flow (handleNewSession → StartProjectDialog). */
  onNewSession?: () => void
}

function HomeComponent({ onNavigate, onNewSession }: HomeProps) {
  const { rows: needsRows, answer: answerOutside, reloadOutside } = useNeedsYouRows()
  const focused = usePanelFocus()
  const { projects } = useKnownProjects()
  const cwdsKey = useMemo(() => [...new Set(projects.map((p) => p.cwd))].join('\n'), [projects])
  const cwds = useMemo(() => (cwdsKey ? cwdsKey.split('\n') : []), [cwdsKey])
  const { failedSources } = useDashboardRefresh({ focused, cwds, extra: reloadOutside })
  // One toast per distinct failure set — never on every render.
  const failedKey = failedSources.join(', ')
  useEffect(() => {
    if (failedKey) toast.error(`Refresh failed: ${failedKey}`)
  }, [failedKey])
  const [questOpen, setQuestOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<GuildBoardFilter>('all')

  const slots = useSessionSlots()
  const jobs = useScheduleState((s) => s.snapshot?.jobs) ?? EMPTY_JOBS
  const chats = useChatSignals()
  const sessions = usePromptSessions((s) => s.sessions)
  const holders = slots?.holders ?? EMPTY_HOLDERS
  const allTabs = useSessions((s) => s.tabs)
  const projectTabs = useMemo(() => groupTabsByCwd(allTabs).map((g) => g.tabs[0]), [allTabs])
  const liveStore = useLive((s) => s.tabs)
  const liveTabs = useMemo(
    () => Object.values(liveStore).map((t) => ({ tabId: t.tabId, cwd: t.cwd, sessionUuid: t.sessionUuid, lastEventAt: t.lastEventAt })),
    [liveStore],
  )
  const now = useGuildNow(focused)
  const rooms = useMemo(
    () => guildRooms({ tabs: projectTabs, holders, jobs, chats, epics: sessions, liveTabs, now }),
    [projectTabs, holders, jobs, chats, sessions, liveTabs, now],
  )
  const owners = useMemo(
    () => rooms.flatMap((r) => r.roster.flatMap((e) => e.owners)).join('\n'),
    [rooms],
  )
  // Read useChat.getState() keyed on the chat signals — never per streamed token.
  const steps = useMemo(
    () => guildSteps(owners ? owners.split('\n') : [], { jobs, live: liveStore, chats: useChat.getState().chats }),
    [owners, jobs, liveStore, chats],
  )
  const board = useMemo(
    () => buildGuildBoard({ rooms, holders, needsRows, jobs, epics: sessions, liveTabs, steps }),
    [rooms, holders, needsRows, jobs, sessions, liveTabs, steps],
  )
  const shown = useMemo(() => filterGuildBoard(board, { filter, query }), [board, filter, query])
  const segmentColors = useMemo(() => {
    const colorOf = new Map<string, string>()
    for (const r of board.rooms) for (const a of r.agents) colorOf.set(a.owner, a.roomColor)
    return holders.map((h) => colorOf.get(h.owner) ?? '')
  }, [board, holders])

  const subKey = projectTabs.map((t) => `${t.id}\u0000${t.cwd}\u0000${t.sessionId}`).join('\u0001')
  useEffect(() => {
    if (!focused || !subKey) return
    const subs = subKey.split('\u0001').map((r) => r.split('\u0000'))
    const live = useLive.getState()
    for (const [id, cwd, sid] of subs) live.subscribe(id, cwd, sid)
    return () => {
      const l = useLive.getState()
      for (const [id] of subs) l.unsubscribe(id)
    }
  }, [focused, subKey])

  const openAgent = (a: BoardAgent) => {
    const cwd = holderCwd(a.owner, {
      jobs: useScheduleState.getState().snapshot?.jobs ?? EMPTY_JOBS,
      epics: usePromptSessions.getState().sessions,
    })
    if (a.owner.startsWith('chat:')) {
      openProjectSession(a.owner.slice('chat:'.length), cwd)
      onNavigate?.('terminal')
    } else if (a.owner.startsWith('live:')) {
      useSessions.getState().setActive(a.owner.slice('live:'.length))
      onNavigate?.('terminal')
    } else {
      if (cwd) openProjectTab(cwd)
      onNavigate?.('scheduler')
    }
  }
  // Open the Sessions rail's New Session card for a project tab: a one-shot
  // request EpicsWorkspace consumes, then show the workspace on 'terminal'.
  const openNewSessionCard = (tab: { id: string; cwd: string }) => {
    useLayout.getState().requestNewSession(tab.cwd)
    useChatPanelStore.getState().stepAside()
    useSessions.getState().setActive(tab.id)
    useLayout.getState().setEpicsWorkspaceOpen(true)
    onNavigate?.('terminal')
  }
  const startInProject = (cwd: string) => {
    const tab = useSessions.getState().tabs.find((t) => t.cwd === cwd)
    if (!tab) {
      toast.error('That project is no longer open — pick it again to start an agent.')
      onNewSession?.()
      return
    }
    openNewSessionCard(tab)
  }
  const startInActiveProject = () => {
    const { tabs, activeTabId } = useSessions.getState()
    const tab = tabs.find((t) => t.id === activeTabId && t.cwd)
    if (!tab) { onNewSession?.(); return }
    openNewSessionCard(tab)
  }
  const workingCount = board.agentCount - board.needsCount - board.rooms.reduce((n, r) => n + r.agents.filter((a) => a.status === 'unassigned').length, 0)
  const empty = shown.rooms.length === 0 && shown.idle.length === 0 && (query.trim() !== '' || filter !== 'all')

  return (
    <div className="relative h-full w-full overflow-auto bg-bg text-fg" data-testid="guild-hall">
      <div className="mx-auto flex max-w-[1500px] flex-col gap-4 px-6 py-5">
        <GuildHeader
          inUse={slots?.inUse ?? 0}
          total={slots?.total ?? 5}
          agentCount={board.agentCount}
          idleCount={board.idle.length}
          questCount={needsRows.length}
          onToggleQuest={() => setQuestOpen((o) => !o)}
          query={query}
          onQuery={setQuery}
          onStartAgent={startInActiveProject}
        />
        <GuildHoldBanner />
        <GuildStatCards inUse={slots?.inUse ?? 0} total={slots?.total ?? 5} segmentColors={segmentColors} />

        <section data-testid="guild-board" className="flex flex-col gap-3">
          <div className="flex items-center gap-3">
            <h2 className="m-0 text-[16px] font-semibold">Guild board</h2>
            <span className="text-[13px] text-fg-dim">{board.agentCount} agents in {board.rooms.length} rooms</span>
            <div className="ml-auto flex rounded-lg border border-line bg-bg-hi p-0.5 text-[12px]">
              {([
                ['all', `All · ${board.agentCount}`],
                ['working', `Working · ${workingCount}`],
                ['needs', `Needs me · ${board.needsCount}`],
              ] as const).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  data-testid={`guild-filter-${k}`}
                  aria-pressed={filter === k}
                  onClick={() => setFilter(k)}
                  title={k === 'working' ? `${workingCount} working` : undefined}
                  className={`min-h-[32px] rounded-md px-2.5 py-1 font-medium ${filter === k ? 'bg-bg-elev text-fg shadow-sm' : 'text-fg-dim hover:text-fg'}`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          {board.agentCount === 0 ? (
            <div data-testid="guild-board-empty" className="rounded-xl border border-line bg-bg-hi px-4 py-6 text-center text-[13px] text-fg-faint">
              No agents on the board
            </div>
          ) : empty ? (
            <div className="rounded-xl border border-line bg-bg-hi px-4 py-6 text-center text-[13px] text-fg-faint">
              No missions, agents or projects match
            </div>
          ) : (
            <div className="grid items-start gap-3 grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {shown.rooms.map((room) => (
                <div key={room.key} data-testid="guild-room" className={`flex min-w-0 flex-col gap-2 p-3 ${SURFACE}`}>
                  <div className="flex items-center gap-2">
                    <span data-testid="guild-room-marker" className="h-2.5 w-2.5 shrink-0 rounded-[3px]" style={{ backgroundColor: room.color }} />
                    <span className="truncate text-[14px] font-semibold">{room.label}</span>
                    <span className="ml-auto rounded-full bg-bg-elev px-2 py-0.5 text-[12px] font-semibold text-fg-dim">{room.agents.length}</span>
                  </div>
                  {room.agents.map((a) => (
                    <AgentCard key={a.owner} agent={a} onOpen={() => openAgent(a)} />
                  ))}
                </div>
              ))}
            </div>
          )}
        </section>

        {shown.idle.length > 0 && (
          <section data-testid="guild-idle" className="flex flex-col gap-3">
            <h2 className="m-0 text-[16px]"><span className="font-semibold">Idle projects</span> <span data-testid="guild-idle-count" className="text-[13px] font-normal text-fg-dim">{shown.idle.length} · no agents running</span></h2>
            <div className="grid gap-3 grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {shown.idle.map((p) => (
                <div key={p.cwd} data-testid="guild-idle-card" className={`flex min-w-0 items-center gap-2 px-4 py-3 ${SURFACE} rounded-[10px]`}>
                  <span className="truncate text-[14px] font-medium">{p.label}</span>
                  <button
                    type="button"
                    data-testid="guild-idle-start"
                    onClick={() => startInProject(p.cwd)}
                    className="ml-auto min-h-[36px] rounded-lg border border-line-warm bg-surface px-3 text-[13px] font-medium text-fg-dim hover:bg-bg-elev"
                  >
                    Start agent
                  </button>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
      {questOpen && (
        <aside
          data-testid="quest-board"
          className={`fixed right-3 top-14 bottom-3 w-[380px] max-w-[90%] overflow-auto ${Z.dialog}`}
        >
          <NeedsYouSection rows={needsRows} onNavigate={onNavigate} onAnswer={answerOutside} />
        </aside>
      )}
    </div>
  )
}

const STEP_MAX = 80

/** One line, at most 80 chars, ellipsis when cut. */
export function oneLineStep(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > STEP_MAX ? `${flat.slice(0, STEP_MAX - 1).trimEnd()}…` : flat
}

/** owner -> latest step text; owners with no source are left out (buildGuildBoard shows STARTING_STEP). */
export function guildSteps(
  owners: string[],
  src: { jobs: { slug: string; title?: string | null }[]; live: Record<string, LiveTab>; chats: Record<string, TabChat> },
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const owner of owners) {
    let raw: string | undefined
    if (owner.startsWith('scheduler:')) {
      const slug = owner.slice('scheduler:'.length)
      raw = src.jobs.find((j) => j.slug === slug)?.title ?? undefined
    } else if (owner.startsWith('live:')) {
      const t = src.live[owner.slice('live:'.length)]
      if (t) {
        raw = t.activityRing[t.activityRing.length - 1]?.label
        if (!raw) {
          const todo = t.todos.find((x) => x.status === 'in_progress')
          raw = todo ? todo.activeForm || todo.content : undefined
        }
      }
    } else if (owner.startsWith('chat:')) {
      const c = src.chats[owner.slice('chat:'.length)]
      if (c) {
        if (c.stream) raw = c.stream
        else for (let i = c.turns.length - 1; i >= 0; i--) if (c.turns[i].role === 'assistant' && c.turns[i].text) { raw = c.turns[i].text; break }
      }
    }
    const line = raw ? oneLineStep(raw) : ''
    if (line) out[owner] = line
  }
  return out
}

const STATUS_CHIP: Record<BoardAgent['status'], { label: string; cls: string; dot: string }> = {
  working: { label: 'Working', cls: 'bg-emerald-50 text-emerald-800', dot: 'bg-emerald-600' },
  needs: { label: 'Needs me', cls: 'bg-amber-50 text-amber-900', dot: 'bg-amber-600' },
  unassigned: { label: 'Unassigned', cls: 'bg-amber-50 text-amber-900', dot: 'bg-amber-500' },
}

function AgentCard({ agent, onOpen }: { agent: BoardAgent; onOpen: () => void }) {
  const chip = STATUS_CHIP[agent.status]
  const { mission } = agent
  // A job's mission tag usually names its role, so the line below just says it is a job. A job run
  // by a named agent (sm, claude, architect) shows its Epic's mission instead, so name the agent here.
  const jobName = isAgentName(agent.role) ? `${agent.role} job` : 'job'
  const name = agent.owner.startsWith('scheduler:') ? jobName : agent.role
  return (
    <div data-testid="guild-agent-card" data-status={agent.status} className={`flex flex-col ${SURFACE}`}>
      <div className="overflow-hidden rounded-t-guild">
        <AgentSprite agentType={agent.role} slot={agent.slot} />
      </div>
      <div className="flex flex-col gap-2 pt-[12px] px-[14px] pb-[14px]">
        <div className="flex items-center gap-2">
          {mission ? (
            <span data-testid="guild-agent-mission" title={mission.label} className={`min-w-0 truncate rounded-full px-2.5 py-0.5 text-[14px] font-semibold ${mission.tone.bg} ${mission.tone.text}`}>{mission.label}</span>
          ) : (
            <span data-testid="guild-agent-role" className="truncate text-[15px] font-semibold">{agent.role}</span>
          )}
          <span data-testid="guild-agent-status" className={`ml-auto flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[12px] font-semibold ${chip.cls}`}>
            <span className={`h-1.5 w-1.5 rounded-full ${chip.dot}`} />
            {chip.label}
          </span>
        </div>
        <div className="flex min-w-0 items-baseline gap-2 text-[13px] text-fg-dim">
          {mission && <span data-testid="guild-agent-role" title={name} className="max-w-[50%] shrink-0 truncate text-[13px] font-medium text-fg">{name}</span>}
          <span data-testid="guild-agent-step" className="min-w-0 truncate">{agent.step}</span>
        </div>
        {agent.project && (
          <span data-testid="guild-agent-project" title={agent.project} className="min-w-0 truncate text-[12px] text-fg-faint">{agent.project}</span>
        )}
        {agent.status !== 'unassigned' && (
          <button
            type="button"
            data-testid="guild-agent-open"
            onClick={onOpen}
            className="self-end min-h-[36px] rounded-lg border border-line-warm bg-surface px-3 text-[13px] font-medium text-fg-dim hover:bg-bg-elev"
          >
            Open
          </button>
        )}
      </div>
    </div>
  )
}

/**
 * Memoized: Home only reads ScreenRenderCtx callbacks as props (stable
 * identities), its own data comes from store hooks inside the component.
 */
export const Home = memo(HomeComponent)

// ────────────────────────────────────────────────────────────────────
// Needs you — real signals only: a `proposed` Epic (the human gate that
// replaced the feedback folder), a chat mid-run and asking a question
// (`needs-input`), or a scheduler job the queue itself flagged `failed` /
// `needs_review`. See lib/homeNeedsYou.ts for the join.
// ────────────────────────────────────────────────────────────────────
type OutsideAnswer = ReturnType<typeof useOutsideNeedsYou>['answer']

function useNeedsYouRows(): { rows: NeedsYouRow[]; answer: OutsideAnswer; reloadOutside: () => void } {
  const sessions = usePromptSessions((s) => s.sessions)
  const chats = useChatSignals()
  const jobs = useScheduleState((s) => s.snapshot?.jobs) ?? EMPTY_JOBS
  const { items: outside, answer, reload: reloadOutside } = useOutsideNeedsYou()
  const rows = useMemo(() => {
    const proposed: Record<string, { id: string; cwd: string; goalText: string; tag?: string }> = {}
    for (const id of Object.keys(sessions)) {
      const s = sessions[id]
      if (s.status === 'proposed') proposed[id] = { id, cwd: s.cwd, goalText: s.goalText, tag: s.tag }
    }
    return buildNeedsYouRows(proposed, chats, jobs, Date.now(), outside)
  }, [sessions, chats, jobs, outside])
  return { rows, answer, reloadOutside }
}

const GUILD_NOW_TICK_MS = 5_000

/** `now` for the room activity window, re-derived every 5 s only while focused. */
function useGuildNow(focused: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!focused) return
    setNow(Date.now())
    const id = setInterval(() => setNow(Date.now()), GUILD_NOW_TICK_MS)
    return () => clearInterval(id)
  }, [focused])
  return now
}

const SURFACE = 'rounded-guild border border-line-warm bg-surface'

function SearchIcon() {
  return (
    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" />
    </svg>
  )
}

function QuestIcon() {
  return (
    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <rect x="4" y="3" width="16" height="18" rx="2" /><path d="M8 8h8M8 12h8M8 16h5" />
    </svg>
  )
}

// Header — title + subtitle, search (icon + ⌘K hint), Quest board toggle, + Start agent.
function GuildHeader({ inUse, total, agentCount, idleCount, questCount, onToggleQuest, query, onQuery, onStartAgent }: {
  inUse: number
  total: number
  agentCount: number
  idleCount: number
  questCount: number
  onToggleQuest: () => void
  query: string
  onQuery: (q: string) => void
  onStartAgent: () => void
}) {
  return (
    <header className="flex flex-wrap items-center gap-3" data-slots-busy={`${inUse}/${total}`}>
      <div className="min-w-0">
        <h1 className="m-0 text-[28px] font-bold leading-[1.2] text-fg">Guild Hall</h1>
        <div data-testid="guild-subtitle" className="text-[14px] text-fg-dim">
          {agentCount} agents on the board · {idleCount} projects idle
        </div>
      </div>
      <div className="ml-auto flex items-center gap-2 shrink-0">
        <label className="flex w-[260px] items-center gap-2 rounded-lg border border-line-warm bg-surface px-3 text-fg-faint">
          <SearchIcon />
          <input
            type="search"
            data-testid="guild-search"
            placeholder="Mission, agent, project"
            value={query}
            onChange={(e) => onQuery(e.target.value)}
            className="min-h-[40px] min-w-0 flex-1 bg-transparent text-[14px] text-fg outline-none placeholder:text-fg-faint"
          />
          <span className="rounded border border-line-warm px-1.5 font-mono text-[10.5px] text-fg-faint">⌘K</span>
        </label>
        <button
          type="button"
          data-testid="guild-quest-toggle"
          onClick={onToggleQuest}
          className="flex min-h-[40px] items-center gap-1.5 rounded-lg border border-line-warm bg-surface px-[14px] py-1.5 text-[14px] font-medium text-fg-dim hover:bg-bg-elev"
        >
          <QuestIcon />
          Quest board <span className="rounded-full bg-bg-elev px-1.5 text-[12px] font-semibold">{questCount}</span>
        </button>
        <button
          type="button"
          data-testid="guild-start-agent"
          onClick={onStartAgent}
          className="inline-flex items-center gap-2 min-h-[40px] rounded-lg bg-accent px-4 py-1.5 text-[14px] font-semibold text-bg-hi hover:bg-accent-dark"
        >
          <svg viewBox="0 0 24 24" width={16} height={16} fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg>
          Start agent
        </button>
      </div>
    </header>
  )
}

// ────────────────────────────────────────────────────────────────────
// Needs you section — expandable rows, one card per real signal.
// ────────────────────────────────────────────────────────────────────
export function NeedsYouSection({
  rows,
  onNavigate,
  onAnswer,
}: {
  rows: NeedsYouRow[]
  onNavigate?: (k: NavKey) => void
  /** useOutsideNeedsYou().answer — sends an 'outside-item' row's chosen option, or 'Done' when it has none. */
  onAnswer?: OutsideAnswer
}) {
  const [openId, setOpenId] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const paged = usePagedList(rows, 4)
  const changePage = (p: number) => { setOpenId(null); paged.setPage(p) }

  const openChat = (row: NeedsYouRow) => {
    if (!row.epicId) return
    openProjectSession(row.epicId, row.cwd)
    onNavigate?.('terminal')
  }

  const answerOutside = (row: NeedsYouRow, value: string) => {
    if (!row.app || !row.itemId || !onAnswer || busyId) return
    setBusyId(row.id)
    onAnswer(row.app, row.itemId, value)
      .then((r) => { if (!r.ok) toast.error(r.error || 'Could not send the answer.'); else toast.info(row.options ? `Answered "${value}" for ${row.app}.` : 'Cleared.') })
      .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
      .finally(() => { setBusyId(null); setOpenId(null) })
  }

  // Tool-risk 'confirm' items answer through the clearance IPC (scheduler:confirm-tool),
  // keyed by the refused call's tool + args digest — never the generic option path.
  const answerConfirm = (row: NeedsYouRow, approved: boolean) => {
    const c = row.confirm
    if (!c || busyId) return
    setBusyId(row.id)
    window.api.needsYou
      .confirmTool({ tool: c.tool, argsDigest: c.argsDigest, approved })
      .then((r) => {
        if (!r.ok) toast.error(r.error || 'Could not send the answer.')
        else toast.info(approved
          ? `Approved ${c.tool} — the job resumes its same session and may run this exact call once.`
          : `Denied ${c.tool} — the job stays parked.`)
      })
      .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
      .finally(() => { setBusyId(null); setOpenId(null) })
  }

  const openOutsideLink = (row: NeedsYouRow) => {
    if (!row.link) return
    window.api.shell
      .open({ as: 'external', url: row.link })
      .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
  }

  return (
    <section id="home-needs-you" className="bg-bg-hi border border-line rounded-[14px] px-4 py-[14px] min-h-0 overflow-auto scroll-mt-4">
      <div className="flex items-baseline justify-between gap-2 mb-2.5">
        <h2 className="m-0 font-mono text-[11px] uppercase tracking-[0.08em] text-fg-faint font-normal">Needs you</h2>
        <span className="font-mono text-[12px] text-fg-faint">{rows.length ? `${rows.length} open` : 'all clear'}</span>
      </div>
      {rows.length === 0 && (
        <div className="bg-bg-hi border border-line rounded-[11px] px-4 py-[18px] text-center text-[13px] text-fg-faint">
          Nothing waiting on you. Proposed Epics, mid-run questions, and failed jobs will surface here.
        </div>
      )}
      <div className="grid gap-[7px]">
        {paged.pageItems.map((row) => {
          const open = openId === row.id
          const tone =
            row.kind === 'job-failed' ? 'bg-accent'
            : row.kind === 'job-quarantined' ? (row.escalated ? 'bg-accent' : 'bg-honey')
            : row.kind === 'needs-input' || row.kind === 'outside-item' ? 'bg-honey'
            : 'bg-sage'
          return (
            <div key={row.id} className={`border rounded-[11px] overflow-hidden ${open ? 'bg-bg-hi border-line' : 'bg-bg border-line/60'}`}>
              <button
                onClick={() => setOpenId(open ? null : row.id)}
                className="w-full grid items-center gap-2.5 px-[13px] py-[10px] text-left"
                style={{ gridTemplateColumns: '6px minmax(0,1fr) auto' }}
              >
                <span className={`w-1.5 h-1.5 rounded-full ${tone}`} />
                <span className="min-w-0">
                  <span className="block text-[12.5px] font-semibold text-fg">{row.label}</span>
                  <span className="block text-[11.5px] text-fg-faint truncate">
                    {row.project ? `${row.project} · ` : ''}{row.detail}
                  </span>
                </span>
                <span className="font-mono text-[11px] text-fg-faint">{open ? '▴' : '▾'}</span>
              </button>
              {open && (
                <div className="border-t border-line px-[13px] pt-[11px] pb-3 grid gap-2.5">
                  <div className="text-[12.5px] text-fg-dim leading-relaxed">{row.meta}</div>
                  {row.confirm && (
                    <div className="grid gap-1 text-[12px]" data-testid="confirm-details">
                      <div><span className="text-fg-faint">Tool </span><code className="font-mono text-fg" data-testid="confirm-tool">{row.confirm.tool}</code></div>
                      <div className="min-w-0"><span className="text-fg-faint">Args </span><span className="font-mono text-fg-dim break-all" data-testid="confirm-args">{row.confirm.summary || '(no summary recorded)'}</span></div>
                    </div>
                  )}
                  <div className="flex gap-2">
                    {/* Proposed Epics are approved in their own session's action bar;
                        failed / quarantined jobs are acted on in the Scheduler. */}
                    {(row.kind === 'proposed-epic' || row.kind === 'needs-input') && (
                      <NeedsButton onClick={() => openChat(row)}>Open session</NeedsButton>
                    )}
                    {(row.kind === 'job-failed' || row.kind === 'job-quarantined') && (
                      <NeedsButton quiet onClick={() => onNavigate?.('scheduler')}>View in Scheduler</NeedsButton>
                    )}
                    {row.kind === 'outside-item' && row.confirm && (
                      <>
                        <NeedsButton testId="confirm-approve" onClick={() => answerConfirm(row, true)} disabled={busyId === row.id}>Approve</NeedsButton>
                        <NeedsButton testId="confirm-deny" quiet onClick={() => answerConfirm(row, false)} disabled={busyId === row.id}>Deny</NeedsButton>
                      </>
                    )}
                    {row.kind === 'outside-item' && !row.confirm && (
                      <>
                        {row.epicId && (
                          <NeedsButton onClick={() => openChat(row)}>Open session</NeedsButton>
                        )}
                        {(row.options ?? []).map((opt) => (
                          <NeedsButton key={opt} onClick={() => answerOutside(row, opt)} disabled={busyId === row.id}>{opt}</NeedsButton>
                        ))}
                        {/* 'Done' is needsYouStore.cjs DONE_ANSWER; the store refuses it for tool-risk items. */}
                        {!row.options && row.app !== TOOL_CONFIRM_APP && (
                          <NeedsButton quiet onClick={() => answerOutside(row, 'Done')} disabled={busyId === row.id}>Done</NeedsButton>
                        )}
                        {row.link && (
                          <NeedsButton quiet onClick={() => openOutsideLink(row)}>Open</NeedsButton>
                        )}
                      </>
                    )}
                  </div>
                </div>
              )}
            </div>
          )
        })}
      </div>
      <Pager
        compact
        testIdPrefix="home-needs-pager"
        page={paged.page}
        pageSize={paged.pageSize}
        totalItems={paged.total}
        onPageChange={changePage}
      />
    </section>
  )
}

function NeedsButton({
  children,
  onClick,
  disabled,
  quiet,
  testId,
}: {
  children: ReactNode
  onClick: () => void
  disabled?: boolean
  quiet?: boolean
  testId?: string
}) {
  return (
    <button
      data-testid={testId}
      onClick={onClick}
      disabled={disabled}
      className={
        quiet
          ? 'rounded-md border border-line bg-bg px-3 py-[5px] text-[11.5px] font-semibold text-fg-dim hover:bg-bg-elev disabled:opacity-50'
          : 'rounded-md bg-accent text-bg-hi px-3 py-[5px] text-[11.5px] font-semibold hover:bg-accent-dark disabled:opacity-50'
      }
    >
      {children}
    </button>
  )
}
