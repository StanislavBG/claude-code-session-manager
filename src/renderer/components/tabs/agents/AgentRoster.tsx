import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type { AgentPersona, Armory } from '../../../../preload/api'
import { COLOR_SWATCH } from './AgentDetail'
import { useToast } from '../../../state/toast'

/**
 * AgentRoster — Agents tab landing (DESIGN_SPEC.md frame 1a): a grid of character cards, loadout state
 * first, state filter chips, a "no loadout decision" banner and the sort "Needs a decision first".
 * Presentational: the parent owns the persona list and opens a sheet via `onOpen`.
 */

export type LoadoutState = 'undecided' | 'equipped' | 'bare' | 'unbound'
const STATES: readonly LoadoutState[] = ['undecided', 'equipped', 'bare', 'unbound']
type Chip = 'all' | LoadoutState
const COLUMNS = 4

// Honey is reserved for Undecided (DESIGN_SPEC deviation 5); Unbound is the rust hatch.
const HONEY = '#d3a23c'
const HONEY_FG = '#7b560e'
const RUST = '#a3441f'

/** The persona's loadout state. `loadout` is written by the gear backend; a persona without one has had no decision. */
export function loadoutOf(p: AgentPersona): LoadoutState {
  const v = (p as AgentPersona & { loadout?: string }).loadout
  return (STATES as readonly string[]).includes(v ?? '') ? (v as LoadoutState) : 'undecided'
}

const RANK: Record<LoadoutState, number> = { undecided: 0, unbound: 1, equipped: 2, bare: 3 }

/** Needs-a-decision first: Undecided → Unbound → Equipped → Bare, then by name. */
export function sortRoster(list: readonly AgentPersona[]): AgentPersona[] {
  const rank = (p: AgentPersona) => RANK[loadoutOf(p)]
  return [...list].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
}

export function stateCounts(list: readonly AgentPersona[]): Record<Chip, number> {
  const c: Record<Chip, number> = { all: list.length, undecided: 0, equipped: 0, bare: 0, unbound: 0 }
  for (const p of list) c[loadoutOf(p)]++
  return c
}

function serversOf(p: AgentPersona): string[] {
  const s = new Set<string>()
  for (const t of p.tools) {
    const m = /^mcp__(.+?)__/.exec(t)
    if (m) s.add(m[1])
  }
  return [...s]
}

function builtinsOf(p: AgentPersona): string[] {
  return p.tools.filter((t) => t !== '*' && !t.startsWith('mcp__'))
}

export const LOADOUT_DOT: Record<LoadoutState, string> = { undecided: '#d3a23c', equipped: '#6f7d52', bare: '#9a9a9a', unbound: '#a3441f' }

/** One-line loadout summary of a persona (list rows). */
export function loadoutSummary(p: AgentPersona): string { return summaryOf(p, loadoutOf(p)) }

function summaryOf(p: AgentPersona, state: LoadoutState): string {
  if (state === 'undecided') return 'Undecided — choose a loadout'
  if (state === 'unbound') return 'Unbound — every tool'
  if (state === 'bare') return 'Bare — floor only'
  const parts = [`${builtinsOf(p).length} tools`]
  const n = serversOf(p).length
  if (n) parts.push(`${n} server${n > 1 ? 's' : ''}`)
  const packs = (p as AgentPersona & { packs?: string[] }).packs?.length ?? 0
  if (packs) parts.push(`${packs} pack${packs > 1 ? 's' : ''}`)
  return parts.join(' · ')
}

const GLYPH: Record<Chip, string> = { all: '', undecided: '?', equipped: '●', bare: '○', unbound: '∞' }

function cardSummary(p: AgentPersona, state: LoadoutState): string {
  if (state === 'undecided') return 'No tools decision on record'
  if (state === 'unbound') return 'Every tool on this machine, MCP included'
  if (state === 'bare') return 'Floor only — Agent, Skill, ToolSearch, TodoWrite'
  return summaryOf(p, state)
}


function avatarColor(c: string | null): string {
  if (!c) return '#8a7a60'
  return COLOR_SWATCH[c] ?? (c.startsWith('#') ? c : '#8a7a60')
}

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

function Pips({ value }: { value: string | null }) {
  const at = value ? EFFORTS.indexOf(value as (typeof EFFORTS)[number]) : -1
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="inline-flex items-center gap-0.5" aria-hidden="true">
        {EFFORTS.map((l, i) => (
          <span key={l} className={`w-1.5 h-1.5 rounded-full ${i <= at ? 'bg-accent' : 'bg-line'}`} />
        ))}
      </span>
      <span data-testid="agent-row-effort" className="text-fg-dim">{value ?? 'inherit'}</span>
    </span>
  )
}

// Plain claude has no file, so it is no persona: never counted, never "undecided".
const CLAUDE_NAME = 'claude'
const CLAUDE_LINE = 'Built in — your general agent'

const CARD = 'relative text-left flex flex-col gap-2 p-3.5 pt-4 rounded-2xl bg-bg-hi border overflow-hidden hover:border-fg-faint focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent'

const CHIPS: { key: Chip; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'undecided', label: 'Undecided' },
  { key: 'equipped', label: 'Equipped' },
  { key: 'bare', label: 'Bare' },
  { key: 'unbound', label: 'Unbound' },
]

/** The views of the Agents page, in switch order. The one list: a new view is one entry here. */
const AGENTS_VIEWS = [{ key: 'agents', label: 'Agents' }, { key: 'missions', label: 'Missions' }, { key: 'tools', label: 'Tools' }] as const
export type AgentsView = (typeof AGENTS_VIEWS)[number]['key']

/** The Agents page's view switch — same segmented pill as DocumentEditorPane's Document | Markdown switch. */
export function AgentsViewSwitch({ view, onView, className = '' }: { view: AgentsView; onView: (v: AgentsView) => void; className?: string }) {
  return (
    <div
      role="group" aria-label="Agents view" data-testid="agent-view-switch"
      className={`inline-flex items-center p-0.5 rounded bg-bg-hi border border-line ${className}`}
    >
      {AGENTS_VIEWS.map((v) => (
        <button
          type="button" key={v.key} onClick={() => onView(v.key)} aria-pressed={view === v.key}
          className={`px-2.5 py-0.5 text-[11px] rounded transition-colors ${view === v.key ? 'bg-bg text-fg font-medium shadow-sm' : 'text-fg-dim hover:text-fg'}`}
        >
          {v.label}
        </button>
      ))}
    </div>
  )
}

export interface AgentRosterProps {
  personas: readonly AgentPersona[]
  filter: string
  onFilterChange: (v: string) => void
  onOpen: (name: string) => void
  /** Open the page of the built-in claude card. */
  onOpenClaude: () => void
  onNew: () => void
  view: AgentsView
  onView: (v: AgentsView) => void
}

export function AgentRoster({ personas, filter, onFilterChange, onOpen, onOpenClaude, onNew, view, onView }: AgentRosterProps) {
  const [chip, setChip] = useState<Chip>('all')
  const [armory, setArmory] = useState<Armory | null>(null)
  useEffect(() => {
    let live = true
    try {
      const p = window.api.agents.armory?.({})
      p?.then((a) => { if (live) setArmory(a) }).catch(() => {})
    } catch { /* roster still renders without server status */ }
    return () => { live = false }
  }, [])
  const failing = useMemo(
    () => new Set((armory?.mcpServers ?? []).filter((s) => s.status === 'failing').map((s) => s.label)),
    [armory],
  )

  const counts = useMemo(() => stateCounts(personas), [personas])
  const needle = filter.toLowerCase()
  const shown = useMemo(
    () => sortRoster(personas).filter((p) =>
      (chip === 'all' || loadoutOf(p) === chip) &&
      (!needle || p.name.toLowerCase().includes(needle) || (p.description ?? '').toLowerCase().includes(needle))),
    [personas, chip, needle],
  )

  const claudeShown = chip === 'all' && (!needle || CLAUDE_NAME.includes(needle) || CLAUDE_LINE.toLowerCase().includes(needle))
  // Focus index of the first persona card: the claude card, when shown, takes 0.
  const offset = claudeShown ? 1 : 0

  const cards = useRef<(HTMLButtonElement | null)[]>([])
  const onKey = (e: KeyboardEvent<HTMLButtonElement>, i: number) => {
    const move = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowDown' ? COLUMNS : e.key === 'ArrowUp' ? -COLUMNS : 0
    if (move) {
      e.preventDefault()
      cards.current[Math.min(shown.length + offset - 1, Math.max(0, i + move))]?.focus()
    } else if (e.key === 'Enter') {
      e.preventDefault()
      if (i < offset) onOpenClaude()
      else onOpen(shown[i - offset].name)
    }
  }

  const undecided = counts.undecided
  const show = useToast((s) => s.show)
  const [confirming, setConfirming] = useState(false)
  const [resetting, setResetting] = useState(false)
  const toRemove = useMemo(() => personas.filter((p) => p.retire && !p.retire.edited).map((p) => p.name), [personas])
  const toKeep = useMemo(() => personas.filter((p) => p.retire?.edited).map((p) => p.name), [personas])
  const runReset = async () => {
    setResetting(true)
    try {
      const r = await window.api.agents.resetDefaultConfig()
      show('info', `Removed ${r.removed.length} agents; kept ${r.kept.length}`)
    } catch (e) {
      show('error', (e as Error)?.message || 'failed to reset default configuration')
    } finally {
      setResetting(false)
      setConfirming(false)
    }
  }

  return (
    <div data-testid="agent-roster" className="flex flex-col gap-4 p-6 h-full min-h-0 overflow-auto">
      <div className="flex items-end gap-4">
        <div className="flex-1 min-w-0">
          <div data-testid="roster-kicker" className="text-[10.5px] font-semibold tracking-[0.1em] text-fg-faint uppercase">Agents folder · ~/.claude/agents/ · {personas.length} {personas.length === 1 ? 'agent' : 'agents'}</div>
          <h2 className="text-2xl font-semibold text-fg flex items-baseline gap-2.5 flex-wrap">
            <span>Agents</span>
            <span className="font-serif italic font-normal text-fg-dim">the roster</span>
            <span className="text-[13px] font-normal text-fg-dim">The actor a session opens with — “you are acting as …”</span>
          </h2>
        </div>
        <AgentsViewSwitch view={view} onView={onView} />
        <input
          value={filter} onChange={(e) => onFilterChange(e.target.value)} placeholder="Filter agents, tools, packs" aria-label="Filter agents"
          className="h-9 w-56 px-3 rounded-lg bg-bg-hi border border-line text-sm text-fg placeholder:text-fg-faint"
        />
        {toRemove.length > 0 && (
          <button type="button" data-testid="agent-roster-default-config" onClick={() => setConfirming(true)}
            className="h-9 px-4 rounded-lg border border-line bg-bg-hi text-sm text-fg">Default configuration</button>
        )}
        <button type="button" onClick={onNew} className="h-9 px-4 rounded-lg bg-accent text-white text-sm font-semibold">+ New</button>
      </div>

      {confirming && (
        <div data-testid="agent-roster-default-config-confirm" className="rounded border border-line bg-bg-hi p-3 text-xs text-fg flex flex-col gap-2">
          <div>Restore the default configuration. Removed agents get a backup copy first.</div>
          <div>Remove: <span data-testid="agent-roster-default-config-remove-list" className="font-mono">{toRemove.join(', ')}</span></div>
          <div>Keep (edited): <span data-testid="agent-roster-default-config-keep-list" className="font-mono">{toKeep.length ? toKeep.join(', ') : 'none'}</span></div>
          <div className="flex gap-2">
            <button type="button" data-testid="agent-roster-default-config-confirm-btn" disabled={resetting} onClick={runReset}
              className="rounded border border-accent px-2 py-1 text-accent hover:bg-bg-elev disabled:opacity-50">Remove {toRemove.length}</button>
            <button type="button" data-testid="agent-roster-default-config-cancel" disabled={resetting} onClick={() => setConfirming(false)}
              className="rounded border border-line px-2 py-1 text-fg hover:bg-bg-elev disabled:opacity-50">Cancel</button>
          </div>
        </div>
      )}

      <div className="flex items-center gap-2 flex-wrap" role="group" aria-label="Loadout state">
        {CHIPS.map((c) => (
          <button
            type="button" key={c.key} data-testid={`roster-chip-${c.key}`} aria-pressed={chip === c.key}
            onClick={() => setChip(c.key)}
            className={`px-3 py-1 rounded-full text-xs border transition-colors ${chip === c.key ? 'bg-fg text-bg border-fg font-semibold' : 'bg-bg-hi text-fg-dim border-line hover:text-fg'}`}
          >
            {GLYPH[c.key] && <span aria-hidden="true" className="mr-1" style={{ color: c.key === 'undecided' ? HONEY : c.key === 'unbound' ? RUST : undefined }}>{GLYPH[c.key]}</span>}{c.label} <span className="opacity-70">{counts[c.key]}</span>
          </button>
        ))}
        <span className="flex-1" />
        <span className="text-xs text-fg-faint">Sort <b className="text-fg font-semibold">Needs a decision first</b> ▾</span>
      </div>

      {undecided > 0 && (
        <div
          data-testid="roster-banner" role="status"
          className="flex items-center gap-3 px-4 py-2.5 rounded-xl border text-sm"
          style={{ background: 'rgba(211,162,60,.12)', borderColor: 'rgba(211,162,60,.45)', color: HONEY_FG }}
        >
          <span aria-hidden="true" className="w-6 h-6 shrink-0 rounded-full border border-dashed flex items-center justify-center text-xs font-semibold" style={{ borderColor: HONEY }}>?</span>
          <span className="flex-1"><b>{undecided} agent{undecided > 1 ? 's have' : ' has'} no loadout decision.</b> Until you choose, they run with every tool on this machine — in Epic chat, scheduler jobs and Tasks.</span>
          <button type="button" data-testid="roster-review" onClick={() => setChip('undecided')} className="px-3 py-1.5 rounded-lg bg-accent text-white font-semibold">
            Review the {undecided} →
          </button>
        </div>
      )}

      {shown.length === 0 && !claudeShown ? (
        <div className="text-sm text-fg-faint italic">no agents match</div>
      ) : (
        <div role="listbox" aria-label="Agents" className="grid gap-3" style={{ gridTemplateColumns: `repeat(${COLUMNS}, minmax(0, 1fr))` }}>
          {claudeShown && (
            <button
              type="button" role="option" aria-selected={false} data-testid="claude-agent-card"
              ref={(el) => { cards.current[0] = el }}
              onClick={onOpenClaude}
              onKeyDown={(e) => onKey(e, 0)}
              className={`${CARD} border-line`}
            >
              <div className="flex items-center gap-2.5">
                <span
                  className="w-9 h-9 shrink-0 rounded-lg flex items-center justify-center font-serif text-lg font-semibold text-white"
                  style={{ background: avatarColor(null) }}
                >
                  C
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block font-mono text-[13px] font-semibold text-fg truncate">{CLAUDE_NAME}</span>
                  <span className="block font-serif italic text-xs text-fg-dim truncate">{CLAUDE_LINE}</span>
                </span>
              </div>
              <div className="text-xs text-fg">Everything allowed</div>
              <div className="mt-auto pt-2 text-[11px] text-fg-faint">Uses your own Claude settings.</div>
            </button>
          )}
          {shown.map((p, i) => {
            const state = loadoutOf(p)
            const servers = serversOf(p)
            const bad = servers.filter((s) => failing.has(s))
const note = bad.length ? `${bad[0]} is failing — check it in MCP` : null
            const gear = builtinsOf(p)
            const packs = (p as AgentPersona & { packs?: string[] }).packs ?? []
            return (
              <button
                type="button" role="option" aria-selected={false} key={p.name}
                data-agent-row={p.name} data-testid="agent-card" data-loadout={state}
                ref={(el) => { cards.current[i + offset] = el }}
                onClick={() => onOpen(p.name)}
                onKeyDown={(e) => onKey(e, i + offset)}
                style={state === 'undecided' ? { borderColor: HONEY } : undefined}
                className={`${CARD} ${state === 'undecided' ? 'border-dashed' : 'border-line'}`}
              >
                {state === 'unbound' && (
                  <span
                    data-testid="agent-card-hatch" aria-hidden="true"
                    className="absolute inset-x-0 top-0 h-1"
                    style={{ backgroundImage: `repeating-linear-gradient(135deg, ${RUST} 0 4px, transparent 4px 8px)` }}
                  />
                )}
                <div className="flex items-center gap-2.5">
                  <span
                    className="w-9 h-9 shrink-0 rounded-lg flex items-center justify-center font-serif text-lg font-semibold text-white"
                    style={{ background: avatarColor(p.color) }}
                  >
                    {p.name[0]?.toUpperCase()}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block font-mono text-[13px] font-semibold text-fg truncate">{p.name}</span>
                    <span className="block font-serif italic text-xs text-fg-dim truncate">{p.title || p.description || 'no description'}</span>
                  </span>
                  <span aria-hidden="true" data-testid="agent-card-menu" className="ml-auto self-start text-fg-faint">…</span>
                </div>
                <div className="flex items-center gap-3 text-[10.5px] text-fg-faint">
                  <span className="flex items-center gap-1.5">MODEL <span data-testid="agent-row-model" className="font-mono text-fg-dim">{p.model ?? 'inherit'}</span></span>
                  <span className="flex items-center gap-1.5">EFFORT <Pips value={p.effort} /></span>
                </div>
                <div className="flex items-center gap-2 text-xs">
                  <span
                    className="px-2 py-0.5 rounded-full text-[10.5px] font-semibold border capitalize"
                    style={
                      state === 'undecided' ? { background: 'rgba(211,162,60,.18)', borderColor: HONEY, color: HONEY_FG }
                      : state === 'unbound' ? { borderColor: RUST, color: RUST }
                      : undefined
                    }
                  >
                    <span aria-hidden="true" className="mr-1">{GLYPH[state]}</span>{state}
                  </span>
                  <span className="text-fg-dim truncate" style={state === 'undecided' ? { color: HONEY_FG } : undefined}>{cardSummary(p, state)}</span>
                </div>
                {p.upgrade && (
                  <div>
                    <span
                      data-testid={`agent-roster-upgrade-${p.name}`}
                      title={`v${p.upgrade.installedVersion} installed, v${p.upgrade.bundledVersion} bundled`}
                      className="inline-block px-2 py-0.5 rounded-full text-[10.5px] font-semibold border border-accent text-accent"
                    >newer version available</span>
                  </div>
                )}
                {!p.upgrade && p.retire && (
                  <div>
                    <span
                      data-testid={`agent-roster-retire-${p.name}`}
                      className="inline-block px-2 py-0.5 rounded-full text-[10.5px] font-semibold border border-line text-fg-dim"
                    >{p.retire.edited ? 'edited — kept' : `replaced by ${p.retire.replacedBy ?? 'sm'}`}</span>
                  </div>
                )}
                {state === 'equipped' && (
                  <div className="flex flex-wrap gap-1 min-h-[20px]">
                    {gear.length > 0 && (gear.length <= 4
                      ? gear.map((g) => <span key={g} className="px-1.5 py-0.5 rounded bg-bg border border-line text-[10.5px] font-mono text-fg-dim">{g}</span>)
                      : <span className="px-1.5 py-0.5 rounded bg-bg border border-line text-[10.5px] font-mono text-fg-dim">{gear.length} tools</span>)}
                    {servers.map((s) => (
                      <span key={s} className="px-1.5 py-0.5 rounded bg-bg border border-line text-[10.5px] font-mono text-fg-dim">{s}</span>
                    ))}
                    {packs.map((s) => (
                      <span key={s} className="px-1.5 py-0.5 rounded bg-bg border border-line text-[10.5px] font-mono text-fg-dim">{s}</span>
                    ))}
                  </div>
                )}
                {state === 'undecided' && (
                  <div className="mt-auto pt-2 text-[11.5px] font-semibold text-accent">Choose a loadout →</div>
                )}
                {state === 'unbound' && !note && (
                  <div className="mt-auto pt-2 text-[11px] text-fg-faint">Risk marks and job bans still apply</div>
                )}
                {note && (
                  <div data-testid="agent-card-note" className="mt-auto pt-2 text-[11px] text-fg-faint" style={bad.length ? { color: RUST } : undefined}>{note}</div>
                )}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
