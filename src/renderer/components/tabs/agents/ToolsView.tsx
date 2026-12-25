import { useEffect, useMemo, useState } from 'react'
import type { AgentMission, Armory } from '../../../../preload/api'
import { toolUsers, type ToolUser, type ToolUserRow } from '../../../lib/toolUsers'
import { useAgentPersonasState } from '../../../lib/useAgentPersonas'
import { useAgentsDirWatch } from '../../../lib/useAgentsDirWatch'
import { toast } from '../../../state/toast'
import { RiskBadge } from './RiskBadge'

/**
 * ToolsView — read-only answer to "who can touch this?": every MCP server, built-in tool and pack
 * with the agents and missions that can use it (lib/toolUsers.ts). Access is changed on the agent's
 * own page, never here.
 */

export interface ToolsViewProps {
  filter: string
  onOpenAgent: (name: string) => void
  /** The built-in claude, not a claude.md persona (that one is an ordinary agent). */
  onOpenClaude: () => void
  onOpenMission: (id: string) => void
}

const MAX_USERS = 5
const NO_MISSIONS: AgentMission[] = []

const SERVER_STATUS: Record<NonNullable<ToolUserRow['status']>, string> = {
  checked: 'connected',
  failing: 'not connecting',
  'not-checked': 'not checked',
}
const NOT_SET_UP = 'not set up here'

/** One read per mount. `data` stays null until it settles; a failure is toasted by name. */
function useReadOnce<T>(what: string, read: () => Promise<T>): { data: T | null; failed: boolean } {
  const [state, setState] = useState<{ data: T | null; failed: boolean }>({ data: null, failed: false })
  useEffect(() => {
    let live = true
    void (async () => {
      try {
        const data = await read()
        if (live) setState({ data, failed: false })
      } catch (e) {
        if (!live) return
        setState({ data: null, failed: true })
        toast.error(`Could not read the ${what}: ${(e as Error)?.message || String(e)}`)
      }
    })()
    return () => { live = false }
  }, [what, read])
  return state
}

const readArmory = (): Promise<Armory> => window.api.agents.armory({})
const readMissions = (): Promise<AgentMission[]> => window.api.agents.listMissions({})

export function ToolsView({ filter, onOpenAgent, onOpenClaude, onOpenMission }: ToolsViewProps) {
  const armory = useReadOnce('tools', readArmory)
  const missions = useReadOnce('missions', readMissions)
  const [agentsError, setAgentsError] = useState(false)
  const { personas, refresh } = useAgentPersonasState((e) => {
    setAgentsError(true)
    toast.error(`Could not read the agents: ${e.message || String(e)}`)
  })
  useAgentsDirWatch([], () => { void refresh() })
  // A failed read leaves an empty list; a later good read brings the agents back.
  const agentsFailed = agentsError && personas?.length === 0

  const groups = useMemo(
    () => toolUsers({ armory: armory.data, personas: personas ?? [], missions: missions.data ?? NO_MISSIONS }),
    [armory.data, personas, missions.data],
  )
  const skillCounts = useMemo(() => new Map((armory.data?.packs ?? []).map((p) => [p.id, p.skills.length])), [armory.data])

  if (armory.failed) return <div data-testid="tools-view" className="text-[13px] text-fg-dim">Could not read the tools.</div>
  if (!armory.data || personas === null || (!missions.data && !missions.failed)) {
    return <div data-testid="tools-view" className="text-[13px] text-fg-dim">Loading…</div>
  }

  const packStatus = (row: ToolUserRow) => {
    const n = skillCounts.get(row.id)
    return n === undefined ? NOT_SET_UP : `${n} ${n === 1 ? 'skill' : 'skills'}`
  }
  const missing = [...(agentsFailed ? ['the agents'] : []), ...(missions.failed ? ['the missions'] : [])].join(' and ')
  const errors = armory.data.errors
  const needle = filter.trim().toLowerCase()
  const openUser = (u: ToolUser) => {
    if (u.builtin) onOpenClaude()
    else if (u.kind === 'mission') onOpenMission(u.name)
    else onOpenAgent(u.name)
  }
  const section = (kind: string, title: string, rows: ToolUserRow[], statusOf: (r: ToolUserRow) => string) => (
    <Section kind={kind} title={title} rows={rows} statusOf={statusOf} needle={needle} onOpenUser={openUser} />
  )

  return (
    <div data-testid="tools-view" className="flex flex-col gap-3">
      {errors.length > 0 && <div data-testid="tools-errors" className="text-[13px] text-delta-bad break-words">Could not read {errors.join('; ')}</div>}
      {missing && <div data-testid="tools-missing-users" className="text-[13px] text-delta-bad">Could not read {missing}, so they are missing from the users below.</div>}
      {section('server', 'MCP servers', groups.servers, (r) => (r.status ? SERVER_STATUS[r.status] : NOT_SET_UP))}
      {section('builtin', 'Built-in tools', groups.builtins, () => '')}
      {section('pack', 'Packs', groups.packs, packStatus)}
    </div>
  )
}

function Section({ kind, title, rows, statusOf, needle, onOpenUser }: {
  kind: string
  title: string
  rows: ToolUserRow[]
  statusOf: (r: ToolUserRow) => string
  needle: string
  onOpenUser: (u: ToolUser) => void
}) {
  const shown = rows.filter((r) => !needle || r.label.toLowerCase().includes(needle) || r.users.some((u) => u.name.toLowerCase().includes(needle)))
  return (
    <section data-testid={`tools-section-${kind}s`} aria-label={title} className="rounded-2xl border border-line bg-bg-hi overflow-hidden">
      <h3 className="px-4 py-2.5 text-[13px] font-semibold text-fg bg-bg-elev">{title}</h3>
      {shown.length === 0
        ? <div className="px-4 py-2.5 border-t border-line text-[13px] text-fg-dim">{rows.length === 0 ? 'None.' : 'No tools match.'}</div>
        : shown.map((r) => (
          <ToolRow key={r.id} testId={`tool-row-${kind}-${r.id}`} row={r} status={statusOf(r)} needle={needle} onOpenUser={onOpenUser} />
        ))}
    </section>
  )
}

const CHIP = 'px-1.5 py-0.5 rounded bg-bg border border-line text-[10.5px] font-mono text-fg-dim hover:text-fg hover:border-fg-faint break-all'

function ToolRow({ testId, row, status, needle, onOpenUser }: {
  testId: string; row: ToolUserRow; status: string; needle: string; onOpenUser: (u: ToolUser) => void
}) {
  const [expanded, setExpanded] = useState(false)
  // A row the filter found by a collapsed user must show that user.
  const hiddenMatch = !!needle && row.users.slice(MAX_USERS).some((u) => u.name.toLowerCase().includes(needle))
  const users = expanded || hiddenMatch ? row.users : row.users.slice(0, MAX_USERS)
  const hidden = row.users.length - users.length
  return (
    <div data-testid={testId} className="grid grid-cols-[minmax(0,260px)_120px_minmax(0,1fr)_auto] items-center gap-x-3 px-4 py-2 border-t border-line">
      <span className="font-mono text-[13px] font-semibold text-fg break-all">{row.label}</span>
      <span data-testid="tool-status" className={`text-[13px] ${row.status === 'failing' ? 'font-semibold text-delta-bad' : 'text-fg-dim'}`}>{status}</span>
      <span className="flex flex-wrap gap-1">
        {users.map((u) => (
          <button
            type="button"
            key={`${u.builtin ? 'builtin' : u.kind}-${u.name}`}
            data-user={u.name}
            title={u.builtin ? 'Open the built-in claude' : `Open the ${u.kind} ${u.name}`}
            onClick={() => onOpenUser(u)}
            className={CHIP}
          >
            {u.name}
          </button>
        ))}
        {hidden > 0 && (
          <button type="button" data-testid="tool-users-more" aria-label={`Show ${hidden} more`} onClick={() => setExpanded(true)} className={CHIP}>
            +{hidden}
          </button>
        )}
      </span>
      {row.risky ? <RiskBadge>risky</RiskBadge> : <span />}
    </div>
  )
}
