import { useEffect, useMemo, useState, type ReactNode } from 'react'
import type { AgentMission, AgentPersona, Macro } from '../../../../preload/api'
import type { OpenProject } from './AgentDetail'
import { Modal } from '../../ui/Modal'
import { agentTagDef } from '../../../lib/agentTagDefs'
import { normalizeCwd } from '../../../lib/knownProjectAggregate'
import { FALLBACK_MISSION_TAGS } from '../../../lib/missionTags'
import { TAG_LIBRARY, type TagLibraryEntry } from '../../../lib/tagLibrary'
import { useAgentPersonasState } from '../../../lib/useAgentPersonas'
import { useAgentsDirWatch } from '../../../lib/useAgentsDirWatch'
import { useMacros } from '../../../lib/useMacros'
import { toast } from '../../../state/toast'

/**
 * MissionsView — read-only list of every mission: the work types a person starts (TAG_LIBRARY), the
 * missions that ship with the app and run as jobs, and one open project's own `.claude/missions/`.
 * A work type's text always comes from agentTagDef (its one source). The visible text never says
 * "tag", so TAG_LIBRARY's `description` / `developsVia` wording is not shown.
 */

export interface MissionsViewProps {
  projects: readonly OpenProject[]
  filter: string
  onOpenAgent: (name: string) => void
  /** Open this mission's detail once the missions are read (a link from the Tools view). */
  initialMissionId?: string | null
  /** Told how many missions ship with the app (never the filtered number); null while unknown. Pass a stable function. */
  onJobCount?: (n: number | null) => void
}

type Selected = { kind: 'start'; entry: TagLibraryEntry } | { kind: 'job'; mission: AgentMission }

const EVERY_TOOL = 'every tool'
const MAX_TOOL_CHIPS = 4

function developUse(entry: TagLibraryEntry): string {
  if (!entry.developsVia.startsWith('/develop')) return 'does not use /develop'
  return entry.requiresDevelopLoop ? 'queues with /develop' : '/develop only when asked'
}

/** Tool names as shown: '*' anywhere in the list means every tool. */
function toolNames(m: AgentMission): string[] {
  return m.tools.includes('*') ? [EVERY_TOOL] : m.tools
}

function toolChips(m: AgentMission): string[] {
  const names = toolNames(m)
  if (names.length) return names.length > MAX_TOOL_CHIPS ? [`${names.length} tools`] : names
  return [m.loadout === 'undecided' ? 'no tools listed' : 'no tools']
}

const matches = (needle: string, ...fields: (string | null)[]) =>
  !needle || fields.some((f) => !!f && f.toLowerCase().includes(needle))

function missionMatches(m: AgentMission, needle: string): boolean {
  return matches(needle, m.id, m.title, m.description, ...toolNames(m))
}

/** '' until the hot keys are read: naming 'Scheduler' before that could be wrong. */
function workTypeStarts(entry: TagLibraryEntry, macros: Macro[], loaded: boolean, personas: AgentPersona[] | null): string {
  const offered = FALLBACK_MISSION_TAGS.includes(entry.tag) || !!personas?.some((p) => p.tags.includes(entry.tag))
  const names = [...(offered ? ['New Session'] : []), ...macros.filter((m) => m.tag === entry.tag).map((m) => m.label)]
  if (names.length) return names.join(', ')
  return loaded && personas !== null ? 'Nothing starts it yet' : ''
}

function jobStarts(mission: AgentMission, macros: Macro[], loaded: boolean, cwd: string | null): string {
  const names = macros
    .filter((m) => m.mission === mission.id)
    // A project's mission can only be started by a hot key that project shows.
    .filter((m) => mission.source === 'mission' || m.projects.some((p) => p === '*' || (cwd !== null && normalizeCwd(p) === normalizeCwd(cwd))))
    .map((m) => m.label)
  if (names.length) return names.join(', ')
  return loaded ? 'Scheduler' : ''
}

/**
 * Shipped + project missions. `rowsCwd` says which project `rows` belong to, so a switch never shows
 * the old project's missions; the shipped ones stay up while the next read runs.
 */
function useMissions(cwd: string | null) {
  const [state, setState] = useState<{ rows: AgentMission[] | null; rowsCwd: string | null; failed: boolean }>({ rows: null, rowsCwd: null, failed: false })
  useEffect(() => {
    let live = true
    setState((s) => (s.failed ? { ...s, failed: false } : s))
    void (async () => {
      try {
        const rows = await window.api.agents.listMissions(cwd ? { cwd } : {})
        if (live) setState({ rows, rowsCwd: cwd, failed: false })
      } catch (e) {
        if (!live) return
        setState((s) => ({ ...s, failed: true }))
        toast.error(`Could not load missions: ${(e as Error)?.message || String(e)}`)
      }
    })()
    return () => { live = false }
  }, [cwd])
  return state
}

export function MissionsView({ projects, filter, onOpenAgent, initialMissionId = null, onJobCount }: MissionsViewProps) {
  const [pickedCwd, setPickedCwd] = useState<string | null>(null)
  const [selected, setSelected] = useState<Selected | null>(null)
  const { personas, refresh } = useAgentPersonasState((e) => toast.error(e.message || 'failed to load agents'))
  useAgentsDirWatch([], () => { void refresh() })
  const { macros, loaded } = useMacros()

  const project = projects.find((p) => p.cwd === pickedCwd) ?? projects[0] ?? null
  const cwd = project?.cwd ?? null
  const { rows, rowsCwd, failed } = useMissions(cwd)

  // Opened once: closing the detail or switching project must not bring it back.
  const [pendingId, setPendingId] = useState(initialMissionId)
  useEffect(() => {
    if (pendingId === null || rows === null) return
    setPendingId(null)
    const mission = rows.find((m) => m.id === pendingId)
    if (mission) setSelected({ kind: 'job', mission })
  }, [pendingId, rows])

  const needle = filter.trim().toLowerCase()
  const workTypes = TAG_LIBRARY.filter((e) => matches(needle, e.label, agentTagDef(e.tag).description))
  const jobs = useMemo(() => rows?.filter((m) => m.source === 'mission') ?? null, [rows])
  const jobCount = jobs?.length ?? null
  useEffect(() => { onJobCount?.(jobCount) }, [jobCount, onJobCount])
  const own = useMemo(
    () => (rowsCwd === cwd ? rows?.filter((m) => m.source === 'project-mission') ?? null : null),
    [rows, rowsCwd, cwd],
  )

  const jobGroup = (list: AgentMission[] | null, keyPrefix: string, empty: string) => {
    if (list === null) return <Note>{failed ? 'Could not load missions.' : 'Loading…'}</Note>
    if (list.length === 0) return <Note>{empty}</Note>
    const shown = list.filter((m) => missionMatches(m, needle))
    if (shown.length === 0) return <Note>No missions match.</Note>
    return (
      <Grid>
        {shown.map((m) => (
          <MissionCard
            key={m.id}
            testId={`mission-card-${keyPrefix}-${m.id}`}
            name={m.id}
            description={m.description ?? 'No description.'}
            starts={jobStarts(m, macros, loaded, cwd)}
            chips={[...toolChips(m), ...m.mcpServers, ...m.packs]}
            onOpen={() => setSelected({ kind: 'job', mission: m })}
          />
        ))}
      </Grid>
    )
  }

  return (
    <div data-testid="missions-view" className="flex flex-col gap-6">
      <Group testId="missions-group-start" title="You start" note="the work a session is opened for">
        {workTypes.length === 0 ? <Note>No missions match.</Note> : (
          <Grid>
            {workTypes.map((entry) => (
              <MissionCard
                key={entry.tag}
                testId={`mission-card-start-${entry.tag}`}
                name={entry.label}
                description={agentTagDef(entry.tag).description}
                starts={workTypeStarts(entry, macros, loaded, personas)}
                chips={[developUse(entry)]}
                onOpen={() => setSelected({ kind: 'start', entry })}
              />
            ))}
          </Grid>
        )}
      </Group>

      <Group testId="missions-group-jobs" title="Run as jobs" note="come with the app">
        {jobGroup(jobs, 'job', 'No missions found.')}
      </Group>

      <Group
        testId="missions-group-project"
        title="This project's"
        note=".claude/missions/"
        control={project && (
          <select
            data-testid="missions-project-picker"
            aria-label="Project"
            value={project.cwd}
            onChange={(e) => setPickedCwd(e.target.value)}
            className="h-7 px-2 rounded border border-line bg-bg-hi text-xs text-fg"
          >
            {projects.map((p) => <option key={p.cwd} value={p.cwd} title={p.cwd}>{p.name}</option>)}
          </select>
        )}
      >
        {project ? jobGroup(own, 'project', 'No missions in this project yet.') : <Note>Open a project to see its missions.</Note>}
      </Group>

      {selected && (
        <MissionDetail
          selected={selected}
          personas={personas}
          starts={selected.kind === 'start'
            ? workTypeStarts(selected.entry, macros, loaded, personas)
            : jobStarts(selected.mission, macros, loaded, cwd)}
          onOpenAgent={onOpenAgent}
          onClose={() => setSelected(null)}
        />
      )}
    </div>
  )
}

function Group({ testId, title, note, control, children }: { testId: string; title: string; note: string; control?: ReactNode; children: ReactNode }) {
  return (
    <section data-testid={testId} aria-label={title} className="flex flex-col gap-2.5">
      <div className="flex items-center gap-2 text-[13px]">
        <h3 className="font-semibold text-fg">{title}</h3>
        <span className="text-fg-dim">— {note}</span>
        {control}
      </div>
      {children}
    </section>
  )
}

function Grid({ children }: { children: ReactNode }) {
  return <div className="grid gap-3 grid-cols-[repeat(auto-fill,minmax(240px,1fr))]">{children}</div>
}

function Note({ children }: { children: ReactNode }) {
  return <div className="px-3.5 py-3 rounded-2xl bg-bg-hi border border-line text-[13px] text-fg-dim">{children}</div>
}

function Chips({ items }: { items: string[] }) {
  return (
    <span className="flex flex-wrap gap-1">
      {items.map((c, i) => (
        <span key={`${i}-${c}`} className="px-1.5 py-0.5 rounded bg-bg border border-line text-[10.5px] font-mono text-fg-dim break-all">{c}</span>
      ))}
    </span>
  )
}

function MissionCard({ testId, name, description, starts, chips, onOpen }: {
  testId: string; name: string; description: string; starts: string; chips: string[]; onOpen: () => void
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onOpen}
      className="text-left flex flex-col gap-1.5 p-3.5 rounded-2xl bg-bg-hi border border-line hover:border-fg-faint focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
    >
      <span className="text-[13px] font-semibold text-fg break-words">{name}</span>
      <span className="text-[13px] text-fg-dim line-clamp-3" title={description}>{description}</span>
      <span data-testid="mission-starts" className="mt-auto pt-1 text-[13px] text-fg-faint line-clamp-2" title={starts}>{starts}</span>
      <Chips items={chips} />
    </button>
  )
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <div className="text-[10.5px] uppercase tracking-wide text-fg-faint mb-1.5 font-mono">{label}</div>
      <div className="text-xs text-fg-dim">{children}</div>
    </div>
  )
}

function MissionDetail({ selected, personas, starts, onOpenAgent, onClose }: {
  selected: Selected
  personas: AgentPersona[] | null
  starts: string
  onOpenAgent: (name: string) => void
  onClose: () => void
}) {
  const isStart = selected.kind === 'start'
  const def = isStart ? agentTagDef(selected.entry.tag) : null
  const name = isStart ? selected.entry.label : selected.mission.id
  const description = def ? def.description : !isStart ? selected.mission.description : null
  const instructions = def ? def.initialPromptTemplate : !isStart ? selected.mission.body : ''
  const carriers = isStart ? personas?.filter((p) => p.tags.includes(selected.entry.tag)) ?? null : null

  return (
    <Modal open onClose={onClose} title={name} size="lg" fillHeight>
      <div data-testid="mission-detail" className="flex-1 min-h-0 flex flex-col gap-4">
        <div className="flex-1 min-h-0 overflow-y-auto flex flex-col gap-4">
          {!isStart && selected.mission.title && selected.mission.title !== name && <div className="text-sm text-fg">{selected.mission.title}</div>}
          {description && <div className="text-xs text-fg-dim leading-relaxed">{description}</div>}
          {starts && <Field label="What starts it">{starts}</Field>}
          {isStart ? (
            <>
              <Field label="How it uses /develop">{developUse(selected.entry)}</Field>
              <Field label="Agents that carry it">
                {carriers === null ? 'Loading…' : carriers.length === 0 ? 'No agent carries it yet.' : (
                  <span className="flex flex-wrap gap-1.5">
                    {carriers.map((p) => (
                      <button
                        type="button"
                        key={p.name}
                        data-testid={`mission-agent-${p.name}`}
                        onClick={() => onOpenAgent(p.name)}
                        className="bg-bg-elev border border-line rounded px-2 py-0.5 text-[11px] font-mono text-fg-dim hover:text-fg hover:bg-bg-hi"
                      >
                        {p.name}
                      </button>
                    ))}
                  </span>
                )}
              </Field>
            </>
          ) : (
            <>
              <Field label="File"><span className="font-mono break-all">{selected.mission.path}</span></Field>
              <Field label="Tools">
                {toolNames(selected.mission).length ? <Chips items={toolNames(selected.mission)} /> : toolChips(selected.mission)[0]}
              </Field>
              {selected.mission.mcpServers.length > 0 && <Field label="Servers"><Chips items={selected.mission.mcpServers} /></Field>}
              {selected.mission.packs.length > 0 && <Field label="Packs"><Chips items={selected.mission.packs} /></Field>}
            </>
          )}
          <Field label={isStart ? "Instructions — sent before the person's goal" : 'Instructions'}>
            <pre data-testid="mission-instructions" className="whitespace-pre-wrap break-words bg-bg-hi border border-line rounded p-3 leading-relaxed font-sans">{instructions}</pre>
          </Field>
        </div>
        <button
          type="button"
          data-testid="mission-detail-close"
          onClick={onClose}
          className="self-end h-8 px-3 rounded border border-line text-xs text-fg hover:bg-bg-hi"
        >
          Close
        </button>
      </div>
    </Modal>
  )
}
