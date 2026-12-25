import { useEffect, useMemo, useRef, useState } from 'react'
import { usePromptSessions, type PromptSession } from '../../state/promptSessions'
import { useSessions } from '../../state/sessions'
import { useKnownProjects } from '../../lib/useKnownProjects'
import { compactPath } from '../../lib/compactPath'
import { basename } from '../../lib/basename'
import { useHomeDir } from '../../lib/useHomeDir'
import { resolveEpicProject } from '../../lib/epicProjectScope'
import { AttachButton, AttachTray, attachLongPastedText, attachPastedFiles, resolveAttachmentPaths, useAttachments } from './attachments'
import { composeEpicIntake, GOAL_TEXT_MAX_CHARS } from '../../lib/epicIntake'
import { EpicRuntimeOverride } from './EpicRuntimeOverride'
import { useEffectiveModelInfo } from '../../lib/effectiveModelInfo'
import { EffectiveRuntimeLine } from './EffectiveRuntimeLine'
import { useChat } from '../../state/chat'
import { usePendingRestore } from '../../state/pendingRestore'
import { toast } from '../../state/toast'
import { NO_HANDLER_RE, notifyRestartRequired } from '../../lib/ipcSkew'
import { computeGroundingBoard, summarizeGroundingBoard, type GroundingGroup } from '../../lib/groundingBoard'
import { agentTagDef } from '../../lib/agentTagDefs'
import { tagLibraryEntry, NO_MISSION, type EpicTag } from '../../lib/tagLibrary'
import { useAgentPersonasState } from '../../lib/useAgentPersonas'
import { missionTagsForAgent } from '../../lib/missionTags'
import { CONTEXT_INJECTIONS, CONTEXT_INJECTION_ORDER, resolveContextInjections, type ContextInjectionKey } from '../../lib/contextInjections'
import { Badge } from '../ui/Badge'
import { Tooltip } from '../ui/Tooltip'
import type { AgentPersona, DelegationReadiness, DelegationReadinessCheck, InstallGuardResult, PackListRow, RestorableSession } from '../../../preload/api'
import { AgentPicker, agentDot, NO_AGENT } from './AgentPicker'
import { pickDefaultEpicAgent, readDefaultEpicAgent, saveDefaultEpicAgent } from '../../lib/epicAgentDefault'
import { AgentCliPicker, type AgentCliChoice } from './AgentCliPicker'
import { agentCliLabel } from '../../lib/agentCliCatalog'
import { useAgentCliDetect } from '../../lib/useAgentCliDetect'
import { useLocalModels } from '../../lib/useLocalModels'
import { draftFieldsFromEpic, hasDraftContent, isEditableDraft } from '../../lib/epicDraft'
import { RestoreSessionPanel, restorableSessionLabel, restorableSessionMeta } from './RestoreSessionPanel'

const SUBTITLE_DETAIL = 'One goal per Epic — fixed for the life of its session. The title and objective are sent as the first message the moment you start it, so the agent is already working when it opens.'
const GOAL_PLACEHOLDER = 'The objective, in a sentence or two — sent as the first instruction. ⌘V to attach a screenshot.'
const RESTORE_GOAL_PLACEHOLDER = 'What should this session do next? Sent as the next message after its history.'
const JUST_CLAUDE_NOTE = 'Just Claude — no agent, no mission, no develop loop. Your goal is sent as written.'
const FRESH_DRAFT_RESTORE_NOTE = 'A saved draft keeps its own session. To continue an earlier Claude Code session, start a new session instead.'

// The readiness checks Session Manager can close itself, one press each. Keyed
// by the check's fixAction; the two installers share one result shape and one
// renderer path (installGuard below) — only the api method and the hook's
// user-facing name differ.
type GuardFixAction = NonNullable<DelegationReadinessCheck['fixAction']>
interface GuardInstaller {
  name: string
  testId: string
  // Checked BEFORE `install` is ever called, so a preload that predates the
  // bundle (`window.api.app.installXGuard` simply absent) surfaces as the
  // same explicit restart toast as a live IPC rejection, never a raw
  // "install is not a function" TypeError thrown out of the click handler.
  available: () => boolean
  install: (cwd: string) => Promise<InstallGuardResult>
}
const GUARD_INSTALLERS: Record<GuardFixAction, GuardInstaller> = {
  'install-prd-write-guard': {
    name: 'PRD-write guard',
    testId: 'delegation-readiness-fix-prd-write-guard',
    available: () => typeof window.api?.app?.installPrdWriteGuard === 'function',
    install: (cwd) => window.api.app.installPrdWriteGuard(cwd),
  },
  'install-destructive-git-guard': {
    name: 'Destructive-git guard',
    testId: 'delegation-readiness-fix-destructive-git-guard',
    available: () => typeof window.api?.app?.installDestructiveGitGuard === 'function',
    install: (cwd) => window.api.app.installDestructiveGitGuard(cwd),
  },
  'install-inline-implementation-guard': {
    name: 'Inline-implementation guard',
    testId: 'delegation-readiness-fix-inline-implementation-guard',
    available: () => typeof window.api?.app?.installInlineImplementationGuard === 'function',
    install: (cwd) => window.api.app.installInlineImplementationGuard(cwd),
  },
  'install-self-schedule-guard': {
    name: 'Self-schedule guard',
    testId: 'delegation-readiness-fix-self-schedule-guard',
    available: () => typeof window.api?.app?.installSelfScheduleGuard === 'function',
    install: (cwd) => window.api.app.installSelfScheduleGuard(cwd),
  },
}

// Every press logs to the console under this prefix (attempt + outcome), so a
// press that produces no visible effect can still be diagnosed from devtools
// even when no toast/main-log evidence is otherwise obvious.
const GUARD_INSTALL_LOG_PREFIX = '[NewEpicCard.installGuard]'


const AUTOSAVE_DEBOUNCE_MS = 800

/** Marks buildIntake's over-limit Error so autosave can tell it from a failed save. */
const GOAL_TOO_LONG = 'GoalTooLongError'
/** Marks the Error that stops Start / Save draft when a file was not saved; resolveAttachmentPaths already showed why. */
const ATTACHMENT_NOT_SAVED = 'AttachmentNotSavedError'

/** The goal Start sends when the goal box is empty. Names are file names, so line breaks are flattened. */
function startFromFilesGoal(names: string[]): string {
  const list = names.map((n) => n.replace(/[\r\n]+/g, ' ')).join(', ')
  return `Start with the attached ${names.length === 1 ? 'file' : 'files'}: ${list}.`
}

/** One render's view of the form, kept in a ref so autosave never reads a stale closure. */
interface AutosaveSnap {
  cwd: string
  sig: string
  title: string
  hasContent: boolean
  run: () => Promise<void>
}


/**
 * Centered New Epic creation card — replaces ProjectsLanding's "New starting
 * prompt" form, rendered in the right pane (not a modal). Two independent
 * selections ground the session: AGENT (who runs it — Agent Library, left
 * column) and MISSION (what it's for — Missions, right column), never one
 * conflated picker. An "advanced" toggle flips the card to a read-only
 * grounding board (lib/groundingBoard.ts) showing the real System/Project/
 * Local context this Epic's session will load. Design:
 * session-manager-operations/design-mocks/epics/DESIGN_SPEC.md §"New Epic card".
 */
export function NewEpicCard({
  onCreated,
  onCancel,
  draftEpic,
  onDraftSaved,
}: {
  onCreated: (id: string) => void
  onCancel: () => void
  /** A saved 'proposed' draft to reopen: every field is prefilled from it. */
  draftEpic?: PromptSession
  onDraftSaved?: (id: string) => void
}) {
  const createPromptSession = usePromptSessions((s) => s.createPromptSession)
  const approveProposed = usePromptSessions((s) => s.approveProposed)
  const updateProposedDraft = usePromptSessions((s) => s.updateProposedDraft)
  const markCompleted = usePromptSessions((s) => s.markCompleted)
  // Edit mode only for a human-saved proposed draft; fields seeded once on mount.
  const editDraft = draftEpic && isEditableDraft(draftEpic) ? draftEpic : null
  const [seed] = useState(() => (editDraft ? draftFieldsFromEpic(editDraft) : null))
  const allEpics = usePromptSessions((s) => s.sessions)
  const { projects } = useKnownProjects()
  const tabs = useSessions((s) => s.tabs)
  const activeTabCwd = useSessions((s) => s.tabs.find((t) => t.id === s.activeTabId)?.cwd ?? null)
  // Tab id = claude session id: a session already open as a tab is never offered for restore.
  const openTabIds = useMemo(() => tabs.map((t) => t.id), [tabs])

  // One entry per real working directory. Previously this deduped over
  // `enriched[...]?.cwd ?? candidatePath(row.encoded)`, so every unresolvable
  // transcript folder contributed a FABRICATED path — thousands of phantom
  // "projects" to hydrate Epics for. See lib/knownProjectAggregate.ts.
  const knownCwds = useMemo(() => projects.map((p) => p.cwd), [projects])

  const [cwd, setCwd] = useState(editDraft?.cwd ?? '')
  const [title, setTitle] = useState(seed?.title ?? '')
  const [goal, setGoal] = useState(seed?.goal ?? '')
  const [tag, setTag] = useState<EpicTag | null>(seed ? ((seed.tag as EpicTag | null) ?? null) : 'feature')
  // Reference paths already saved on the draft; removable, merged ahead of new attachments.
  const [savedRefs, setSavedRefs] = useState<string[]>(seed?.referencePaths ?? [])
  // Default is plain claude (NO_AGENT) unless the project's last-used Agent still exists;
  // sm is the operator agent, never the default.
  const [agentName, setAgentName] = useState(seed?.agentName ?? NO_AGENT)
  const [savedDefault, setSavedDefault] = useState<string | null>(null)
  const { personas: agents } = useAgentPersonasState((e) => toast.error(e.message || 'failed to load Agent Library'))
  // Tracks whether the human has clicked an Agent chip, so the async
  // default (set once listPersonas() / the project default-agent read resolves) never clobbers
  // a manual pick made before or after that resolution.
  const agentTouchedRef = useRef(Boolean(seed))
  const att = useAttachments()
  const [creating, setCreating] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [advanced, setAdvanced] = useState(false)
  // The earlier CLI session this Epic continues (advanced face's Restore panel); null = a fresh session.
  const [restoreSession, setRestoreSession] = useState<RestorableSession | null>(null)
  // A restore pick handed over by the import flow (raw store value — stable identity).
  const pendingRestorePick = usePendingRestore((s) => s.pick)
  // Per-Epic runtime overrides ('' = use the agent's own). Re-seeded to '' whenever the agent changes.
  const [modelOverride, setModelOverride] = useState(seed?.model ?? '')
  const [effortOverride, setEffortOverride] = useState(seed?.effort ?? '')
  // Only a real agent CHANGE re-seeds the overrides — the mount run must not wipe a draft's.
  const prevAgentRef = useRef(agentName)
  useEffect(() => {
    if (prevAgentRef.current === agentName) return
    prevAgentRef.current = agentName
    setModelOverride('')
    setEffortOverride('')
    setCliOverride(null)
  }, [agentName])
  const [home, setHome] = useState<string | null>(null)
  const cachedHome = useHomeDir()
  const [board, setBoard] = useState<GroundingGroup[] | null>(null)
  // "Can this project actually delegate?" (delegation-readiness-probe) —
  // re-fetched whenever effectiveCwd changes, never polled on an interval.
  // `null` covers "not fetched yet", "probe failed" (unknown), and "cwd just
  // changed, previous project's result cleared" — so a missing/erroring IPC
  // surface or a mid-flight cwd switch just renders no indicator rather than
  // a broken or wrong-project card.
  const [readiness, setReadiness] = useState<DelegationReadiness | null>(null)
  // Which guard is mid-install (null = none) — keyed so a second failing
  // guard's button doesn't read "Installing…" for work it isn't doing.
  const [fixing, setFixing] = useState<GuardFixAction | null>(null)
  // Latest resolved project, read after an install's await so a re-probe that
  // lands after the user switched tabs can't stamp the old project's checks
  // onto the new one (the useEffect probe below has the same cancel guard).
  const effectiveCwdRef = useRef<string | null>(null)
  // Autosave plumbing: Cancel/Start/Save/Discard set `handledRef` so leaving the
  // card afterwards never writes; `snapRef` is the latest render's closure so an
  // unmount cleanup reads current values, not a stale one.
  const handledRef = useRef(false)
  const lastSavedSigRef = useRef<string | null>(null)
  const savedSigSeededRef = useRef(false)
  // True once autosave has reported the current over-limit stretch.
  const goalTooLongShownRef = useRef(false)
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const snapRef = useRef<AutosaveSnap | null>(null)
  const cwdChangedFromRef = useRef<AutosaveSnap | null>(null)
  const markHandled = () => {
    handledRef.current = true
    if (debounceRef.current) { clearTimeout(debounceRef.current); debounceRef.current = null }
  }
  // Context Injections (contextInjections.ts) — Session-Manager-authored
  // text, independent of Actor/Input/Mission, each its own on/off toggle.
  // Only an explicit human toggle is stored; the displayed/used value is
  // always `defaultContextInjectionsForTag(tag)` overridden by that map, so
  // there is one source of truth per key instead of a stored value plus a
  // synchronization effect fighting over it — a tag change simply changes
  // what an UNtouched key falls back to.
  const [injectionOverrides, setInjectionOverrides] = useState<Partial<Record<ContextInjectionKey, boolean>>>(seed?.injections ?? {})
  // Context packs (packs.list, main-side catalog) — loaded once into component
  // state; null = not loaded / failed. Ticked ids default off, seeded from a draft.
  // The CLI loads packs per spawn, so they never enter the opening prompt.
  const [packCatalog, setPackCatalog] = useState<PackListRow[] | null>(null)
  const [selectedPacks, setSelectedPacks] = useState<string[]>(seed?.packs ?? [])
  // 'just Claude' = plain Claude Code: Agent None, Mission None, no develop loop. A reopened
  // draft starts ON only when it was saved in exactly that shape on Claude Code.
  const [justClaude, setJustClaude] = useState<boolean>(() => Boolean(
    editDraft && seed && seed.developLoop === false && seed.agentName === NO_AGENT && seed.tag === null
    && (!editDraft.agentCli || editDraft.agentCli === 'claude')))
  // Latest values for effects that must not re-run when they change.
  const agentsRef = useRef(agents)
  agentsRef.current = agents
  const justClaudeRef = useRef(justClaude)
  justClaudeRef.current = justClaude
  // The Agent/Mission picked just before the switch went ON, restored when it goes OFF.
  const justClaudePrevRef = useRef<{ agentName: string; tag: EpicTag | null; touched: boolean } | null>(null)
  // Which CLI runs the session (third independent selection); 'claude' = Claude Code, the default.
  // null = follow the Actor's configured CLI (AgentPersona.agentCli); set = a per-session pick in advanced.
  const [cliOverride, setCliOverride] = useState<{ cli: AgentCliChoice; model: string } | null>(() =>
    editDraft ? { cli: (editDraft.agentCli as AgentCliChoice | undefined) || 'claude', model: editDraft.agentCliModel ?? '' } : null)

  // Per-cwd cache of the last Agent used to Start a session (null = none recorded).
  const lastAgentByCwd = useRef<Map<string, string | null>>(new Map())
  // Default the Actor once the personas first resolve (never after a human pick).
  useEffect(() => {
    if (!agents) return
    if (!agentTouchedRef.current) setAgentName(pickDefaultEpicAgent(agents, lastAgentByCwd.current.get(effectiveCwdRef.current ?? '') ?? null))
  }, [agents])

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const res = await window.api.packs.list()
        if (!cancelled && res.ok) setPackCatalog(res.packs)
      } catch { /* no catalog = no pack checkboxes */ }
    })()
    return () => { cancelled = true }
  }, [])

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const h = await window.api.app.homeDir()
        if (!cancelled) setHome(h)
      } catch { /* grounding board simply stays unavailable until "advanced" needs it */ }
    })()
    return () => { cancelled = true }
  }, [])

  const agentless = agentName === NO_AGENT
  const selectedAgent = agentless ? null : agents?.find((a) => a.name === agentName) ?? null
  // The Actor's configured CLI (Home → Agents) wins unless the human overrides it in advanced;
  // a configured CLI that isn't installed falls back to Claude Code with a front-face warning.
  const personaCli: AgentCliChoice | null = selectedAgent?.agentCli ?? null
  // Top-level hook (lint:hooks). No persona CLI + advanced off = no detect call.
  const cliDetect = useAgentCliDetect(advanced || personaCli !== null)
  const personaRow = personaCli ? cliDetect.rows?.find((r) => r.id === personaCli) : undefined
  const personaCliPending = !cliOverride && personaCli !== null && cliDetect.rows === null
  const personaCliMissing = !cliOverride && personaCli !== null && cliDetect.rows !== null && !personaRow?.installed
  const personaCliInEffect = !cliOverride && personaCli !== null && Boolean(personaRow?.installed)
  const agentCli: AgentCliChoice = cliOverride ? cliOverride.cli : personaCliInEffect && personaCli ? personaCli : 'claude'
  const agentCliModel = cliOverride ? cliOverride.model : personaCliInEffect ? selectedAgent?.agentCliModel ?? '' : ''
  const nonClaudeCli = agentCli !== 'claude'
  const missionTags = missionTagsForAgent(selectedAgent)
  const missionKey = missionTags.join(',')
  // The develop loop (/develop, PRD queueing) is Claude Code only, and off under 'just Claude'.
  const developLoop = !justClaude && !nonClaudeCli
  // Packs apply to Claude Code only; ids not in the catalog are dropped. Catalog order.
  const effectivePacks = useMemo<PackListRow[]>(
    () => (nonClaudeCli || !packCatalog ? [] : packCatalog.filter((p) => selectedPacks.includes(p.id))),
    [nonClaudeCli, packCatalog, selectedPacks],
  )
  const effectivePackIds = useMemo(() => effectivePacks.map((p) => p.id), [effectivePacks])
  const packsForBoard = useMemo(() => effectivePacks.map((p) => ({ id: p.id, label: p.label })), [effectivePacks])
  const contextInjectionsOn = useMemo<Record<ContextInjectionKey, boolean>>(
    () => resolveContextInjections({ tag, agentless, developLoop, overrides: injectionOverrides }),
    [tag, agentless, developLoop, injectionOverrides],
  )

  // Missions are conditional on the Actor, so switching agent can invalidate
  // the currently-picked mission (sm's 'feature' -> builder, which
  // carries only 'build'): snap to that agent's first mission when the current
  // one isn't one of theirs.
  useEffect(() => {
    const allowed = missionKey.split(',') as EpicTag[]
    if (tag !== null && !allowed.includes(tag)) setTag(allowed[0])
  }, [missionKey])

  // Develop loop off: a mission that needs the loop cannot stay selected.
  useEffect(() => {
    if (!developLoop && tag !== null && tagLibraryEntry(tag).requiresDevelopLoop) setTag(null)
  }, [developLoop, tag])

  // Epics are always created from within a tab's project context, and that
  // context is the tab's cwd ALONE — never filtered through the
  // transcript-derived known-projects list, which a brand-new project is
  // legitimately missing from until its first session is written. See
  // lib/epicProjectScope.ts. The selector only earns its place on screen when
  // there is no active tab at all; otherwise it's a second way to change
  // something already decided by which tab is open.
  const { cwd: effectiveCwd, showSelector: showProjectSelector } = resolveEpicProject({
    picked: cwd,
    activeTabCwd,
    knownCwds,
  })
  const trimmedGoal = goal.trim()
  const fileCount = savedRefs.length + att.items.length
  const nothingToStart = !trimmedGoal && fileCount === 0
  const canCreate = Boolean(effectiveCwd) && !nothingToStart && !personaCliPending
  const startTitle = personaCliPending ? 'Checking agent CLIs…' : nothingToStart ? 'Write a goal or attach a file first' : undefined
  const canSaveDraft = Boolean(effectiveCwd) && !personaCliPending && hasDraftContent({ title, goal, referenceCount: fileCount })
  effectiveCwdRef.current = effectiveCwd

  // Default the Agent to the project's last-used one; a manual pick is never clobbered.
  useEffect(() => {
    if (!effectiveCwd) return
    let cancelled = false
    readDefaultEpicAgent(effectiveCwd).then((value) => {
      if (cancelled) return
      lastAgentByCwd.current.set(effectiveCwd, value)
      setSavedDefault(value)
      const list = agentsRef.current
      if (agentTouchedRef.current || editDraft || justClaudeRef.current || !list) return
      setAgentName(pickDefaultEpicAgent(list, value))
    })
    return () => { cancelled = true }
  }, [effectiveCwd, editDraft])

  // A pick is only good for the project it was listed in, and never once that
  // session is open as a tab (two writers on one transcript): drop it when either stops holding.
  const restoreCwdRef = useRef(effectiveCwd)
  useEffect(() => {
    const cwdMoved = restoreCwdRef.current !== effectiveCwd
    restoreCwdRef.current = effectiveCwd
    if (restoreSession && (cwdMoved || openTabIds.includes(restoreSession.sessionId))) setRestoreSession(null)
  }, [effectiveCwd, openTabIds, restoreSession])

  // A pick fills an EMPTY title with the session's own name; a typed title is never touched.
  const pickRestoreSession = (s: RestorableSession | null) => {
    setRestoreSession(s)
    if (s) setTitle((t) => (t.trim() ? t : restorableSessionLabel(s).slice(0, 80).trimEnd()))
  }

  // The import flow pre-selects a session for THIS project's card: take it once,
  // exactly as a Restore-panel pick. A pick for another cwd stays pending; a
  // reopened draft keeps its own session, so it never takes one. Declared after
  // the cwd-move clearing effect so a cwd change drops the old pick first.
  useEffect(() => {
    if (!pendingRestorePick || editDraft || !effectiveCwd) return
    const taken = usePendingRestore.getState().take(effectiveCwd)
    if (taken) pickRestoreSession(taken.session)
  }, [effectiveCwd, pendingRestorePick])

  // Read-only "what will this Agent actually run as" readout for the mono
  // line below the mission — null while loading or on IPC failure, in which
  // case the line below falls back to the pre-existing bare-alias text
  // rather than blanking or blocking this dialog from opening.
  const runtimeInfo = useEffectiveModelInfo(effectiveCwd || null, selectedAgent?.name ?? null, { model: modelOverride, effort: effortOverride })

  useEffect(() => {
    setReadiness(null)
    if (!effectiveCwd) return
    let cancelled = false
    Promise.resolve(window.api.app?.delegationReadiness?.(effectiveCwd)).then(
      (r) => { if (!cancelled && r) setReadiness(r) },
      () => { if (!cancelled) setReadiness(null) },
    )
    return () => { cancelled = true }
    // Scoped to the resolved project: re-runs whenever effectiveCwd changes,
    // and clears any prior project's result before the new probe lands so a
    // stale reading can never be shown against the wrong project.
  }, [effectiveCwd])

  // Whether a session started here will run in its own copy of the folder. Main
  // answers (a branch name is no proof of isolation); no answer = no line. The
  // cwd is stored with the answer so it can never render against another project.
  const [ownCopy, setOwnCopy] = useState<{ cwd: string; show: boolean } | null>(null)
  useEffect(() => {
    setOwnCopy(null)
    if (!effectiveCwd) return
    let cancelled = false
    Promise.resolve(window.api.promptSessions?.getWorktreeDisabled?.({ cwd: effectiveCwd })).then(
      (r) => { if (!cancelled && r) setOwnCopy({ cwd: effectiveCwd, show: !r.disabled && r.isolatable === true }) },
      () => { /* unknown: the line stays hidden */ },
    )
    return () => { cancelled = true }
  }, [effectiveCwd])
  // A restored session (picked now, or already adopted by this draft) is never isolated.
  const restoring = Boolean((restoreSession && !nonClaudeCli) || editDraft?.restoredSession)
  const showOwnCopyNote = ownCopy !== null && ownCopy.cwd === effectiveCwd && ownCopy.show && !restoring

  // One-press install for the readiness checks Session Manager can close
  // itself. The main process owns WHICH approach gets installed (reference,
  // never vendored — installPrdWriteGuard's header) so every project on the
  // machine gets the same entry instead of re-litigating it; the renderer only
  // fires it and re-probes. One installer for both guards: they differ only in
  // which api method runs and how the toast names the hook.
  async function installGuard(fixAction: GuardFixAction) {
    if (!effectiveCwd || fixing) return
    const cwd = effectiveCwd
    const { install, name, available } = GUARD_INSTALLERS[fixAction]
    setFixing(fixAction)
    console.log(GUARD_INSTALL_LOG_PREFIX, 'attempt', { fixAction, name, cwd })
    try {
      // Preload older than this bundle: the method was never exposed at all,
      // so calling it would throw a raw TypeError instead of the same
      // explicit "restart" story an old-main IPC rejection gets below.
      if (!available()) {
        console.error(GUARD_INSTALL_LOG_PREFIX, 'result', { fixAction, cwd, outcome: 'api-method-missing' })
        notifyRestartRequired()
        return
      }
      const r = await install(cwd)
      if (!r.ok) {
        console.error(GUARD_INSTALL_LOG_PREFIX, 'result', { fixAction, cwd, outcome: 'rejected', error: r.error })
        toast.error(r.error || `Could not install the ${name} hook`)
        return
      }
      console.log(GUARD_INSTALL_LOG_PREFIX, 'result', { fixAction, cwd, outcome: 'success', action: r.action })
      toast.info(r.action === 'already-installed'
        ? `${name} was already installed`
        : `${name} ${r.action} in ${r.settingsPath}`)
      const next = await window.api.app.delegationReadiness(cwd)
      if (next && effectiveCwdRef.current === cwd) setReadiness(next)
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      const isNoHandler = NO_HANDLER_RE.test(message)
      console.error(GUARD_INSTALL_LOG_PREFIX, 'result', { fixAction, cwd, outcome: isNoHandler ? 'no-handler-registered' : 'threw', error: message })
      if (isNoHandler) notifyRestartRequired()
      else toast.error(`Could not install the ${name} hook: ${message}`)
    } finally {
      setFixing(null)
    }
  }

  // Grounding board is real data (fs reads + existing store counts, never
  // fabricated) — computed lazily, only once "advanced" is opened, and
  // refreshed whenever the two things that change what it reads (project,
  // chosen agent) move underneath it.
  useEffect(() => {
    if (!advanced || !home || !effectiveCwd) return
    let cancelled = false
    computeGroundingBoard({
      home,
      cwd: effectiveCwd,
      agentPersonaPath: selectedAgent?.path ?? null,
      agentPersonaName: selectedAgent?.name ?? null,
      openTerminalTabsInProject: tabs.filter((t) => t.cwd === effectiveCwd).length,
      otherEpicsInProject: Object.values(allEpics).filter((e) => e.cwd === effectiveCwd).length,
      packs: packsForBoard,
    })
      .then((g) => { if (!cancelled) setBoard(g) })
      .catch((e) => { if (!cancelled) toast.error((e as Error).message || 'failed to read grounding sources') })
    return () => { cancelled = true }
  }, [advanced, home, effectiveCwd, selectedAgent, tabs, allEpics, packsForBoard])

  const resetForm = () => {
    setCwd('')
    setTitle('')
    setGoal('')
    setTag('feature')
    agentTouchedRef.current = false
    setAgentName(pickDefaultEpicAgent(agents, lastAgentByCwd.current.get(effectiveCwd) ?? null))
    setAdvanced(false)
    setModelOverride('')
    setEffortOverride('')
    setBoard(null)
    setInjectionOverrides({})
    setSelectedPacks([])
    setJustClaude(false)
    justClaudePrevRef.current = null
    setSavedRefs([])
    setRestoreSession(null)
    setCliOverride(null)
    att.clear()
  }

  // One click handler so React batches every setter into one render.
  const toggleJustClaude = (on: boolean) => {
    if (on) {
      justClaudePrevRef.current = { agentName, tag, touched: agentTouchedRef.current }
      // Hidden pickers: the async default must never re-pick a persona now.
      agentTouchedRef.current = true
      setAgentName(NO_AGENT)
      setTag(null)
      setCliOverride(null)
      setJustClaude(true)
      return
    }
    const prev = justClaudePrevRef.current
    justClaudePrevRef.current = null
    if (prev && prev.agentName) {
      setAgentName(prev.agentName)
      setTag(prev.tag)
      agentTouchedRef.current = prev.touched
    } else {
      setAgentName(pickDefaultEpicAgent(agents, lastAgentByCwd.current.get(effectiveCwd) ?? null))
      setTag('feature')
      agentTouchedRef.current = false
    }
    setJustClaude(false)
  }

  // A non-Claude CLI cannot continue a Claude Code session: drop any restore pick.
  const pickAgentCli = (id: AgentCliChoice) => {
    setCliOverride({ cli: id, model: id === personaCli ? selectedAgent?.agentCliModel ?? '' : '' })
    if (id !== 'claude') setRestoreSession(null)
  }
  // The Actor's CLI can take effect without a pick (detect resolving): a non-Claude CLI cannot continue a Claude Code session either.
  useEffect(() => {
    if (nonClaudeCli && restoreSession) setRestoreSession(null)
  }, [nonClaudeCli, restoreSession])
  const trimmedCliModel = agentCliModel.trim()
  const { result: localModels } = useLocalModels()
  // Installed Ollama models in each CLI's own model syntax; other CLIs get no suggestions.
  const localModelPrefix = agentCli === 'opencode' ? 'ollama/' : agentCli === 'codex' ? 'ollama:' : null
  const localModelOptions = localModelPrefix ? localModels.models.map((m) => `${localModelPrefix}${m.tag}`) : []
  const openCodeOllamaHint = agentCli === 'opencode' && trimmedCliModel.startsWith('ollama/')
  const cliLabel = agentCliLabel(agentCli)

  // The ONE intake builder shared by Start, Save draft and edit-mode Start, so
  // the three can never drift: resolve references, grounding, persona body,
  // then compose. Saved draft references come first, new attachments after.
  // `emptyGoal` replaces an empty goal box (Start only); `requireFiles` stops when a
  // new attachment was not saved (Start and Save draft; auto-save keeps the text).
  const buildIntake = async ({ emptyGoal, requireFiles = false }: { emptyGoal?: string; requireFiles?: boolean } = {}) => {
    // Pasted images have no path until saved — resolve before folding into goalText (PRD 865).
    const newPaths = await resolveAttachmentPaths(att.items, effectiveCwd)
    if (requireFiles && newPaths.length < att.items.length) {
      const err = new Error('An attached file could not be saved')
      err.name = ATTACHMENT_NOT_SAVED
      throw err
    }
    const referencePaths = [...savedRefs, ...newPaths]
    // AIM's "Input" line: reuse the cached board, else compute the same reads fresh.
    const groundingForPrompt =
      board ??
      (home
        ? await computeGroundingBoard({
            home,
            cwd: effectiveCwd,
            agentPersonaPath: selectedAgent?.path ?? null,
            agentPersonaName: selectedAgent?.name ?? null,
            openTerminalTabsInProject: tabs.filter((t) => t.cwd === effectiveCwd).length,
            otherEpicsInProject: Object.values(allEpics).filter((e) => e.cwd === effectiveCwd).length,
            packs: packsForBoard,
          }).catch(() => null)
        : null)
    // Claude Code only loads a persona's BODY for subagents, so inject it here (best-effort).
    const personaBody = selectedAgent
      ? await window.api.agents.getPersonaBody({ cwd: effectiveCwd, name: selectedAgent.name }).catch(() => null)
      : null
    const intake = composeEpicIntake({
      title,
      goal: trimmedGoal ? goal : emptyGoal ?? goal,
      referencePaths,
      tag: tag ?? undefined,
      agentName: selectedAgent?.name,
      agentDescription: selectedAgent?.description ?? undefined,
      agentBody: personaBody?.text,
      agentPath: personaBody?.path,
      inputSummary: groundingForPrompt ? summarizeGroundingBoard(groundingForPrompt, readiness) : undefined,
      contextInjections: contextInjectionsOn,
    })
    if (intake.goalText.length > GOAL_TEXT_MAX_CHARS) {
      const count = (n: number) => n.toLocaleString('en-US')
      const err = new Error(`This prompt is ${count(intake.goalText.length)} characters. A session can start with at most ${count(GOAL_TEXT_MAX_CHARS)}, so shorten it or attach the long part as a file.`)
      err.name = GOAL_TOO_LONG
      throw err
    }
    goalTooLongShownRef.current = false
    const runtime = {
      model: modelOverride || undefined,
      effort: effortOverride || undefined,
      ...(developLoop ? {} : { developLoop: false }),
      // Only a NEW Epic adopts an earlier session; a reopened draft keeps the one it was minted with.
      ...(restoreSession && !editDraft && !nonClaudeCli ? { restoreSessionId: restoreSession.sessionId } : {}),
      ...(nonClaudeCli ? { agentCli } : {}),
      ...(nonClaudeCli && trimmedCliModel ? { agentCliModel: trimmedCliModel } : {}),
      ...(effectivePackIds.length > 0 ? { packs: effectivePackIds } : {}),
    }
    return { ...intake, runtime }
  }

  const showSubmitError = (err: unknown) => {
    if (err instanceof Error && err.name === ATTACHMENT_NOT_SAVED) return
    toast.error(err instanceof Error ? err.message : String(err))
  }

  // Edit-mode write: re-save the draft in place (never mints). Null clears a key.
  const saveEditedDraft = async (draft: PromptSession, intake: Awaited<ReturnType<typeof buildIntake>>) => {
    await updateProposedDraft(draft.id, {
      goalText: intake.goalText,
      tag: tag ?? null,
      agentType: selectedAgent?.name ?? null,
      model: modelOverride || null,
      effort: effortOverride || null,
      developLoop,
      agentCli: nonClaudeCli ? agentCli : null,
      agentCliModel: nonClaudeCli && trimmedCliModel ? trimmedCliModel : null,
      packs: effectivePackIds.length > 0 ? effectivePackIds : null,
      openingPrompt: intake.openingPrompt,
      sections: intake.sections,
    }, 'NewEpicCard')
  }

  const handleSaveDraft = async () => {
    if (!canSaveDraft || creating) return
    setCreating(true)
    markHandled()
    const savedSig = sig
    try {
      const intake = await buildIntake({ requireFiles: true })
      let id: string
      if (editDraft) {
        await saveEditedDraft(editDraft, intake)
        id = editDraft.id
        // The card stays mounted in edit mode: keep every field, re-enable autosave.
        lastSavedSigRef.current = savedSig
        handledRef.current = false
        toast.success('Draft saved')
        // Typed during the await (no debounce was armed while handled): arm it now.
        if (snapRef.current && snapRef.current.sig !== savedSig) {
          if (debounceRef.current) clearTimeout(debounceRef.current)
          const t = setTimeout(() => {
            if (debounceRef.current === t) debounceRef.current = null
            if (snapRef.current) runAutosave(snapRef.current)
          }, AUTOSAVE_DEBOUNCE_MS)
          debounceRef.current = t
        }
        onDraftSaved?.(id)
        return
      } else {
        // Born 'proposed' and left there: no approveProposed, no chat send.
        const { goalText, openingPrompt, sections, runtime } = intake
        const session = selectedAgent
          ? await createPromptSession(effectiveCwd, goalText, tag ?? undefined, 'NewEpicCard save-draft', selectedAgent.name, openingPrompt, sections, runtime)
          : await createPromptSession(effectiveCwd, goalText, tag ?? undefined, 'NewEpicCard save-draft', undefined, openingPrompt, sections, runtime)
        id = session.id
      }
      toast.success('Draft saved')
      resetForm()
      onDraftSaved?.(id)
    } catch (err) {
      handledRef.current = false
      showSubmitError(err)
    } finally {
      setCreating(false)
    }
  }

  const handleDiscard = async () => {
    if (!editDraft || creating) return
    setCreating(true)
    markHandled()
    try {
      await markCompleted(editDraft.id, 'NewEpicCard discard draft')
      resetForm()
      onCancel()
    } catch (err) {
      handledRef.current = false
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setCreating(false)
    }
  }

  const handleCreate = async () => {
    if (!canCreate || creating) return
    setCreating(true)
    markHandled()
    try {
    // Every Epic is BORN 'proposed'; Start is the one 'proposed -> active'
    // transition (approveProposed). A reopened draft is already minted, so it
    // is re-saved and approved under the same id. See prompt-sessions/README.md#lifecycle.
    const intake = await buildIntake({
      emptyGoal: startFromFilesGoal([...savedRefs.map((p) => p.split(/[\\/]/).pop() || p), ...att.items.map((i) => i.name)]),
      requireFiles: true,
    })
    const { goalText, openingPrompt, sections, runtime } = intake
    let session: { id: string; claudeSessionId: string }
    if (editDraft) {
      await saveEditedDraft(editDraft, intake)
      session = editDraft
    } else {
      session = selectedAgent
        ? await createPromptSession(effectiveCwd, goalText, tag ?? undefined, 'NewEpicCard', selectedAgent.name, openingPrompt, sections, runtime)
        : await createPromptSession(effectiveCwd, goalText, tag ?? undefined, 'NewEpicCard', undefined, openingPrompt, sections, runtime)
    }
    approveProposed(session.id, 'NewEpicCard', editDraft ? { openingPrompt, sections } : undefined)
    // Chat (not PRD dispatch): the first turn is the agent's response.
    useChat.getState().send({
      tabId: session.id,
      sessionId: session.claudeSessionId,
      cwd: effectiveCwd,
      prompt: openingPrompt,
    })
    resetForm()
    onCreated(session.id)
    } catch (err) {
      handledRef.current = false
      showSubmitError(err)
    } finally {
      setCreating(false)
    }
  }

  const handleCancel = () => {
    markHandled()
    resetForm()
    onCancel()
  }

  // ---- Autosave: leaving the card never throws typed work away ----
  const sig = JSON.stringify([title, goal, tag, agentName, modelOverride, effortOverride, developLoop, savedRefs, att.items.length, injectionOverrides, restoreSession?.sessionId ?? null, agentCli, trimmedCliModel, effectivePackIds])
  // Seed once: a failed autosave resets the ref to null, and re-seeding then would
  // mark the next edit as already saved.
  if (editDraft && !savedSigSeededRef.current) {
    savedSigSeededRef.current = true
    lastSavedSigRef.current = sig
  }
  const snap: AutosaveSnap = {
    cwd: effectiveCwd,
    sig,
    title,
    hasContent: canSaveDraft,
    run: async () => {
      const intake = await buildIntake()
      if (editDraft) {
        await saveEditedDraft(editDraft, intake)
        return
      }
      const { goalText, openingPrompt, sections, runtime } = intake
      if (selectedAgent) {
        await createPromptSession(effectiveCwd, goalText, tag ?? undefined, 'NewEpicCard autosave', selectedAgent.name, openingPrompt, sections, runtime)
      } else {
        await createPromptSession(effectiveCwd, goalText, tag ?? undefined, 'NewEpicCard autosave', undefined, openingPrompt, sections, runtime)
      }
    },
  }
  if (snapRef.current && !editDraft && snapRef.current.cwd !== snap.cwd) cwdChangedFromRef.current = snapRef.current
  snapRef.current = snap

  const runAutosave = (s: AutosaveSnap) => {
    if (handledRef.current || !s.hasContent || s.sig === lastSavedSigRef.current) return
    lastSavedSigRef.current = s.sig
    void (async () => {
      try {
        await s.run()
      } catch (err) {
        if (lastSavedSigRef.current === s.sig) lastSavedSigRef.current = null
        if (err instanceof Error && err.name === GOAL_TOO_LONG) {
          if (goalTooLongShownRef.current) return
          goalTooLongShownRef.current = true
        }
        toast.error(`Could not auto-save draft "${s.title.trim() || 'Untitled session'}": ${err instanceof Error ? err.message : String(err)}`)
      }
    })()
  }

  // Project switched under a typed card: save into the cwd the typing happened in.
  useEffect(() => {
    const from = cwdChangedFromRef.current
    if (!from) return
    cwdChangedFromRef.current = null
    runAutosave(from)
  }, [effectiveCwd])

  // Edit mode: debounced re-save of the open draft while typing.
  useEffect(() => {
    if (!editDraft || handledRef.current || sig === lastSavedSigRef.current) return
    const t = setTimeout(() => {
      debounceRef.current = null
      if (snapRef.current) runAutosave(snapRef.current)
    }, AUTOSAVE_DEBOUNCE_MS)
    debounceRef.current = t
    return () => {
      clearTimeout(t)
      if (debounceRef.current === t) debounceRef.current = null
    }
  }, [sig])

  // Unmount: flush any pending edit now / mint the typed new-mode draft.
  useEffect(() => () => {
    if (debounceRef.current) { clearTimeout(debounceRef.current); debounceRef.current = null }
    // Last chance to say the edits are lost, even when typing already showed it.
    goalTooLongShownRef.current = false
    if (snapRef.current) runAutosave(snapRef.current)
  }, [])

  const selectedTagMission = tag ? agentTagDef(tag).description : NO_MISSION.description
  const sourceCount = board ? board.reduce((n, g) => n + g.items.filter((i) => i.present).length, 0) : 0
  const tokenTotal = board ? board.reduce((n, g) => n + g.items.reduce((s, i) => s + i.tokK, 0), 0) : 0

  return (
    <section className="flex-1 min-w-0 grid place-items-center overflow-y-auto bg-bg p-6" data-testid="new-epic-card">
      <div
        className="w-full transition-[max-width] duration-500"
        style={{ maxWidth: advanced ? 'min(1320px, 94vw)' : 'min(920px, 92vw)', perspective: 2400 }}
      >
        {/* Fixed-height perspective box — both faces are always position:absolute
            inset:0 inside it (never toggled with `static`), so the card never
            resizes/jumps mid-flip and the two faces can never visually overlap.
            Each face scrolls its own body independently when content is tall. */}
        <div
          className="relative w-full transition-[transform,height] duration-500"
          style={{
            height: advanced ? 'min(760px, 84vh)' : 'min(600px, 84vh)',
            transformStyle: 'preserve-3d',
            transform: advanced ? 'rotateY(180deg)' : 'none',
          }}
        >
          {/* front */}
          <div
            data-testid="new-epic-front"
            onDragOver={(e) => { e.preventDefault(); setDragOver(true) }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault()
              setDragOver(false)
              if (e.dataTransfer.files.length) att.add(e.dataTransfer.files)
            }}
            className={`absolute inset-0 flex flex-col rounded-2xl border bg-bg-hi px-[26px] pt-6 pb-[18px] ${
              dragOver ? 'border-accent' : 'border-line'
            }`}
            style={{ backfaceVisibility: 'hidden' }}
          >
            <NewEpicHeader eyebrow="New session" advanced={advanced} setAdvanced={setAdvanced} justClaude={justClaude} onJustClaude={toggleJustClaude} />
            <h2 className="m-0 font-serif text-2xl font-semibold tracking-[-0.3px] text-fg">
              What are we trying to achieve?
            </h2>
            <p className="my-2 mb-[18px] text-[13.5px] leading-[1.55] text-fg-dim">
              One goal per Epic — sent as the first message when you start.
              <Tooltip align="bottom-center" content={SUBTITLE_DETAIL}>
                <button
                  type="button"
                  data-testid="new-epic-subtitle-info"
                  title={SUBTITLE_DETAIL}
                  aria-label="About this goal"
                  className="ml-1.5 inline-grid h-[18px] w-[18px] place-items-center rounded-full border border-line align-middle font-mono text-[10.5px] text-fg-faint hover:text-fg"
                >
                  i
                </button>
              </Tooltip>
            </p>
            <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden pr-1">

            {showProjectSelector ? (
              <label className="mb-2.5 flex flex-col gap-1">
                <span className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.09em] text-fg-faint">
                  Project
                </span>
                <select
                  data-testid="new-prompt-cwd"
                  value={effectiveCwd}
                  onChange={(e) => setCwd(e.target.value)}
                  className="rounded-md border border-line bg-bg px-2 py-1.5 font-mono text-[12.5px] text-fg"
                >
                  {knownCwds.length === 0 && <option value="">No known projects</option>}
                  {knownCwds.map((c) => (
                    <option key={c} value={c}>{compactPath(c, cachedHome)}</option>
                  ))}
                </select>
              </label>
            ) : null}

            {showOwnCopyNote && (
              <p className="mb-3.5 text-[12.5px] leading-[1.5] text-fg-dim" data-testid="new-epic-own-copy-note">
                {`This session works in its own copy of ${basename(effectiveCwd)}. Your folder changes only when the session's work is merged. To work in the folder itself, turn that off in Claude config, Settings, Epic isolation.`}
              </p>
            )}

            {selectedAgent?.executorOnly && (
              <div
                data-testid="new-epic-executor-only-warning"
                className="mb-2.5 rounded-md border border-honey/30 bg-honey/15 px-2.5 py-2 text-[11.5px] leading-[1.5]"
              >
                <Badge tone="warn">Executor persona</Badge>
                <span className="ml-1.5 text-fg-dim">
                  {selectedAgent.name} executes one already-scoped PRD; for planning, pick claude; sm is for app operations.
                </span>
              </div>
            )}

            {readiness && !readiness.ok && (
              <div
                data-testid="delegation-readiness-warning"
                className="mb-2.5 rounded-md border border-honey/30 bg-honey/15 px-2.5 py-2 text-[11.5px] leading-[1.5]"
              >
                <Badge tone="warn">Delegation not ready</Badge>
                <ul className="mt-1.5 list-disc pl-4 text-fg-dim">
                  {readiness.checks.filter((c) => !c.ok).map((c) => {
                    // A fixAction this renderer doesn't know (main ahead of the
                    // bundle) gets no button, never a render-time throw.
                    const fixAction = c.fixAction && c.fixAction in GUARD_INSTALLERS ? c.fixAction : null
                    return (
                      <li key={c.id} data-testid={`delegation-readiness-check-${c.id}`}>
                        <span className="font-medium text-fg">{c.label}</span>
                        {c.fix && <span className="text-fg-faint"> — {c.fix}</span>}
                        {fixAction && (
                          <button
                            type="button"
                            data-testid={GUARD_INSTALLERS[fixAction].testId}
                            disabled={fixing !== null}
                            onClick={() => installGuard(fixAction)}
                            className="ml-1.5 rounded border border-line px-1.5 py-0.5 font-mono text-[10.5px] uppercase tracking-[0.06em] text-fg hover:bg-bg-elev disabled:opacity-50"
                          >
                            {fixing === fixAction ? 'Installing…' : 'Fix it'}
                          </button>
                        )}
                      </li>
                    )
                  })}
                </ul>
              </div>
            )}

            {justClaude ? (
              <p className="mb-3.5 text-[12.5px] leading-[1.5] text-fg-dim" data-testid="new-epic-just-claude-note">
                {JUST_CLAUDE_NOTE}
              </p>
            ) : (
              <>
              <div className="mb-3.5 grid grid-cols-[minmax(0,1fr)_auto] items-start gap-3.5">
                <div className="min-w-0">
                  <div
                    className="mb-1.5 font-mono text-[10.5px] font-semibold uppercase tracking-[0.09em] text-fg-faint"
                    title="Who runs this session — from the Agent Library (~/.claude/agents)."
                  >
                    Agent
                  </div>
                  <AgentPicker
                    agents={agents ?? []}
                    value={agentName}
                    allowNone
                    onChange={(name) => {
                      agentTouchedRef.current = true
                      setAgentName(name)
                    }}
                  />
                  {effectiveCwd && (
                    <label className="mt-1.5 flex items-center gap-1.5 text-[11.5px] text-fg-dim">
                      <input
                        type="checkbox"
                        data-testid="new-epic-agent-make-default"
                        checked={agentName !== NO_AGENT && agentName === savedDefault}
                        disabled={agentName === NO_AGENT && !savedDefault}
                        onChange={(e) => {
                          const next = e.target.checked && agentName !== NO_AGENT ? agentName : null
                          setSavedDefault(next)
                          lastAgentByCwd.current.set(effectiveCwd, next)
                          saveDefaultEpicAgent(effectiveCwd, next).catch((err) =>
                            toast.error(err instanceof Error ? err.message : String(err)))
                        }}
                      />
                      Make default for this project
                    </label>
                  )}
                </div>
                <div className="min-w-0">
                  <div
                    className="mb-1.5 font-mono text-[10.5px] font-semibold uppercase tracking-[0.09em] text-fg-faint"
                    title="The session's mission. See them all on the Agents page, under Missions. Sets how eagerly /develop fires."
                  >
                    Mission
                  </div>
                  <div className="inline-flex rounded-[10px] border border-line bg-bg p-0.5">
                    {missionTags.map((t) => {
                      const on = tag === t
                      const needsLoop = !developLoop && tagLibraryEntry(t).requiresDevelopLoop
                      return (
                        <button
                          key={t}
                          type="button"
                          data-testid={`new-epic-kind-${t}`}
                          aria-pressed={on}
                          disabled={needsLoop}
                          title={needsLoop ? 'Needs the develop loop' : undefined}
                          onClick={() => setTag(t)}
                          className={`rounded-md px-2.5 py-1 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-40 ${
                            on ? 'bg-bg-hi text-fg font-semibold shadow-sm' : 'text-fg-dim'
                          }`}
                        >
                          {tagLibraryEntry(t).label}
                        </button>
                      )
                    })}
                    <button
                      type="button"
                      data-testid="new-epic-kind-none"
                      aria-pressed={tag === null}
                      onClick={() => setTag(null)}
                      className={`rounded-md px-2.5 py-1 text-xs font-medium ${
                        tag === null ? 'bg-bg-hi text-fg font-semibold shadow-sm' : 'text-fg-dim'
                      }`}
                    >
                      {NO_MISSION.label}
                    </button>
                  </div>
                </div>
              </div>
                <p className="mb-3.5 text-[12.5px] leading-[1.5] text-fg-dim" data-testid="new-epic-mission-description">
                  {selectedTagMission}
                </p>
              </>
            )}

            {personaCliMissing && selectedAgent && personaCli && (
              <div
                data-testid="new-epic-agent-cli-missing"
                data-tone="warn"
                className="mb-3.5 rounded-md border border-honey/30 bg-honey/15 px-2.5 py-2 text-[11.5px] leading-[1.5]"
              >
                <Badge tone="warn">CLI not installed</Badge>
                <span className="ml-1.5 text-fg-dim">
                  {selectedAgent.name} is set to run on {agentCliLabel(personaCli)}, which isn't installed here — this session runs on Claude Code. Open advanced to install it or pick another CLI.
                </span>
              </div>
            )}

            {nonClaudeCli && (
              <div
                data-testid="new-epic-agent-cli-summary"
                className="mb-3.5 flex min-w-0 items-center gap-2 text-[12px] text-fg-dim"
              >
                <span className="min-w-0 truncate">
                  Runs on {cliLabel}
                  {trimmedCliModel ? ` · ${trimmedCliModel}` : ''}
                  {personaCliInEffect && selectedAgent ? ` — from ${selectedAgent.name}'s config` : ''}
                </span>
                <button
                  type="button"
                  data-testid="new-epic-agent-cli-change"
                  onClick={() => setAdvanced(true)}
                  className="shrink-0 rounded-md border border-line bg-bg px-2 py-0.5 font-mono text-[10.5px] text-fg-dim hover:bg-bg-elev"
                >
                  Change
                </button>
              </div>
            )}

            {!developLoop && selectedAgent && (selectedAgent.tags ?? []).some((t) => t === 'feature' || t === 'bug') && (
              <div
                data-testid="new-epic-develop-loop-warning"
                className="mb-2.5 rounded-md border border-honey/30 bg-honey/15 px-2.5 py-2 text-[11.5px] leading-[1.5]"
              >
                <Badge tone="warn">Develop loop off</Badge>
                <span className="ml-1.5 text-fg-dim">
                  {selectedAgent.name} plans through /develop; with the develop loop off it cannot queue PRDs.
                </span>
              </div>
            )}
            <div className="mb-2.5" />

            {restoreSession && !nonClaudeCli && (
              <div
                data-testid="new-epic-restore-chip"
                className="mb-2 flex items-center gap-2 rounded-[10px] border border-accent-muted bg-bg px-[13px] py-2"
              >
                <span className="shrink-0 font-mono text-[10.5px] font-semibold uppercase tracking-[0.09em] text-accent">
                  Restoring
                </span>
                <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-fg" title={restoreSession.sessionId}>
                  {restorableSessionLabel(restoreSession)}
                </span>
                <span className="shrink-0 font-mono text-[10.5px] text-fg-faint">
                  {restorableSessionMeta(restoreSession, Date.now())}
                </span>
                <button
                  type="button"
                  data-testid="new-epic-restore-clear"
                  aria-label="Start a fresh session instead"
                  title="Start a fresh session instead"
                  onClick={() => setRestoreSession(null)}
                  className="shrink-0 text-fg-faint hover:text-fg"
                >
                  ×
                </button>
              </div>
            )}

            <input
              data-testid="new-epic-title"
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              onPaste={(e) => attachPastedFiles(e, att)}
              placeholder="Session title"
              className="mb-2 w-full appearance-none rounded-[10px] border border-line bg-bg px-[13px] py-[11px] text-sm font-semibold text-fg outline-none"
            />
            <textarea
              data-testid="new-epic-goal"
              rows={3}
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
              onPaste={(e) => attachPastedFiles(e, att) || attachLongPastedText(e, att)}
              placeholder={restoreSession ? RESTORE_GOAL_PLACEHOLDER : GOAL_PLACEHOLDER}
              className="mb-3 w-full resize-y appearance-none rounded-[10px] border border-line bg-bg px-[13px] py-[11px] text-[13px] leading-[1.55] text-fg outline-none"
            />

            {/* References — one compact line, not the old full-width dashed
                drop zone. ⌘V is handled by the title/objective inputs and drop
                by this card's own container, so the only control that needs a
                place on screen is the small attach button. */}
            <div className="flex items-center gap-2">
              <AttachButton
                att={att}
                testId="new-epic-attach"
                size={14}
                className="grid h-[26px] w-[26px] shrink-0 place-items-center rounded-md border border-line bg-bg text-fg-dim hover:bg-bg-elev hover:text-fg"
              />
              <span className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.09em] text-fg-faint">
                references{att.items.length ? ` · ${att.items.length}` : ''}
              </span>
            </div>
            {savedRefs.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5" data-testid="new-epic-saved-refs">
                {savedRefs.map((p) => (
                  <span
                    key={p}
                    data-testid="new-epic-saved-ref"
                    className="inline-flex items-center gap-1.5 rounded-md border border-line bg-bg px-2 py-1 font-mono text-[11px] text-fg-dim"
                  >
                    {p}
                    <button
                      type="button"
                      data-testid="new-epic-saved-ref-remove"
                      aria-label={`Remove reference ${p}`}
                      onClick={() => setSavedRefs((prev) => prev.filter((x) => x !== p))}
                      className="text-fg-faint hover:text-fg"
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            )}
            <AttachTray att={att} testId="new-epic-attach-tray" />
            </div>

            <div className="mt-3 flex flex-shrink-0 items-center gap-2.5 border-t border-rule pt-3">
              <button
                type="button"
                data-testid="new-epic-flip-to-grounding"
                onClick={() => setAdvanced(true)}
                title="See what this session will actually load"
                className="rounded-md border border-accent-muted bg-bg px-2.5 py-1.5 text-xs font-semibold text-accent hover:bg-bg-elev"
              >
                ⤺ Grounding{board ? ` · ${sourceCount} sources` : ''}
              </button>
              <span className="ml-auto flex gap-1.5">
                {editDraft && (
                  <button
                    type="button"
                    data-testid="new-epic-discard-draft"
                    onClick={() => void handleDiscard()}
                    disabled={creating}
                    className="rounded-md border border-line bg-bg px-3.5 py-2 text-[12.5px] font-semibold text-fg-dim hover:bg-bg-elev disabled:opacity-40"
                  >
                    Discard draft
                  </button>
                )}
                <button
                  type="button"
                  data-testid="new-epic-cancel"
                  onClick={handleCancel}
                  className="rounded-md border border-line bg-bg px-3.5 py-2 text-[12.5px] font-semibold text-fg-dim hover:bg-bg-elev"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  data-testid="new-epic-save-draft"
                  onClick={() => void handleSaveDraft()}
                  disabled={!canSaveDraft || creating}
                  title={personaCliPending ? 'Checking agent CLIs…' : undefined}
                  className="rounded-md border border-accent-muted bg-bg px-3.5 py-2 text-[12.5px] font-semibold text-accent hover:bg-bg-elev disabled:cursor-not-allowed disabled:opacity-40"
                >
                  Save draft
                </button>
                <button
                  type="button"
                  data-testid="new-epic-create"
                  onClick={() => void handleCreate()}
                  disabled={!canCreate || creating}
                  title={startTitle}
                  className="rounded-md bg-accent px-4 py-2 text-[12.5px] font-semibold text-bg-hi disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {creating ? 'Starting…' : 'Start Session'}
                </button>
              </span>
            </div>
          </div>

          {/* back */}
          <div
            className="absolute inset-0 flex flex-col rounded-2xl border border-line bg-bg-hi px-[26px] pt-6 pb-[18px]"
            style={{ backfaceVisibility: 'hidden', transform: 'rotateY(180deg)' }}
          >
            <NewEpicHeader eyebrow="New session · grounding" advanced={advanced} setAdvanced={setAdvanced} justClaude={justClaude} onJustClaude={toggleJustClaude} />
            <h2 className="m-0 font-serif text-2xl font-semibold tracking-[-0.3px] text-fg">
              What this session will know
            </h2>
            <p className="my-2 mb-[18px] text-[13.5px] leading-[1.55] text-fg-dim">
              Every layer of context this Epic's session actually loads before your goal is sent —
              real files this app can read, never a guess. Read-only: session-manager has no way to
              tell the claude CLI to skip one of these once it's on disk.
            </p>
            <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden pr-1">

            <div className="mb-3 rounded-[10px] border border-line bg-bg px-3 py-2.5">
              {!showProjectSelector && (
                <div
                  data-testid="new-prompt-cwd-static"
                  className="mb-2.5 flex items-center gap-1.5 font-mono text-[11px] text-fg-faint"
                >
                  <span className="uppercase tracking-[0.09em]">Project</span>
                  <span className="text-fg-dim">{compactPath(effectiveCwd, cachedHome)}</span>
                </div>
              )}
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="inline-flex items-center gap-1.5 font-mono text-xs font-semibold text-fg">
                  <span className="h-1.5 w-1.5 rotate-45 rounded-sm" style={{ background: selectedAgent ? agentDot(selectedAgent.name) : '#8a7a60' }} />
                  {selectedAgent?.name ?? 'default'}
                </span>
                <span className="text-fg-faint">·</span>
                <span className="rounded-full bg-fg-faint px-2 py-0.5 font-mono text-[11px] font-semibold text-bg-hi">#{tag ?? 'none'}</span>
                <span className="ml-auto font-mono text-[11px] text-fg-faint">{tokenTotal.toFixed(1)}k of 200k window (estimate)</span>
              </div>
              <div className="mt-1 text-sm font-semibold text-fg">{title || 'Untitled session'}</div>
              <div className="mt-0.5 text-[12.5px] leading-[1.5] text-fg-dim">{goal || selectedTagMission}</div>
              {/* Agent has no effect on /develop today — only the Mission tag does
                  (tagLibrary.ts's developEagerness/developsVia). Stated here,
                  explicitly, so it's obvious at Epic-creation time rather than only
                  discoverable on the Agents page, under Missions. */}
              <div className="mt-1.5 border-t border-rule pt-1.5 font-mono text-[11px] text-fg-faint">
                /develop:{' '}
                {!developLoop ? (
                  <span className="text-fg-dim">off — started without the develop loop</span>
                ) : tag === null ? (
                  <span className="text-fg-dim">none (no mission)</span>
                ) : (
                  <>
                    <span className="text-fg-dim">{tagLibraryEntry(tag).developsVia}</span>
                    {' · '}
                    {tagLibraryEntry(tag).developEagerness}
                  </>
                )}
              </div>
            </div>

            <div className="mb-3 rounded-[10px] border border-line bg-bg px-3 py-2.5" data-testid="new-epic-runtime-panel">
              <div className="mb-1.5 text-[12.5px] font-semibold text-fg">Runtime</div>
              <div className="mb-3 min-w-0" data-testid="new-epic-cli-section">
                <div
                  className="mb-1.5 font-mono text-[10.5px] font-semibold uppercase tracking-[0.09em] text-fg-faint"
                  title="Which coding-agent CLI runs this session. Claude Code is the default."
                >
                  CLI
                </div>
                {/* Mounted only while this face is open, like RestoreSessionPanel —
                    so detect never runs for users who never open advanced. */}
                {advanced && !justClaude && (
                  <div className="mb-1.5 flex min-w-0 items-center gap-2 text-[11.5px] text-fg-dim">
                    <span data-testid="new-epic-agent-cli-source" className="min-w-0 truncate">
                      {cliOverride
                        ? 'Set for this session'
                        : personaCliInEffect && selectedAgent
                          ? `From ${selectedAgent.name}'s config (Home → Agents)`
                          : 'Claude Code (default)'}
                    </span>
                    {cliOverride && (
                      <button
                        type="button"
                        data-testid="new-epic-agent-cli-use-default"
                        onClick={() => setCliOverride(null)}
                        className="shrink-0 rounded-md border border-line bg-bg px-2 py-0.5 font-mono text-[10.5px] text-fg-dim hover:bg-bg-elev"
                      >
                        Use default
                      </button>
                    )}
                  </div>
                )}
                {advanced && !justClaude && <AgentCliPicker value={agentCli} onChange={pickAgentCli} />}
                {advanced && justClaude && (
                  <div data-testid="new-epic-agent-cli-just-claude" className="mb-1.5 text-[11.5px] text-fg-dim">
                    Claude Code — just Claude is on
                  </div>
                )}
                {nonClaudeCli && (
                  <label className="mt-2 flex flex-col gap-1">
                    <span className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.09em] text-fg-faint">
                      Model (optional)
                    </span>
                    <input
                      data-testid="new-epic-agent-cli-model"
                      type="text"
                      maxLength={128}
                      value={agentCliModel}
                      onChange={(e) => setCliOverride({ cli: agentCli, model: e.target.value })}
                      placeholder="Blank = the CLI's own default"
                      list={localModelOptions.length > 0 ? 'new-epic-agent-cli-local-models' : undefined}
                      className="w-full appearance-none rounded-[10px] border border-line bg-bg px-[13px] py-2 font-mono text-[12.5px] text-fg outline-none"
                    />
                    {localModelOptions.length > 0 && (
                      <datalist id="new-epic-agent-cli-local-models" data-testid="new-epic-agent-cli-local-models">
                        {localModelOptions.map((v) => <option key={v} value={v} />)}
                      </datalist>
                    )}
                    {openCodeOllamaHint && (
                      <span data-testid="new-epic-agent-cli-ollama-hint" className="text-[11.5px] text-fg-dim">
                        OpenCode needs an Ollama provider in ~/.config/opencode/opencode.json{' '}
                        <button
                          type="button"
                          data-testid="new-epic-agent-cli-ollama-docs"
                          className="underline hover:text-fg"
                          onClick={() => {
                            const url = 'https://opencode.ai/docs/providers/'
                            window.api.shell.open({ as: 'external', url }).catch(() => {
                              toast.error(`Couldn't open URL: ${url}`)
                            })
                          }}
                        >
                          Provider docs
                        </button>
                      </span>
                    )}
                  </label>
                )}
              </div>
              {nonClaudeCli ? (
                <div className="font-mono text-[11px] text-fg-faint" data-testid="new-epic-runtime-cli-line">
                  {cliLabel} · {trimmedCliModel || 'CLI default model'}
                </div>
              ) : (
              <div className="font-mono text-[11px] text-fg-faint">
                {runtimeInfo ? (
                  <EffectiveRuntimeLine info={runtimeInfo} />
                ) : selectedAgent?.model && selectedAgent.model !== 'inherit' ? (
                  selectedAgent.model
                ) : (
                  'sonnet'
                )}
                {selectedAgent ? ` · ${selectedAgent.tools.join(' ') || 'no tool restriction'}` : ''}
              </div>
              )}
              {!nonClaudeCli && (
                <EpicRuntimeOverride
                  cwd={effectiveCwd || null}
                  personaModel={selectedAgent?.model ?? null}
                  personaEffort={selectedAgent?.effort ?? null}
                  model={modelOverride}
                  effort={effortOverride}
                  onModel={setModelOverride}
                  onEffort={setEffortOverride}
                />
              )}
            </div>

            {/* Restore a session — mounted (and so listed) only while this face
                is open. An edited draft keeps the session it was minted with,
                so there it only says which one that is. */}
            {advanced && effectiveCwd && !nonClaudeCli ? (
              <RestoreSessionPanel
                cwd={effectiveCwd}
                excludeIds={openTabIds}
                selectedId={editDraft ? (editDraft.restoredSession ? editDraft.claudeSessionId : null) : restoreSession?.sessionId ?? null}
                onSelect={pickRestoreSession}
                readOnly={Boolean(editDraft)}
                readOnlyNote={editDraft && !editDraft.restoredSession ? FRESH_DRAFT_RESTORE_NOTE : undefined}
              />
            ) : null}

            {/* Context Injections — Session-Manager-authored text, independent
                of Actor/Input/Mission and independently toggleable (unlike the
                real-file inventory below, which is read-only by design). */}
            <div className="mb-3 rounded-[10px] border border-line bg-bg px-3 py-2.5">
              <div className="mb-1.5 text-[12.5px] font-semibold text-fg">Context injections</div>
              {CONTEXT_INJECTION_ORDER.map((key) => {
                const def = CONTEXT_INJECTIONS[key]
                const on = contextInjectionsOn[key]
                return (
                  <label key={key} className="flex cursor-pointer items-start gap-2 py-1">
                    <input
                      type="checkbox"
                      checked={on}
                      disabled={key === 'delegate-implementation' && !developLoop}
                      onChange={(e) => setInjectionOverrides((prev) => ({ ...prev, [key]: e.target.checked }))}
                      data-testid={`context-injection-toggle-${key}`}
                      className="mt-0.5"
                    />
                    <span>
                      <span className="text-[12.5px] font-medium text-fg">{def.label}</span>
                      <span className="block text-[11.5px] leading-[1.4] text-fg-faint">{def.description}</span>
                    </span>
                  </label>
                )
              })}
              {!nonClaudeCli && packCatalog && packCatalog.length > 0 ? (
                <div data-testid="new-epic-packs" className="mt-1.5 border-t border-rule pt-1.5">
                  <div className="mb-0.5 text-[11.5px] font-semibold text-fg-faint">Context packs</div>
                  {packCatalog.map((p) => (
                    <label key={p.id} className="flex cursor-pointer items-start gap-2 py-1">
                      <input
                        type="checkbox"
                        checked={selectedPacks.includes(p.id)}
                        onChange={(e) => {
                          const on = e.target.checked
                          setSelectedPacks((prev) => (on ? (prev.includes(p.id) ? prev : [...prev, p.id]) : prev.filter((id) => id !== p.id)))
                        }}
                        data-testid={`new-epic-pack-${p.id}`}
                        className="mt-0.5"
                      />
                      <span>
                        <span className="text-[12.5px] font-medium text-fg">{p.label}</span>
                        <span className="block text-[11.5px] leading-[1.4] text-fg-faint">{p.description}</span>
                      </span>
                    </label>
                  ))}
                </div>
              ) : null}
            </div>

            {board ? (
              <div className="grid grid-cols-3 gap-2.5">
                {board.map((g) => (
                  <div key={g.key} data-testid={`grounding-group-${g.key}`} className="overflow-hidden rounded-[10px] border border-line bg-bg">
                    <div className="border-b border-rule bg-bg-hi px-2.5 py-2">
                      <div className="flex items-baseline gap-1.5">
                        <span className="text-[12.5px] font-semibold text-fg">{g.label}</span>
                        <span className="ml-auto font-mono text-[10.5px] text-fg-faint">
                          {g.items.filter((i) => i.present).length}/{g.items.length}
                        </span>
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[10.5px] text-fg-faint">{g.path}</div>
                    </div>
                    <div>
                      {g.items.map((it, i) => (
                        <div
                          key={it.name}
                          className={`px-2.5 py-1.5 ${i ? 'border-t border-rule' : ''} ${it.present ? '' : 'opacity-60'}`}
                        >
                          <div className="flex items-center gap-1.5">
                            <span
                              className={`grid h-3 w-3 flex-shrink-0 place-items-center rounded ${it.present ? 'bg-accent text-bg-hi' : 'ring-1 ring-inset ring-line'}`}
                            >
                              {it.present ? '✓' : ''}
                            </span>
                            <span className="truncate font-mono text-[11px] text-fg">{it.name}</span>
                            {it.tokK > 0 && (
                              <span className="ml-auto flex-shrink-0 font-mono text-[10.5px] text-fg-faint">{it.tokK.toFixed(1)}k</span>
                            )}
                          </div>
                          <div className="pl-[18px] text-[11px] leading-[1.4] text-fg-faint">
                            {it.detail}{it.locked ? '' : ''}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="rounded-[10px] border border-dashed border-rule px-4 py-6 text-center text-[12.5px] text-fg-faint">
                Reading grounding sources…
              </div>
            )}
            </div>

            <div className="mt-3 flex flex-shrink-0 items-center gap-2.5 border-t border-rule pt-3">
              <button
                type="button"
                data-testid="new-epic-flip-to-goal"
                onClick={() => setAdvanced(false)}
                className="rounded-md border border-accent-muted bg-bg px-2.5 py-1.5 text-xs font-semibold text-accent hover:bg-bg-elev"
              >
                ⤺ Back to the goal
              </button>
              <span className="ml-auto flex items-center gap-2.5">
                <span className="font-mono text-[11px] text-fg-faint">{sourceCount} sources · {tokenTotal.toFixed(1)}k</span>
                {editDraft && (
                  <button
                    type="button"
                    onClick={() => void handleDiscard()}
                    disabled={creating}
                    className="rounded-md border border-line bg-bg px-3.5 py-2 text-[12.5px] font-semibold text-fg-dim hover:bg-bg-elev disabled:opacity-40"
                  >
                    Discard draft
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleCancel}
                  className="rounded-md border border-line bg-bg px-3.5 py-2 text-[12.5px] font-semibold text-fg-dim hover:bg-bg-elev"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => void handleSaveDraft()}
                  disabled={!canSaveDraft || creating}
                  title={personaCliPending ? 'Checking agent CLIs…' : undefined}
                  className="rounded-md border border-accent-muted bg-bg px-3.5 py-2 text-[12.5px] font-semibold text-accent hover:bg-bg-elev disabled:cursor-not-allowed disabled:opacity-40"
                >
                  Save draft
                </button>
                <button
                  type="button"
                  onClick={() => void handleCreate()}
                  disabled={!canCreate || creating}
                  title={startTitle}
                  className="rounded-md bg-accent px-4 py-2 text-[12.5px] font-semibold text-bg-hi disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {creating ? 'Starting…' : 'Start Session'}
                </button>
              </span>
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}

function HeaderSwitch({ label, on, onChange, testId, title, labelClassName = '' }: {
  label: string
  labelClassName?: string
  on: boolean
  onChange: (v: boolean) => void
  testId: string
  title?: string
}) {
  return (
    <>
      <span className={`font-mono text-[11px] text-fg-faint ${labelClassName}`} title={title}>{label}</span>
      <button
        type="button"
        role="switch"
        aria-checked={on}
        data-testid={testId}
        title={title}
        onClick={() => onChange(!on)}
        className={`flex h-[19px] w-[34px] items-center rounded-full p-0.5 ${on ? 'justify-end bg-accent' : 'justify-start bg-rule'}`}
      >
        <span className="h-[15px] w-[15px] rounded-full bg-bg-hi shadow" />
      </button>
    </>
  )
}

function NewEpicHeader({
  eyebrow,
  advanced,
  setAdvanced,
  justClaude,
  onJustClaude,
}: {
  eyebrow: string
  advanced: boolean
  setAdvanced: (v: boolean) => void
  justClaude: boolean
  onJustClaude: (v: boolean) => void
}) {
  return (
    <div className="mb-1.5 flex items-center gap-2.5">
      <span className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.11em] text-accent">
        {eyebrow}
      </span>
      <span className="ml-auto flex items-center gap-1.5">
        <HeaderSwitch
          label="just Claude"
          on={justClaude}
          onChange={onJustClaude}
          testId="new-epic-just-claude"
          title="Plain Claude Code — no agent, no mission, no /develop skill, no PRD queueing, no delegation guard."
        />
        <HeaderSwitch label="advanced" labelClassName="ml-1.5" on={advanced} onChange={setAdvanced} testId="new-epic-advanced-toggle" />
      </span>
    </div>
  )
}
