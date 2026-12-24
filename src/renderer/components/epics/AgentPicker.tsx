import type { AgentPersona } from '../../../preload/api'
import { NO_AGENT, OPERATOR_ACTOR } from '../../lib/epicAgentDefault'

/** Deterministic dot color per agent name, same hashed-palette idea
 *  sched-primitives.tsx's ProjectTag uses for project dots — a stable,
 *  content-derived color rather than a fixed per-row index (so the same
 *  persona always gets the same dot across renders/sessions). */
const AGENT_DOT_PALETTE = ['#b85c34', '#a3441f', '#6f7d52', '#8a7a60', '#7a6a8a', '#5f7a7d', '#c96442', '#4f7d72']
export function agentDot(name: string): string {
  let h = 0
  for (let i = 0; i < name.length; i += 1) h = (h * 31 + name.charCodeAt(i)) >>> 0
  return AGENT_DOT_PALETTE[h % AGENT_DOT_PALETTE.length]
}

/** Fixed department display order, mid-startup shape (decided 2026-08-02) —
 *  Engineering leads/executors first (most-picked), specialist reviewers
 *  fold into Engineering too (same department, narrower title), then the
 *  other functions in roughly headcount order for a small shop. Any
 *  persona whose `title` doesn't parse as "<Department> — <role>" (or has
 *  no title at all) falls into its own trailing "Other" group rather than
 *  being silently dropped. */
const DEPARTMENT_ORDER = ['Engineering', 'Product', 'Design', 'Quality', 'Platform', 'Growth']

/** Groups personas by the department prefix of their `title` field
 *  ("<Department> — <role>"), in DEPARTMENT_ORDER, with anything
 *  untitled/unrecognized collected into a trailing "Other" group. Pure —
 *  no IO, safe to call on every render. */
export function groupAgentsByDepartment(agents: AgentPersona[]): Array<{ department: string; agents: AgentPersona[] }> {
  const byDept = new Map<string, AgentPersona[]>()
  for (const a of agents) {
    const dept = a.title?.split(' — ')[0]?.trim() || 'Other'
    if (!byDept.has(dept)) byDept.set(dept, [])
    byDept.get(dept)!.push(a)
  }
  const known = DEPARTMENT_ORDER.filter((d) => byDept.has(d)).map((department) => ({ department, agents: byDept.get(department)! }))
  const unknown = [...byDept.keys()].filter((d) => !DEPARTMENT_ORDER.includes(d)).sort()
    .map((department) => ({ department, agents: byDept.get(department)! }))
  return [...known, ...unknown]
}

export { NO_AGENT }
const NONE_DOT = '#8a7a60'
const NONE_ROLE = 'Plain Claude — no persona'

/** Former shipped agents, now missions of `sm`. A copy the user edited stays on disk but is never offered. */
export const HIDDEN_FROM_PICKER = [
  'architect',
  'blender-artist',
  'competitive-analyst',
  'competitive-researcher',
  'demo-video-builder',
  'dev-lead',
  'forma-artist',
  'md-network-curator',
  'plan-reviewer',
  'project-home-builder',
  'validator',
]
const PINNED = OPERATOR_ACTOR

function roleOf(agent: AgentPersona): string | null {
  return agent.title?.split(' — ')[1] || agent.description || null
}

/**
 * Single-row agent dropdown for the New Session card. The visible row (dot ·
 * name · role · caret) is pure display; a transparent NATIVE `<select>` sits
 * on top of it so the OS supplies the popup, keyboard handling and a11y for
 * free — the New Epic card's scroll container and 3D flip transform would
 * otherwise clip a hand-rolled popover.
 */
export function AgentPicker({
  agents,
  value,
  onChange,
  allowNone = false,
}: {
  agents: AgentPersona[]
  value: string
  onChange: (name: string) => void
  allowNone?: boolean
}) {
  const pinned = agents.find((a) => a.name === PINNED) ?? null
  const isHidden = (name: string) => HIDDEN_FROM_PICKER.includes(name)
  const visible = agents.filter((a) => !isHidden(a.name))
  const matched = agents.find((a) => a.name === value) ?? null
  const fallback = visible[0] ?? null
  const noneSelected = allowNone && (value === NO_AGENT || (!matched && !fallback))
  const selected = noneSelected ? null : (matched ?? fallback)
  // A hidden current value still renders as one extra option so UI and state agree.
  const hiddenCurrent = selected && isHidden(selected.name) ? selected : null
  const groups = groupAgentsByDepartment(visible.filter((a) => a.name !== PINNED))
  const renderOption = (a: AgentPersona) => {
    const role = roleOf(a)
    return (
      <option
        key={a.name}
        value={a.name}
        data-testid={`new-epic-agent-${a.name}`}
        data-selected={a.name === selected?.name ? 'true' : 'false'}
      >
        {role ? `${a.name} — ${role}` : a.name}
      </option>
    )
  }

  return (
    <div
      data-testid="new-epic-agent-picker"
      className="relative focus-within:ring-1 focus-within:ring-accent-muted"
    >
      <div className="flex h-[42px] min-w-0 items-center gap-2.5 rounded-[10px] border border-line bg-bg px-3.5">
        {noneSelected ? (
          <>
            <span className="h-2 w-2 flex-shrink-0 rounded-full" style={{ background: NONE_DOT }} />
            <span className="font-mono text-[13px] font-semibold text-fg">claude</span>
            <span className="min-w-0 flex-1 truncate text-[12.5px] text-fg-faint">{NONE_ROLE}</span>
          </>
        ) : selected ? (
          <>
            <span className="h-2 w-2 flex-shrink-0 rounded-full" style={{ background: agentDot(selected.name) }} />
            <span className="font-mono text-[13px] font-semibold text-fg">{selected.name}</span>
            <span className="min-w-0 flex-1 truncate text-[12.5px] text-fg-faint">{roleOf(selected)}</span>
          </>
        ) : (
          <span className="min-w-0 flex-1 truncate text-[12.5px] text-fg-faint">No agents in library</span>
        )}
        <span className="flex-shrink-0 text-[11px] text-fg-faint">▾</span>
      </div>
      <select
        data-testid="new-epic-agent-select"
        aria-label="Agent"
        className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
        value={noneSelected ? NO_AGENT : (selected?.name ?? '')}
        disabled={!allowNone && !selected}
        onChange={(e) => onChange(e.target.value)}
      >
        {allowNone && (
          <option value={NO_AGENT} data-testid="new-epic-agent-none" data-selected={noneSelected ? 'true' : 'false'}>
            claude — no persona
          </option>
        )}
        {pinned && renderOption(pinned)}
        {hiddenCurrent && renderOption(hiddenCurrent)}
        {groups.map(({ department, agents: deptAgents }) => (
          <optgroup key={department} label={department}>
            {deptAgents.map(renderOption)}
          </optgroup>
        ))}
      </select>
    </div>
  )
}
