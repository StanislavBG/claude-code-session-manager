import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { EmptyState } from '../ui/EmptyState'
import { Badge } from '../ui/Badge'
import { ConfigFileCard, ConfigListRow, ConfigListToolbar } from '../claudeConfig/ConfigLayout'
import { AgentRoster, AgentsViewSwitch, loadoutOf, loadoutSummary, LOADOUT_DOT, type AgentsView } from './agents/AgentRoster'
import { BLANK_DRAFT, saveLoadout, toDraft, withToolEdit, type Draft, type OpenProject } from './agents/AgentDetail'
import { AgentSheet, AgentWorkbench, useAgentsListExpanded } from './agents/AgentSheet'
import { ClaudeAgentPage } from './agents/ClaudeAgentPage'
import { MissionsView } from './agents/MissionsView'
import { ToolsView } from './agents/ToolsView'
import { PersonaUpgradeNotice } from './agents/PersonaUpgradeNotice'
import { toast } from '../../state/toast'
import type { AgentPersona, AgentPersonaSaveInput } from '../../../preload/api'
import { toKnownTags, toPersonaSaveInput } from '../../lib/personaSavePayload'
import { takePendingPersonaName } from '../../lib/agentLibraryDeepLink'
import { useAgentPersonasState } from '../../lib/useAgentPersonas'
import { useAgentsDirWatch } from '../../lib/useAgentsDirWatch'
import { TAG_LIBRARY } from '../../lib/tagLibrary'
import { useSessions } from '../../state/sessions'
import { useConfigSearchFocus } from '../../state/configSearchFocus'
import { normalizeCwd, projectNameFromCwd } from '../../lib/knownProjectAggregate'

/**
 * Agent Library — list+sheet editor over `~/.claude/agents/*.md` personas (the sheet is ./agents/AgentSheet.tsx),
 * on the claude-config ConfigLayout kit (render 15): AGENTS FOLDER card (which also
 * carries the Agents | Missions | Tools switch — DESIGN_SPEC.md §5.3), Filter + '+ New', one row per agent (name, model, description); the detail
 * lives in ./agents/AgentSheet.tsx (the list column collapses to an avatar rail). Component-local fetch, real CRUD: New/Duplicate/Save/
 * Revert/Delete write straight through to disk via `window.api.agents.*`
 * (agentLibrary.cjs), scoped to the global persona directory.
 *
 * Project overrides are gone: a same-name project `.claude/agents/<name>.md` is ignored by Session
 * Manager, and the sheet only notes which open projects still carry one (`shadowedIn`).
 *
 * The "tags" field assigns/removes session intent tags (TAG_LIBRARY) on this
 * persona — a `tags:` frontmatter line persisted alongside `tools`/`model`.
 * The Missions view (./agents/MissionsView.tsx, read-only) shows the other side of that
 * relationship; this editor is the only place the field is written.
 *
 * Existing `projects:`/`action:`/`actionLabel:` frontmatter (legacy persona Actions,
 * migrated once into the machine-local Macro library and no longer rendered
 * from the persona) is no longer editable here; saves pass it through untouched.
 */

/** One entry per unique `normalizeCwd(tab.cwd)` (so `/a/b/` and `/a/b` are one), sorted by name then cwd. */
function openProjectsOf(tabs: readonly { cwd: string }[]): OpenProject[] {
  const byCwd = new Map<string, OpenProject>()
  for (const t of tabs) {
    const cwd = typeof t.cwd === 'string' ? normalizeCwd(t.cwd) : ''
    if (cwd && !byCwd.has(cwd)) byCwd.set(cwd, { cwd, name: projectNameFromCwd(cwd) })
  }
  return [...byCwd.values()].sort((a, b) => a.name.localeCompare(b.name) || a.cwd.localeCompare(b.cwd))
}

/** Page frame of the views that only show (Missions, Tools): heading, view switch, filter. */
function ReadOnlyView({ eyebrow, title, tagline, filterLabel, filter, onFilterChange, view, onView, children }: {
  eyebrow: string; title: string; tagline: string
  filterLabel: string; filter: string; onFilterChange: (v: string) => void
  view: AgentsView; onView: (v: AgentsView) => void
  children: ReactNode
}) {
  return (
    <div className="flex flex-col gap-6 p-6 h-full min-h-0 overflow-auto">
      <div className="flex items-end gap-4">
        <div className="flex-1 min-w-0">
          <div className="text-[10.5px] font-semibold tracking-[0.1em] text-fg-faint uppercase">{eyebrow}</div>
          <h2 className="text-2xl font-semibold text-fg flex items-baseline gap-2.5 flex-wrap">
            <span>{title}</span>
            <span className="font-serif italic font-normal text-fg-dim">{tagline}</span>
          </h2>
        </div>
        <AgentsViewSwitch view={view} onView={onView} />
        <input
          value={filter} onChange={(e) => onFilterChange(e.target.value)} placeholder="Filter" aria-label={filterLabel}
          className="h-9 w-56 px-3 rounded-lg bg-bg-hi border border-line text-sm text-fg placeholder:text-fg-faint"
        />
      </div>
      {children}
    </div>
  )
}

function AgentLibraryComponent() {
  const [view, setView] = useState<AgentsView>('agents')
  const [listExpanded, toggleListExpanded] = useAgentsListExpanded()
  const { personas, refresh } = useAgentPersonasState((e) => toast.error(e.message || 'failed to load agent personas'))
  const [selectedName, setSelectedName] = useState<string | null>(null)
  // The built-in claude page. Not `selectedName === 'claude'`: a real claude.md is an ordinary persona.
  const [showClaude, setShowClaude] = useState(false)
  // A 'claude' deep link waiting for the personas: only the loaded list says whether a claude.md exists.
  const [claudeRequested, setClaudeRequested] = useState(false)
  const [filter, setFilter] = useState('')
  // Its own text: a missions filter must not hide agents when the view switches back.
  const [missionFilter, setMissionFilter] = useState('')
  const [toolFilter, setToolFilter] = useState('')
  // The mission a Tools chip asked for; a press of the view switch drops it.
  const [linkedMission, setLinkedMission] = useState<string | null>(null)
  // Shipped missions, as MissionsView read them; null = not known, so the header leaves it out.
  const [jobCount, setJobCount] = useState<number | null>(null)
  const switchView = (v: AgentsView) => { setLinkedMission(null); setView(v) }
  const [draft, setDraft] = useState<Draft | null>(null)
  const [creating, setCreating] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [rowConfirmDelete, setRowConfirmDelete] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // Every way of choosing an agent goes through here, so none can leave the claude page on top.
  const selectAgent = useCallback((name: string | null) => {
    setShowClaude(false); setClaudeRequested(false)
    setSelectedName(name)
  }, [])
  const openClaude = useCallback(() => {
    setView('agents')
    setDraft(null); setCreating(false); setConfirmDelete(false); setRowConfirmDelete(null)
    selectAgent(null)
    setShowClaude(true)
  }, [selectAgent])
  const mounted = useRef(true)
  useEffect(() => () => { mounted.current = false }, [])
  // Every open project, from the tab list. The claude page and the agent sheet use the active tab's
  // project only to pick what to show.
  // The selector returns the store's own array; the derived list is built in useMemo, never in it.
  const tabs = useSessions((s) => s.tabs)
  const openProjects = useMemo(() => openProjectsOf(tabs), [tabs])

  // Re-read after this page's own save; optionally select the saved persona.
  // (Mount + agents:changed refresh live in useAgentPersonasState.)
  const load = async (selectAfter?: string) => {
    const list = await refresh()
    if (list && selectAfter) selectAgent(selectAfter)
  }

  // agents:changed only fires as a write-echo from this app's OWN save/delete
  // (agentLibrary.cjs) — an external edit to ~/.claude/agents/*.md (or any
  // open project's overlay dir) is otherwise invisible until the next
  // manual reload. Watch those directories directly and re-list on any
  // add/change/unlink, in addition to (not instead of) the echo above.
  useAgentsDirWatch(openProjects.map((p) => p.cwd), () => load())

  // Cross-tab deep link: EpicDetail's read-only Agent+model chip (PRD
  // agent-epic-readback) navigates here to jump straight to the persona a
  // given Epic is running as. takePendingPersonaName covers the common
  // case — this component wasn't mounted yet when the chip was clicked — by
  // checking once on mount; the listener below covers the case where Agent
  // Library was already open.
  useEffect(() => {
    const pendingName = takePendingPersonaName()
    const request = (name: string) => {
      if (name === 'claude') { setClaudeRequested(true); return }
      // The link can arrive while Missions or Tools is open, or over an unsaved draft.
      setView('agents')
      setDraft(null); setCreating(false); setConfirmDelete(false); setRowConfirmDelete(null)
      selectAgent(name)
    }
    if (pendingName) request(pendingName)
    const h = (e: Event) => request((e as CustomEvent<string>).detail)
    window.addEventListener('sm:select-persona', h)
    return () => window.removeEventListener('sm:select-persona', h)
  }, [selectAgent])

  // Resolve a waiting 'claude' link: a real claude.md wins, else the built-in page. Declared before
  // the config-search effect so an explicit pick landing in the same commit wins.
  useEffect(() => {
    if (!claudeRequested || personas === null) return
    openClaude()
    if (personas.some((p) => p.name === 'claude')) selectAgent('claude')
  }, [claudeRequested, personas, openClaude, selectAgent])

  // A "Search all config" pick for this tab (`agents:<name>`): once the personas have
  // loaded, open the Agents view on that agent, clearing a filter that would hide it and
  // dropping any unsaved draft / new row. A miss keeps the selection. Either way the
  // request is consumed.
  const focusTab = useConfigSearchFocus((st) => st.tab)
  const focusId = useConfigSearchFocus((st) => st.id)
  const clearFocus = useConfigSearchFocus((st) => st.clear)
  useEffect(() => {
    if (focusTab !== 'agents' || !focusId || personas === null) return
    const name = focusId.startsWith('agents:') ? focusId.slice('agents:'.length) : null
    if (name && personas.some((p) => p.name === name)) {
      setView('agents')
      setFilter('')
      setDraft(null); setCreating(false); setConfirmDelete(false); setRowConfirmDelete(null)
      selectAgent(name)
    }
    clearFocus()
  }, [focusTab, focusId, personas, clearFocus, selectAgent])

  const pick = (name: string) => {
    setDraft(null); setCreating(false); setConfirmDelete(false); setRowConfirmDelete(null)
    selectAgent(name)
  }

  // The view switch lives inside the AGENTS FOLDER card while an agent is open (DESIGN_SPEC.md §5.3).
  // The roster, the Missions view and the Tools view carry it in their own headers.
  const undecidedCount = (personas ?? []).filter((p) => loadoutOf(p) === 'undecided').length
  const folderCard = (
    <ConfigFileCard
      eyebrow="AGENTS FOLDER"
      badge={personas?.length}
      path="~/.claude/agents/"
      note="The actor a session opens with — “you are acting as …”"
    >
      <AgentsViewSwitch view={view} onView={switchView} className="mt-1 self-start" />
      {undecidedCount > 0 && <span data-testid="agent-folder-undecided" className="mt-1 text-[11px] text-fg-dim">{undecidedCount} undecided</span>}
    </ConfigFileCard>
  )
  const openAgentView = (name: string) => { pick(name); setView('agents') }
  if (view === 'missions') {
    return (
      <ReadOnlyView
        eyebrow={`Missions · ${TAG_LIBRARY.length} you start${jobCount === null ? '' : ` · ${jobCount} run as jobs`}`} title="Missions" tagline="the job an agent is given"
        filterLabel="Filter missions" filter={missionFilter} onFilterChange={setMissionFilter} view={view} onView={switchView}
      >
        <MissionsView projects={openProjects} filter={missionFilter} onOpenAgent={openAgentView} initialMissionId={linkedMission} onJobCount={setJobCount} />
      </ReadOnlyView>
    )
  }
  if (view === 'tools') {
    return (
      <ReadOnlyView
        eyebrow="Tools · built-in, servers and packs" title="Tools" tagline="who can use what"
        filterLabel="Filter tools" filter={toolFilter} onFilterChange={setToolFilter} view={view} onView={switchView}
      >
        <ToolsView
          filter={toolFilter}
          onOpenAgent={openAgentView}
          onOpenClaude={openClaude}
          onOpenMission={(id) => { setMissionFilter(''); setLinkedMission(id); setView('missions') }}
        />
      </ReadOnlyView>
    )
  }

  if (personas === null) return <EmptyState title="loading…" />

  const needle = filter.toLowerCase()
  const filtered = personas.filter(
    (p) => !needle || p.name.toLowerCase().includes(needle) || (p.description ?? '').toLowerCase().includes(needle),
  )
  const saved = personas.find((p) => p.name === selectedName) ?? null
  const obj: Draft | null = draft ?? (saved ? toDraft(saved) : null)
  const dirty = !!draft && !!saved && JSON.stringify(draft) !== JSON.stringify(toDraft(saved))
  const isNew = creating

  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...(d ?? (saved ? toDraft(saved) : BLANK_DRAFT)), ...withToolEdit(patch) }))
  const create = () => { setShowClaude(false); setClaudeRequested(false); setDraft({ ...BLANK_DRAFT }); setCreating(true); setConfirmDelete(false) }
  const duplicate = () => {
    if (!obj) return
    setDraft({ ...obj, name: obj.name + '-copy' })
    setCreating(true)
  }
  const revert = () => { setDraft(null); setCreating(false) }

  const save = async () => {
    if (!obj) return
    if (!/^[a-z][a-z0-9-]*$/.test(obj.name)) {
      toast.error('agent name must be lowercase, hyphenated (e.g. "my-agent")')
      return
    }
    setBusy(true)
    try {
      const existing = isNew ? null : saved
      const editorFields: AgentPersonaSaveInput = {
        name: obj.name,
        originalName: existing?.name,
        description: obj.description,
        tools: obj.tools,
        model: obj.model,
        effort: obj.effort,
        color: obj.color,
        // Drop any tag that isn't in the closed WorkType union before sending — a persona
        // loaded with a stale/foreign tag (permitted on read) must not make every future save
        // of that persona fail agentPersonaSchema.cjs's validation.
        tags: toKnownTags(obj.tags),
        body: obj.body,
        // Always sent: 'claude' clears the agentCli: line. The model rides along only for a
        // non-Claude CLI with a non-blank value — the main-side schema rejects an empty one.
        agentCli: obj.agentCli,
        // Gear: every field the draft holds rides along, or savePersona silently drops it.
        ...(obj.mcpServers ? { mcpServers: obj.mcpServers } : {}),
        ...(obj.packs ? { packs: obj.packs } : {}),
        ...(obj.environment ? { environment: obj.environment } : {}),
        ...(saveLoadout(obj) ? { loadout: saveLoadout(obj) } : {}),
        ...(obj.agentCli !== 'claude' && obj.agentCliModel.trim() ? { agentCliModel: obj.agentCliModel.trim() } : {}),
      }
      // savePersona rewrites the whole file, so an existing persona is the base: title and the
      // legacy projects/action/actionLabel keys (not editable here) pass through untouched.
      const payload: AgentPersonaSaveInput = existing ? toPersonaSaveInput(existing, editorFields) : editorFields
      // The editor owns agentCliModel: a cleared/Claude model must not be resurrected from the saved base.
      if (!('agentCliModel' in editorFields)) delete payload.agentCliModel
      // Same for gear: a draft that holds none must not resurrect it from the saved base.
      if (!('mcpServers' in editorFields)) delete payload.mcpServers
      if (!('packs' in editorFields)) delete payload.packs
      if (!('environment' in editorFields)) delete payload.environment
      await window.api.agents.savePersona(payload)
      toast.info(isNew ? `created ${obj.name}` : `saved ${obj.name}`)
      setDraft(null); setCreating(false)
      await load(obj.name)
    } catch (e) {
      toast.error((e as Error).message || 'failed to save agent persona')
    } finally {
      setBusy(false)
    }
  }

  const remove = async () => {
    if (!saved) return
    setBusy(true)
    try {
      await window.api.agents.deletePersona({ name: saved.name })
      toast.info(`deleted ${saved.name}`)
      setConfirmDelete(false); setDraft(null); setCreating(false)
      await load()
    } catch (e) {
      toast.error((e as Error).message || 'failed to delete agent persona')
    } finally {
      setBusy(false)
    }
  }

  const removeRow = async (name: string) => {
    setBusy(true)
    try {
      await window.api.agents.deletePersona({ name })
      toast.info(`deleted ${name}`)
      setRowConfirmDelete(null)
      if (selectedName === name) { setDraft(null); setCreating(false) }
      await load()
    } catch (e) {
      toast.error((e as Error).message || 'failed to delete agent persona')
    } finally {
      setBusy(false)
    }
  }

  if (showClaude) {
    return (
      <div className="h-full min-h-0 overflow-auto p-6">
        <ClaudeAgentPage projects={openProjects} onBack={() => selectAgent(null)} />
      </div>
    )
  }

  // No agent selected (and not authoring a new one) = the roster landing.
  if (!selectedName && !creating) {
    return (
      <div className="flex flex-col h-full min-h-0">
        <AgentRoster
          personas={personas}
          filter={filter}
          onFilterChange={setFilter}
          onOpen={(name) => pick(name)}
          onOpenClaude={openClaude}
          onNew={create}
          view={view}
          onView={switchView}
        />
      </div>
    )
  }

  const list = (
    <>
      {folderCard}
      <button
        type="button"
        data-testid="agent-back-to-roster"
        onClick={() => { setDraft(null); setCreating(false); setConfirmDelete(false); setRowConfirmDelete(null); selectAgent(null) }}
        className="self-start text-[11px] text-fg-dim hover:text-fg"
      >
        ← All agents
      </button>
      <ConfigListToolbar filter={filter} onFilterChange={setFilter} placeholder="Filter" primaryLabel="+ New" onPrimary={create} />
      <div role="listbox" aria-label="Agents" className="flex flex-col gap-0.5">
        {isNew && obj && (
          <div data-agent-row-new="">
            <ConfigListRow
              title={obj.name}
              trailing={<span className="text-[10px] font-semibold text-accent">new</span>}
              meta={obj.description || undefined}
              selected
              onSelect={() => {}}
            />
          </div>
        )}
        {filtered.length === 0 && !isNew ? (
          <div className="px-3 py-1 text-xs text-fg-faint italic">no agent personas found</div>
        ) : (
          filtered.map((p) => {
            const isSelected = !isNew && p.name === saved?.name
            const isDirty = isSelected && dirty
            const confirming = rowConfirmDelete === p.name
            return (
              <div key={p.name} data-agent-row={p.name} className="group">
                <ConfigListRow
                  title={p.name}
                  selected={isSelected}
                  onSelect={() => pick(p.name)}
                  meta={<span data-testid="agent-row-loadout" className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="w-2 h-2 rounded-full shrink-0" style={{ background: LOADOUT_DOT[loadoutOf(p)] }} />{loadoutSummary(p)}</span>}
                  trailing={
                    <span className="flex items-center gap-1.5">
                      {isDirty && <span className="text-[10px] font-semibold text-accent">unsaved</span>}
                      {p.upgrade && <span data-testid={`agent-row-upgrade-${p.name}`}><Badge tone="accent">update</Badge></span>}
                      <span data-testid="agent-row-model" className="font-mono">{p.model ?? 'inherit'}</span>
                      {confirming ? (
                        <span className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                          <button
                            type="button"
                            onClick={() => removeRow(p.name)}
                            disabled={busy}
                            title={`Delete ${p.name}`}
                            className="text-[10px] font-semibold text-red-400 hover:text-red-300"
                          >
                            confirm
                          </button>
                          <button
                            type="button"
                            onClick={() => setRowConfirmDelete(null)}
                            title="Cancel"
                            className="text-[10px] text-fg-faint hover:text-fg"
                          >
                            cancel
                          </button>
                        </span>
                      ) : (
                        <button
                          type="button"
                          onClick={(e) => { e.stopPropagation(); setRowConfirmDelete(p.name) }}
                          title={`Delete ${p.name}`}
                          aria-label={`Delete ${p.name}`}
                          className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 text-fg-faint hover:text-red-400 transition-opacity"
                        >
                          ×
                        </button>
                      )}
                    </span>
                  }
                />
              </div>
            )
          })
        )}
      </div>
    </>
  )

  return (
    <div className="flex flex-col h-full min-h-0">
      <AgentWorkbench
        expanded={listExpanded}
        onToggle={toggleListExpanded}
        list={list}
        personas={filtered}
        selectedName={isNew ? null : saved?.name ?? null}
        onPick={pick}
        detail={
          obj ? (
            <>
              {(saved?.upgrade || saved?.retire) && !isNew && <PersonaUpgradeNotice persona={saved} onDone={() => load(saved.name)} />}
              <AgentSheet
              obj={obj}
              set={set}
              saved={saved}
              dirty={dirty}
              isNew={isNew}
              busy={busy}
              confirmDelete={confirmDelete}
              setConfirmDelete={setConfirmDelete}
              onDuplicate={duplicate}
              onRevert={revert}
              onSave={save}
              onDelete={remove}
              />
            </>
          ) : (
            <EmptyState title="select an agent" />
          )
        }
      />
    </div>
  )
}

// Memoized: no props; own data comes from store/IPC hooks inside the component.
export const AgentLibrary = memo(AgentLibraryComponent)
