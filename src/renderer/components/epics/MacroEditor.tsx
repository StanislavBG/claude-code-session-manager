/**
 * MacroEditor — inline create/edit card for one hot-key Macro (label, agent,
 * tag, initial prompt). Rendered below the strip buttons in the narrow sidebar
 * rail, so every field stacks vertically. Saves through `window.api.macros`.
 * Project Home's Tools pane mounts it for "Add a tool" with `defaultSurface`
 * 'project-home'.
 *
 * A macro of this one project (new, or stored as exactly [cwd]) may also move
 * to 'project-video' — this project's Project Home ▸ Video — which saves
 * projects [cwd] and hides the project-scope controls. The editor never sends
 * `job`, so a Video tool keeps its stored job either way. Built-ins never
 * change surface.
 */
import { useEffect, useMemo, useState } from 'react'
import type { AgentPersona, Macro, MacroInput } from '../../../preload/api'
import { toast } from '../../state/toast'
import { missionTagsForAgent } from '../../lib/missionTags'
import { tagLibraryEntry } from '../../lib/tagLibrary'
import { macroPlaceholders } from '../../lib/macroPrompt'
import { OPERATOR_ACTOR } from '../../lib/epicAgentDefault'
import { basename } from '../../lib/basename'
import { normalizeCwd } from '../../lib/knownProjectAggregate'
import { useSessions } from '../../state/sessions'
import { AgentPicker } from './AgentPicker'

export const MACRO_LABEL_MAX = 60
export const MACRO_PROMPT_MAX = 8000

const FIELD =
  'w-full rounded-md border border-line bg-bg px-2 py-1 text-[12px] text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent'
const INPUT_NAME_RE = /^[a-z][a-z0-9_]{0,31}$/
const LABEL = 'font-mono text-[10px] font-semibold tracking-[1px] uppercase text-fg-faint'

export interface MacroEditorProps {
  /** Active project cwd — the default (and only) project for a new macro. */
  cwd: string
  agents: AgentPersona[]
  /** Set = edit mode (prefilled, keeps `projects` unless the checkbox changes). */
  macro?: Macro | null
  /** Live library copy of `macro` (by id). Save takes `projects` from it so a
   *  manage-panel toggle made while the editor is open isn't reverted. */
  latest?: Macro | null
  /** "Shown on" preset for a NEW macro (edit mode keeps the macro's own). Default 'sessions'. */
  defaultSurface?: Macro['surface']
  onClose: () => void
}

/** A new macro starts on the operator agent; without it, on the first one. */
function startingAgent(agents: AgentPersona[]): string {
  return (agents.find((a) => a.name === OPERATOR_ACTOR) ?? agents[0])?.name ?? ''
}

export function MacroEditor({ cwd, agents, macro, latest, defaultSurface, onClose }: MacroEditorProps) {
  const [label, setLabel] = useState(macro?.label ?? '')
  const [agentName, setAgentName] = useState(macro?.agentName ?? startingAgent(agents))
  const [tag, setTag] = useState<string>(macro?.tag ?? '')
  const [prompt, setPrompt] = useState(macro?.prompt ?? '')
  const initialEverywhere = macro ? macro.projects.includes('*') : false
  const [everywhere, setEverywhere] = useState(initialEverywhere)
  const [surface, setSurface] = useState<Macro['surface']>(
    macro ? (macro.surface ?? 'sessions') : (defaultSurface ?? 'sessions'),
  )
  // A Project Home tool is part of every project's Project Home — only what it
  // generates is per project. `everywhere` keeps the user's own choice so
  // switching back to Sessions restores it.
  const projectHome = surface === 'project-home'
  // A Video tool belongs to this one project: projects is always [cwd].
  const projectVideo = surface === 'project-video'
  const ofThisProject =
    !macro ||
    macro.surface === 'project-video' ||
    (macro.projects.length === 1 && macro.projects[0] !== '*' && normalizeCwd(macro.projects[0]) === normalizeCwd(cwd))
  const offerVideo = !macro?.builtin && ofThisProject
  const [inputs, setInputs] = useState<MacroInput[]>(macro?.inputs ?? [])
  const storedTargets = macro?.autoStartTargets
  const [autoMode, setAutoMode] = useState<'off' | 'all' | 'selected'>(
    !storedTargets || storedTargets.length === 0 ? 'off' : storedTargets.includes('*') ? 'all' : 'selected',
  )
  const [autoSelected, setAutoSelected] = useState<string[]>(
    storedTargets && !storedTargets.includes('*') ? storedTargets : [],
  )
  const tabs = useSessions((s) => s.tabs)
  const autoProjects = useMemo(() => {
    const open = tabs.map((t) => t.cwd).filter((c): c is string => !!c && c !== cwd)
    const extra = (storedTargets ?? []).filter((c) => c !== '*' && c !== cwd)
    return Array.from(new Set([...open, ...extra]))
  }, [tabs, cwd, storedTargets])
  const [scriptStart, setScriptStart] = useState(macro?.scriptStart === true)
  const [saving, setSaving] = useState(false)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Agents load asynchronously — adopt the starting agent once they arrive.
  useEffect(() => {
    if (!agentName && agents.length > 0) setAgentName(startingAgent(agents))
  }, [agents, agentName])

  const agent = agents.find((a) => a.name === agentName) ?? null
  // Empty list = still loading (or no personas); never judge the agent missing then.
  const agentMissing = agents.length > 0 && agentName !== '' && !agent
  let tags: string[] = missionTagsForAgent(agent)
  // Unknown/not-yet-loaded agent: keep the macro's own tag selectable so it is never lost.
  if (!agent && tag && !tags.includes(tag)) tags = [tag, ...tags]
  const activeTag = tag && tags.includes(tag) ? tag : tags[0]

  // Snap only on an explicit user agent change (never on load / missing agent).
  const changeAgent = (name: string) => {
    setAgentName(name)
    const allowed: string[] = missionTagsForAgent(agents.find((a) => a.name === name) ?? null)
    if (!allowed.includes(activeTag)) setTag(allowed[0])
  }

  useEffect(() => {
    const esc = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', esc)
    return () => document.removeEventListener('keydown', esc)
  }, [onClose])

  const trimmedLabel = label.trim()
  const trimmedPrompt = prompt.trim()
  const hadInputs = (macro?.inputs?.length ?? 0) > 0
  const placeholders = macroPlaceholders(prompt)
  const declared = new Set(inputs.map((i) => i.name))
  const undeclared = placeholders.filter((n) => !declared.has(n))
  const inputsValid =
    undeclared.length === 0 &&
    inputs.every((i) => INPUT_NAME_RE.test(i.name)) &&
    declared.size === inputs.length
  const valid = trimmedLabel.length > 0 && trimmedPrompt.length > 0 && agentName !== '' && inputsValid
  const patchInput = (idx: number, patch: Partial<MacroInput>) =>
    setInputs((rows) => rows.map((r, i) => (i === idx ? { ...r, ...patch } : r)))

  const deleteEverywhere = async () => {
    if (!macro) return
    setError(null)
    try {
      await window.api.macros.delete({ id: macro.id })
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setConfirmingDelete(false)
    }
  }

  const save = async () => {
    if (!valid || saving) return
    setSaving(true)
    setError(null)
    try {
      let projects: string[]
      const base = latest ?? macro
      if (projectHome) projects = ['*']
      else if (projectVideo) projects = [cwd]
      else if (!base) projects = everywhere ? ['*'] : [cwd]
      else if (everywhere === initialEverywhere) projects = base.projects
      else if (everywhere) projects = ['*']
      else projects = base.projects.includes('*') ? [cwd] : base.projects
      await window.api.macros.save({
        ...(macro ? { id: macro.id } : {}),
        label: trimmedLabel,
        agentName,
        tag: activeTag as Macro['tag'],
        prompt: trimmedPrompt,
        projects,
        ...(macro?.builtin ? {} : { surface }),
        autoStartTargets: autoMode === 'all' ? ['*'] : autoMode === 'selected' ? autoSelected : [],
        scriptStart,
        ...(hadInputs || inputs.length > 0
          ? {
              inputs: inputs.map((i) => ({
                ...i,
                label: i.label.trim() || i.name,
                required: i.required === true,
                ...(i.default ? { default: i.default } : {}),
              })),
            }
          : {}),
      })
      toast.info(macro ? `Macro "${trimmedLabel}" updated` : `Macro "${trimmedLabel}" saved`)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <form
      data-testid="macro-editor"
      className="flex flex-col gap-2 rounded-lg border border-line bg-bg-hi p-2.5"
      onSubmit={(e) => {
        e.preventDefault()
        void save()
      }}
    >
      <div className="flex flex-col gap-1">
        <label className={LABEL} htmlFor="macro-label">Label</label>
        <input
          id="macro-label"
          data-testid="macro-label"
          className={FIELD}
          value={label}
          maxLength={MACRO_LABEL_MAX}
          placeholder="e.g. Sweep"
          onChange={(e) => setLabel(e.target.value)}
          autoFocus
        />
      </div>

      <div className="flex flex-col gap-1">
        <span className={LABEL}>Agent</span>
        <AgentPicker agents={agents} value={agentName} onChange={changeAgent} />
        {agentMissing && (
          <div role="alert" data-testid="macro-agent-missing" className="text-[11.5px] text-amber-500">
            agent {agentName} not found
          </div>
        )}
      </div>

      <div className="flex flex-col gap-1">
        <span className={LABEL}>Tag</span>
        <div className="flex flex-wrap gap-1" role="group" aria-label="Tag">
          {tags.map((t) => (
            <button
              key={t}
              type="button"
              data-testid="macro-tag"
              data-tag={t}
              aria-pressed={t === activeTag}
              onClick={() => setTag(t)}
              className={`rounded-md border px-2 py-0.5 text-[11px] font-semibold transition-colors ${
                t === activeTag ? 'bg-accent text-white border-transparent' : 'bg-bg text-fg-dim border-line hover:text-fg'
              }`}
            >
              {tagLibraryEntry(t as never).label}
            </button>
          ))}
        </div>
      </div>

      <div className="flex flex-col gap-1">
        <label className={LABEL} htmlFor="macro-prompt">Initial prompt</label>
        <textarea
          id="macro-prompt"
          data-testid="macro-prompt"
          className={`${FIELD} min-h-[88px] resize-y`}
          value={prompt}
          maxLength={MACRO_PROMPT_MAX}
          placeholder="What should the new session do first?"
          onChange={(e) => setPrompt(e.target.value)}
        />
      </div>

      {placeholders.length > 0 && (
        <div data-testid="macro-placeholders" className="flex flex-wrap gap-1 text-[11px] text-fg-dim">
          {placeholders.map((n) =>
            declared.has(n) ? (
              <code key={n}>{`{{${n}}}`}</code>
            ) : (
              <code key={n} data-testid="macro-undeclared-placeholder" className="text-amber-500">
                {`{{${n}}}`} (no input)
              </code>
            ),
          )}
        </div>
      )}

      <div data-testid="macro-inputs" className="flex flex-col gap-1">
        <span className={LABEL}>Inputs</span>
        {inputs.map((row, idx) => (
          <div key={idx} data-testid="macro-input-row" className="flex flex-col gap-1 rounded-md border border-line p-1.5">
            <input
              data-testid="macro-input-name"
              className={FIELD}
              value={row.name}
              placeholder="name (e.g. stream)"
              aria-invalid={!INPUT_NAME_RE.test(row.name)}
              onChange={(e) => patchInput(idx, { name: e.target.value })}
            />
            <input
              data-testid="macro-input-label"
              className={FIELD}
              value={row.label}
              placeholder="label"
              onChange={(e) => patchInput(idx, { label: e.target.value })}
            />
            <input
              data-testid="macro-input-default"
              className={FIELD}
              value={row.default ?? ''}
              placeholder="default"
              onChange={(e) => patchInput(idx, { default: e.target.value })}
            />
            <div className="flex items-center justify-between">
              <label className="flex items-center gap-1.5 text-[11.5px] text-fg-dim">
                <input
                  type="checkbox"
                  data-testid="macro-input-required"
                  checked={row.required === true}
                  onChange={(e) => patchInput(idx, { required: e.target.checked })}
                />
                Required
              </label>
              <button
                type="button"
                data-testid="macro-input-remove"
                onClick={() => setInputs((rows) => rows.filter((_, i) => i !== idx))}
                className="text-[11.5px] font-semibold text-fg-dim hover:text-fg"
              >
                Remove
              </button>
            </div>
          </div>
        ))}
        <button
          type="button"
          data-testid="macro-input-add"
          onClick={() => setInputs((rows) => [...rows, { name: '', label: '' }])}
          className="self-start rounded-md border border-line bg-bg px-2 py-0.5 text-[11.5px] font-semibold text-fg-dim hover:text-fg"
        >
          Add input
        </button>
      </div>

      {!macro?.builtin && (
        <div className="flex flex-col gap-1">
          <label className={LABEL} htmlFor="macro-surface">Shown on</label>
          <select
            id="macro-surface"
            data-testid="macro-surface"
            className={FIELD}
            value={surface}
            onChange={(e) => setSurface(e.target.value as Macro['surface'])}
          >
            <option value="sessions">Sessions</option>
            <option value="project-home">Project Home</option>
            {offerVideo && <option value="project-video">Project Home ▸ Video — this project only</option>}
          </select>
          <div className="text-[11px] text-fg-faint">
            {projectVideo
              ? 'Project Home ▸ Video lists it in this project only.'
              : 'Project Home lists it under Tools on every project\'s Project Home page.'}
          </div>
        </div>
      )}

      {!projectVideo && (
        <label className="flex items-center gap-1.5 text-[11.5px] text-fg-dim">
          <input
            type="checkbox"
            data-testid="macro-everywhere"
            checked={projectHome || everywhere}
            disabled={projectHome}
            onChange={(e) => setEverywhere(e.target.checked)}
          />
          Show in every project
        </label>
      )}
      {projectHome && (
        <div data-testid="macro-everywhere-note" className="text-[11px] text-fg-faint">
          Project Home tools are part of every project&apos;s Project Home. What a tool generates stays with each project.
        </div>
      )}

      <div className="flex flex-col gap-1">
        <label className={LABEL} htmlFor="macro-auto-start-mode">Can start work in other projects</label>
        <select
          id="macro-auto-start-mode"
          data-testid="macro-auto-start-mode"
          className={FIELD}
          value={autoMode}
          onChange={(e) => setAutoMode(e.target.value as 'off' | 'all' | 'selected')}
        >
          <option value="off">Off</option>
          <option value="all">All projects</option>
          <option value="selected">Selected projects</option>
        </select>
        {autoMode === 'selected' &&
          autoProjects.map((p) => (
            <label key={p} title={p} className="flex items-center gap-1.5 text-[11.5px] text-fg-dim">
              <input
                type="checkbox"
                data-testid="macro-auto-start-project"
                data-cwd={p}
                title={p}
                checked={autoSelected.includes(p)}
                onChange={(e) =>
                  setAutoSelected((cur) => (e.target.checked ? [...cur, p] : cur.filter((x) => x !== p)))
                }
              />
              {basename(p)}
            </label>
          ))}
        <div className="text-[11px] text-fg-faint">
          Work this macro sends to another project starts without approval.
        </div>
      </div>

      <div className="flex flex-col gap-1">
        <label className="flex items-center gap-1.5 text-[11.5px] text-fg-dim">
          <input
            type="checkbox"
            data-testid="macro-editor-script-start"
            checked={scriptStart}
            onChange={(e) => setScriptStart(e.target.checked)}
          />
          Can be started by a script
        </label>
        <div className="text-[11px] text-fg-faint">
          A local script with the admin token (for example a systemd timer) may start this macro with POST /admin/macros/run, without a press. Its Can start work in other projects setting applies to those runs too.
        </div>
      </div>

      {error && (
        <div role="alert" data-testid="macro-error" className="text-[11.5px] text-red-500">
          {error}
        </div>
      )}

      <div className="flex items-center justify-end gap-1.5">
        {macro && !macro.builtin && (
          <div className="mr-auto flex items-center gap-1.5 text-[11.5px]">
            {confirmingDelete ? (
              <>
                <span className="text-fg-dim">Delete from every project?</span>
                <button type="button" data-testid="macro-delete-everywhere-yes" onClick={() => void deleteEverywhere()} className="font-semibold text-red-500">
                  Yes
                </button>
                <button type="button" data-testid="macro-delete-everywhere-no" onClick={() => setConfirmingDelete(false)} className="text-fg-dim hover:text-fg">
                  No
                </button>
              </>
            ) : (
              <button type="button" data-testid="macro-delete-everywhere" onClick={() => setConfirmingDelete(true)} className="font-semibold text-fg-dim hover:text-red-500">
                Delete everywhere
              </button>
            )}
          </div>
        )}
        <button
          type="button"
          data-testid="macro-cancel"
          onClick={onClose}
          className="rounded-md border border-line bg-bg px-2.5 py-1 text-[11.5px] font-semibold text-fg-dim hover:text-fg"
        >
          Cancel
        </button>
        <button
          type="submit"
          data-testid="macro-save"
          disabled={!valid || saving}
          className="rounded-md border border-transparent bg-accent px-2.5 py-1 text-[11.5px] font-semibold text-white shadow-sm disabled:opacity-40 disabled:cursor-not-allowed"
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
    </form>
  )
}
