/**
 * Project Home ▸ Videos ▸ Studio: the full-page, stage-by-stage replacement for the one-modal Generate
 * video composer (design brief `video-studio-design-brief.md`). Every video runs in two passes —
 * draft script → human approves → build — so the studio's stages follow the builder's pipeline:
 *
 *   1 Brief  → Draft script (a review-stage press of builtin-demo-video, asking for `video-script/v1`)
 *   2 Script → edit lines, hear them, Ask for a redraft or Approve script (the one human gate)
 *   3 Look   → style gallery from real thumbnails          } build-pass inputs only; set before
 *   4 Voice  → voice library + hear a line                  } or after the script
 *   5 Build  → storyboard + build progress (shown, not a gate)
 *   Library  → back to the list (VideosPane)
 *
 * Script and Build can open the script in the full-screen ScriptReview (read-only once approved).
 *
 * Cancel draft (Script stage, full screen included) drops a waiting draft and closes the studio. A
 * review already cancelled counts as no draft here, though the list still holds it for a saved video.
 *
 * Stages are a stepper you can move back through; changing the Brief after a draft marks the script
 * stale (redraft or keep). One video in progress per studio view; other videos may be queued or
 * building meanwhile (the scheduler orders them), so the studio reads only its own video's review
 * record and that record's job, never the macro-wide job status.
 *
 * Data: the review records (`projectPages.reviewList`, reloaded on `reloadKey` and after each
 * decision) are the source of the draft, its status and the approval; decisions go through the human
 * IPC `projectPages.reviewDecide` (an edited script travels as `script`, built verbatim). The press
 * itself goes back to VideosPane (`onDraft`) so the launch stays one session mint through
 * useMacroLaunch; the studio then follows the record that press created (`studioReview`). A press that
 * started nothing (a declined cost prompt, a failed launch) puts the studio back as it was before it.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { smfileUrl } from '../../../../../state/editor'
import { useToast } from '../../../../../state/toast'
import {
  canGenerate,
  videoPromptLines,
  type VideoCfg,
  type VideoKind,
  videoDefaults,
} from '../composerTemplates'
import type { ProjectVideoEntry } from '../../../../../lib/projectPages/useProjectPagesOutput'
import type { Macro, MacroJobStatus, VideoReview, VoiceLibraryEntry } from '../../../../../../preload/api'
import { AUTO_APPROVES_TEXT, CancelDraftButton } from '../VideoReviewPanel'
import { StudioShell, STUDIO_PRIMARY, STUDIO_SECONDARY, STUDIO_LABEL, type StageMark, type StudioStage } from './StudioShell'
import { BriefStage, lengthLabel } from './BriefStage'
import { ScriptStage } from './ScriptStage'
import { ScriptReview } from './ScriptReview'
import { LookStage, type SavedStyle } from './LookStage'
import { VoiceStage } from './VoiceStage'
import { BuildStage } from './BuildStage'
import { briefKey, buildPhase, kindCard, scriptApproval, scriptState, studioReview, type DraftPress, type StudioStageId } from './studioModel'
import {
  SCRIPT_STATE_LABEL,
  VIDEO_SCRIPT_CONTRACT,
  budgetReading,
  coerceScript,
  flaggedLineCount,
  kindHasCaption,
  parseMaterialScript,
  sameScript,
  serializeScript,
  type VideoScript,
} from './videoScript'

/** The prompt line that asks the builder's review stage for a structured script. */
export const SCRIPT_CONTRACT_LINE = `Script format: ${VIDEO_SCRIPT_CONTRACT}`

export interface StudioOpen {
  stage: StudioStageId
  /** Pre-fill (Regenerate / Edit script & rebuild); absent = the Project demo defaults. */
  cfg?: VideoCfg
  /** The entry being rebuilt, or whose script is being edited. */
  entryId?: string
  title?: string
  /** Edit script & rebuild: the entry's saved script. Approve rebuilds `entryId` in place via rebuildWithScript. */
  script?: VideoScript
}

export interface VideoStudioProps {
  cwd?: string | null
  open: StudioOpen
  entries: ProjectVideoEntry[]
  macro: Macro | undefined
  launching: string | null
  /** The macro-wide Demo Video job. Not read: it may belong to another video. */
  jobStatus?: MacroJobStatus
  personaName?: string
  /** Changes whenever the Demo Video job changes; reloads the review records. */
  reloadKey?: string
  savedStyles?: readonly SavedStyle[]
  /**
   * Draft script: VideosPane launches builtin-demo-video with `reviewStage` and these lines; `epicId` is
   * the replaced entry's session. May resolve to whether the launch started; false undoes the press here.
   */
  onDraft: (lines: string[], replaceEntryId?: string, epicId?: string) => void | Promise<boolean>
  /** Delete a saved style (VideosPane calls stylesDelete, toasts and reloads); resolves true when deleted. */
  onDeleteStyle?: (id: string) => Promise<boolean>
  onClose: () => void
  onOpenEntry?: (entryId: string) => void
  onOpenSession?: (epicId: string) => void
}

const NO_STYLES: readonly SavedStyle[] = []

/** A `saved:<id>` pick sends its base as `style` plus `savedStyle: <id>`; a built-in style sends only `style`. */
export function lookPayload(style: string, saved: readonly SavedStyle[]): { style: string; savedStyle?: string } {
  if (!style.startsWith('saved:')) return { style }
  const id = style.slice('saved:'.length)
  const s = saved.find((x) => x.id === id)
  return s ? { style: s.base, savedStyle: s.id } : { style }
}

/** The saved:<id> pick whose id is not in `saved`, else null (a built-in or a known saved style). */
export function missingSavedStyle(style: string, saved: readonly SavedStyle[]): string | null {
  if (!style.startsWith('saved:')) return null
  const id = style.slice('saved:'.length)
  return saved.some((x) => x.id === id) ? null : id
}

/** The Draft script press lines: a saved:<id> pick drafts with its base — the saved look reaches only the build. */
export function draftLines(cfg: VideoCfg, saved: readonly SavedStyle[]): string[] {
  const lines = videoPromptLines({ ...cfg, style: lookPayload(cfg.style, saved).style })
  // The contract line goes before `Character:` — VideosPane reads whatever follows that line as Focus.
  const at = lines.findIndex((l) => l.startsWith('Character: '))
  lines.splice(at < 0 ? lines.length : at, 0, SCRIPT_CONTRACT_LINE)
  return lines
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** The project's review records, loaded on mount / `reloadKey` / `reload()`. */
function useReviews(cwd: string | null | undefined, reloadKey: string | undefined) {
  const showToast = useToast((s) => s.show)
  const [reviews, setReviews] = useState<VideoReview[]>([])
  const seq = useRef(0)
  /** Resolves with the loaded list, or null when it could not be read. */
  const reload = useCallback(async (): Promise<VideoReview[] | null> => {
    const mine = ++seq.current
    const list = window.api?.projectPages?.reviewList
    if (!cwd || typeof list !== 'function') return null
    try {
      const res = await list({ cwd })
      const loaded = Array.isArray(res) ? res : []
      if (mine === seq.current) setReviews(loaded)
      return loaded
    } catch (err) {
      if (mine === seq.current) showToast('error', `Could not load video scripts: ${errorText(err)}`)
      return null
    }
  }, [cwd, showToast])
  useEffect(() => {
    void reload()
  }, [reload, reloadKey])
  return { reviews, reload }
}

/** The full voice library (null while loading). */
function useVoiceLibrary(cwd: string | null | undefined): VoiceLibraryEntry[] | null {
  const [state, setState] = useState<{ cwd: string; voices: VoiceLibraryEntry[] } | null>(null)
  useEffect(() => {
    const list = window.api?.voices?.list
    if (!cwd || typeof list !== 'function') return
    let live = true
    list({ cwd }).then(
      (res) => live && setState({ cwd, voices: res?.voices ?? [] }),
      () => live && setState({ cwd, voices: [] }),
    )
    return () => {
      live = false
    }
  }, [cwd])
  if (!cwd || typeof window.api?.voices?.list !== 'function') return []
  return state && state.cwd === cwd ? state.voices : null
}

type LocalEdit = { entryId: string; savedAt: string; script: VideoScript }

/** A Draft script press with what to go back to when nothing starts. */
type StudioPress = DraftPress & {
  before: { entryId: string | null; draftBrief: string | null; edit: LocalEdit | null; redraftOpen: boolean; full: boolean; stage: StudioStageId }
}

export function VideoStudio({
  cwd,
  open,
  entries,
  macro,
  launching,
  personaName,
  reloadKey,
  savedStyles = NO_STYLES,
  onDeleteStyle,
  onDraft,
  onClose,
  onOpenEntry,
  onOpenSession,
}: VideoStudioProps) {
  const showToast = useToast((s) => s.show)
  const hasPersona = (personaName?.trim() ?? '') !== ''
  const [stage, setStage] = useState<StudioStageId>(open.stage)
  const [cfg, setCfg] = useState<VideoCfg>(() => open.cfg ?? videoDefaults('demo', { hasPersona }))
  const [entryId, setEntryId] = useState<string | null>(open.entryId ?? null)
  // This view's last Draft script press.
  const [press, setPress] = useState<StudioPress | null>(null)
  // The same press for async answers: one for an older press, or after unmount, finds another value here.
  const livePress = useRef<StudioPress | null>(null)
  useEffect(
    () => () => {
      livePress.current = null
    },
    [],
  )
  const [draftBrief, setDraftBrief] = useState<string | null>(open.entryId ? briefKey(open.cfg ?? cfg) : null)
  const [edit, setEdit] = useState<LocalEdit | null>(null)
  const [redraftOpen, setRedraftOpen] = useState(false)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [full, setFull] = useState(false)
  // Edit script & rebuild mode: the editable saved script until Approve hands it to rebuildWithScript.
  const [rebuild, setRebuild] = useState<VideoScript | null>(open.script ?? null)
  const [hearingId, setHearingId] = useState<string | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)

  const { reviews, reload } = useReviews(cwd, reloadKey)
  const voices = useVoiceLibrary(cwd)
  const found = studioReview(reviews, entryId, press)
  const cancelled = found?.status === 'cancelled'
  const review = cancelled ? null : found
  // Once the press's record appears, the studio follows that entry by id.
  useEffect(() => {
    if (review && entryId === null) setEntryId(review.entryId)
  }, [review, entryId])
  /** Undo a press that started nothing; a press answered `false` also gets its script edits and stage back. */
  const restore = useCallback((of: StudioPress, answeredFalse: boolean) => {
    if (livePress.current !== of) return
    const { before } = of
    setPress(null)
    setEntryId(before.entryId)
    setDraftBrief(before.draftBrief)
    if (!answeredFalse) return
    livePress.current = null
    setEdit(before.edit)
    setRedraftOpen(before.redraftOpen)
    setFull(before.full)
    // Leave the user on a stage they moved to since the press.
    setStage((s) => (s === 'script' ? before.stage : s))
  }, [])
  // The press's record is written before its launch ends: load it then (another video's job may leave
  // `reloadKey` unchanged). No record = the launch failed, so go back to what was here before.
  const wasLaunching = useRef(launching)
  useEffect(() => {
    const ended = wasLaunching.current !== null && launching === null
    wasLaunching.current = launching
    if (!ended || !press) return
    void reload().then((list) => {
      if (!list || studioReview(list, null, press)) return
      restore(press, false)
    })
  }, [launching, press, reload, restore])

  const parsed = useMemo(() => parseMaterialScript(review?.material?.text), [review?.material?.text])
  const savedAt = review?.material?.savedAt ?? ''
  // Local edits belong to one draft: a newer draft (or another entry) drops them.
  const localScript = edit && review && edit.entryId === review.entryId && edit.savedAt === savedAt ? edit.script : null
  const edited = rebuild ? !sameScript(rebuild, open.script ?? null) : localScript !== null && !sameScript(localScript, parsed?.script ?? null)
  const stale = draftBrief !== null && review?.status === 'waiting' && draftBrief !== briefKey(cfg)
  const ownState = scriptState({ review, pending: press !== null && !cancelled, edited, stale })
  const sState = rebuild ? (edited ? 'edited' : 'ready') : ownState
  // An approved script reads as the approved text, unless a later draft replaced it.
  const savedScript = useMemo(() => {
    const saved = review?.script
    if (!saved) return null
    const current = !review.material || Date.parse(saved.savedAt ?? '') >= Date.parse(review.material.savedAt)
    return current ? coerceScript(saved) : null
  }, [review])
  const script = rebuild ?? (sState === 'approved' ? savedScript : null) ?? localScript ?? parsed?.script ?? null
  const hasScript = script !== null
  // A script that goes away closes full screen for good: a later draft must not reopen it.
  useEffect(() => {
    if (!hasScript) setFull(false)
  }, [hasScript])
  const phase = buildPhase(review, entries)
  const images = (review?.material?.images ?? []).map((i) => ({ name: i.name, src: smfileUrl(i.path) }))
  const approval = scriptApproval(review)
  const approvedByScript = approval?.kind === 'approved-by-script' ? { pipeline: approval.pipeline } : null
  const approvedBy = approvedByScript
    ? `by script${approvedByScript.pipeline ? ` (${approvedByScript.pipeline})` : ''}`
    : review?.decision?.decision === 'approve' && review.decision.at ? `by you at ${review.decision.at}` : null
  const ready = canGenerate('video', 'demo', cfg)
  // Only this video's own work blocks a draft; other videos queue beside it.
  const ownBusy = ownState === 'drafting' || ownState === 'redraft' || review?.job?.state === 'queued' || review?.job?.state === 'running'
  const canDraft = ready && !!macro && launching === null && !ownBusy
  const lines = useMemo(() => draftLines(cfg, savedStyles), [cfg, savedStyles])
  /** Refuse a saved:<id> pick that is no longer in the list (toast); true = the pick is usable. */
  const styleKnown = () => {
    const missing = missingSavedStyle(cfg.style, savedStyles)
    if (missing === null) return true
    showToast('error', `Saved style "${missing}" no longer exists — pick another look`)
    return false
  }
  const deleteStyle = async (id: string) => {
    if (!onDeleteStyle) return
    const base = savedStyles.find((x) => x.id === id)?.base
    const ok = await onDeleteStyle(id)
    if (ok && base) setCfg((c) => (c.style === `saved:${id}` ? { ...c, style: base } : c))
  }

  const setScript = (next: VideoScript) => {
    if (rebuild) return setRebuild(next)
    if (review?.material) setEdit({ entryId: review.entryId, savedAt: review.material.savedAt, script: next })
  }
  const patch = (p: Partial<VideoCfg>) => setCfg((c) => ({ ...c, ...p }))
  /** A Kind card resets length, style and Character to that kind's defaults; target stays only within the kind. */
  const pickKind = (kind: VideoKind) => {
    const d = videoDefaults(kindCard(kind).tplId, { hasPersona })
    setCfg((c) =>
      c.kind === kind ? c : { ...c, kind, target: d.target, length: d.length, style: d.style, mascot: d.mascot },
    )
  }

  const draft = () => {
    if (!canDraft) return
    if (!styleKnown()) return
    // A redraft of a stale script rebuilds the same entry; a first draft gets a new one.
    const replace = open.entryId ?? (review && sState === 'stale' ? review.entryId : null)
    const pressed: StudioPress = {
      at: Date.now(),
      lines,
      replaceEntryId: replace,
      knownIds: reviews.map((r) => r.entryId),
      before: { entryId, draftBrief, edit, redraftOpen, full, stage },
    }
    livePress.current = pressed
    setPress(pressed)
    // Follow the press, not the draft it replaces.
    setEntryId(null)
    setDraftBrief(briefKey(cfg))
    setEdit(null)
    setRedraftOpen(false)
    setFull(false)
    setStage('script')
    const answer = onDraft(lines, replace ?? undefined, (replace && review?.dispatch?.epicId) || undefined)
    if (!answer) return
    answer.then(
      (started) => {
        if (started === false) restore(pressed, true)
      },
      (err) => {
        showToast('error', errorText(err))
        restore(pressed, true)
      },
    )
  }

  const rebuildNow = async () => {
    const entry = open.entryId
    if (!cwd || !rebuild || !entry || busy) return
    if (!styleKnown()) return
    const fn = window.api?.projectPages?.rebuildWithScript
    if (typeof fn !== 'function') return
    setBusy(true)
    try {
      const res = await fn({ cwd, entryId: entry, script: serializeScript(rebuild), ...lookPayload(cfg.style, savedStyles), voice: cfg.voice ?? '' })
      if (res && res.ok) {
        setRebuild(null)
        setEntryId(entry)
        setFull(false)
        setStage('build')
        await reload()
      } else {
        showToast('error', res && !res.ok ? res.error : 'Rebuild failed')
      }
    } catch (err) {
      showToast('error', errorText(err))
    } finally {
      setBusy(false)
    }
  }

  const decide = async (decision: 'approve' | 'changes') => {
    if (decision === 'approve' && rebuild) return rebuildNow()
    if (!cwd || !review || busy) return
    const decideFn = window.api?.projectPages?.reviewDecide
    if (typeof decideFn !== 'function') return
    if (decision === 'approve' && !styleKnown()) return
    setBusy(true)
    try {
      const payload =
        decision === 'changes'
          ? { cwd, entryId: review.entryId, decision, note: note.trim() }
          : {
              cwd,
              entryId: review.entryId,
              decision,
              // Look and Voice are build-pass inputs: the picks made since the draft reach the build.
              ...lookPayload(cfg.style, savedStyles),
              voice: cfg.voice ?? '',
              ...(edited && script ? { script: serializeScript(script) } : {}),
            }
      const res = await decideFn(payload)
      if (res && res.ok) {
        setRedraftOpen(false)
        setNote('')
        if (decision === 'approve') {
          setFull(false)
          setStage('build')
        }
        await reload()
      } else {
        showToast('error', res && !res.ok ? res.error : 'Script decision failed')
      }
    } catch (err) {
      showToast('error', errorText(err))
    } finally {
      setBusy(false)
    }
  }

  const cancelDraft = async () => {
    if (!cwd || !review || busy) return
    const decideFn = window.api?.projectPages?.reviewDecide
    if (typeof decideFn !== 'function') return
    setBusy(true)
    try {
      const res = await decideFn({ cwd, entryId: review.entryId, decision: 'cancel' })
      if (res && res.ok) {
        showToast('info', 'Draft cancelled')
        // The cancelled entry leaves the review list, so there is nothing left to show here.
        onClose()
        return
      }
      showToast('error', res && !res.ok ? res.error : 'Could not cancel the draft')
      await reload()
    } catch (err) {
      showToast('error', errorText(err))
      await reload()
    } finally {
      setBusy(false)
    }
  }

  const retry = async () => {
    if (!cwd || !review || busy) return
    setBusy(true)
    try {
      const res = await window.api.projectPages.reviewRetry({ cwd, entryId: review.entryId })
      if (res && res.ok) await reload()
      else showToast('error', res && !res.ok ? res.error : 'Retry failed')
    } catch (err) {
      showToast('error', errorText(err))
    } finally {
      setBusy(false)
    }
  }

  const hear = async (key: string, text: string, voiceId?: string) => {
    const preview = window.api?.voices?.preview
    const id = voiceId ?? (cfg.voice || voices?.find((v) => v.approved && v.pinOk)?.id || voices?.[0]?.id)
    if (!cwd || !id || typeof preview !== 'function' || hearingId) return
    setHearingId(key)
    try {
      const res = await preview({ cwd, voiceId: id, text: text.trim().slice(0, 300) })
      if (!res.ok) throw new Error(res.error)
      const url = URL.createObjectURL(new Blob([new Uint8Array(res.bytes)], { type: 'audio/wav' }))
      audioRef.current?.pause()
      const audio = new Audio(url)
      audioRef.current = audio
      const done = () => {
        URL.revokeObjectURL(url)
        setHearingId(null)
      }
      audio.onended = done
      audio.onerror = done
      await audio.play()
    } catch (err) {
      setHearingId(null)
      showToast('error', `Could not play the line: ${errorText(err)}`)
    }
  }
  useEffect(() => () => audioRef.current?.pause(), [])

  const scriptMark: StageMark =
    sState === 'approved' ? 'done' : sState === 'stale' ? 'stale' : sState === 'ready' || sState === 'edited' ? (review?.autoApproves ? 'working' : 'needs-you') : sState === 'drafting' || sState === 'redraft' ? 'working' : 'todo'
  const buildMark: StageMark = phase === 'saved' ? 'done' : phase === 'failed' ? 'needs-you' : phase === 'queued' || phase === 'building' ? 'working' : 'todo'
  const stages: StudioStage<StudioStageId>[] = [
    { id: 'brief', label: 'Brief', hint: cfg.kind, mark: draftBrief !== null || review ? 'done' : 'todo' },
    { id: 'script', label: 'Script', hint: SCRIPT_STATE_LABEL[sState], mark: scriptMark },
    { id: 'look', label: 'Look', hint: cfg.style, mark: 'todo' },
    { id: 'voice', label: 'Voice & sound', hint: cfg.voice || 'Default', mark: 'todo' },
    { id: 'build', label: 'Build', hint: phase === 'idle' ? 'after approval' : phase, mark: buildMark },
    { id: 'library', label: 'Library', hint: `${entries.length} videos`, mark: 'todo', trailing: true },
  ]
  const onStage = (id: StudioStageId) => (id === 'library' ? onClose() : setStage(id))

  const pill: { text: string; tone: 'neutral' | 'accent' | 'good' | 'warn' } =
    phase === 'saved'
      ? { text: 'Saved', tone: 'good' }
      : phase === 'failed'
        ? { text: 'Build failed', tone: 'accent' }
        : phase !== 'idle'
          ? { text: 'Building', tone: 'neutral' }
          : sState === 'ready' || sState === 'edited'
            ? review?.autoApproves
              ? { text: AUTO_APPROVES_TEXT, tone: 'neutral' }
              : { text: 'Script waiting for your OK', tone: 'accent' }
            : sState === 'stale'
              ? { text: 'Script is stale', tone: 'warn' }
              : { text: SCRIPT_STATE_LABEL[sState], tone: 'neutral' }

  const title = open.title ?? (review?.entryId ? review.entryId : `New ${cfg.kind.toLowerCase()} video`)
  const sub = [cfg.kind, cfg.target.trim() || null, lengthLabel(cfg.length), cfg.style.toLowerCase(), cfg.voice ? `voice ${cfg.voice}` : null]
    .filter(Boolean)
    .join(' · ')

  const decidable = review?.status === 'waiting' && !busy
  const next = (to: StudioStageId, label: string) => (
    <button type="button" data-testid="studio-next" onClick={() => setStage(to)} className={STUDIO_SECONDARY}>
      {label} →
    </button>
  )
  const draftButton = (
    <button
      type="button"
      data-testid="studio-draft"
      disabled={!canDraft}
      onClick={draft}
      className={STUDIO_PRIMARY}
    >
      {launching && macro && launching === macro.id ? 'Starting…' : script ? 'Redraft from this brief' : 'Draft script'}
    </button>
  )

  const approved = sState === 'approved'
  // Same rule as ScriptStage; a started build also locks the text unless this is a rebuild.
  const scriptReadOnly = approved || sState === 'drafting' || sState === 'redraft' || (phase !== 'idle' && !rebuild)
  const flagged = script ? flaggedLineCount(script) : 0
  const budget = script ? budgetReading(script, cfg.length) : null
  /** One footer for the Script stage and for full screen. */
  const scriptFooter: { status: ReactNode; actions: ReactNode } = {
    status: script
      ? `${script.lines.length} lines · ${budget?.words}/${budget?.budget} words${flagged ? ` · ${flagged} flagged` : ''}${edited ? ' · edited' : ''}`
      : SCRIPT_STATE_LABEL[sState],
    actions:
      sState === 'none' ? (
        <button type="button" onClick={() => setStage('brief')} className={STUDIO_SECONDARY}>
          ← Go to the Brief
        </button>
      ) : approved ? (
        next('build', 'See the build')
      ) : (
        <>
          {sState === 'stale' && draftButton}
          {redraftOpen ? (
            <button
              type="button"
              data-testid="studio-redraft-send"
              disabled={!decidable || !!rebuild || !note.trim()}
              onClick={() => void decide('changes')}
              className={STUDIO_SECONDARY}
            >
              Send redraft note
            </button>
          ) : (
            <button type="button" data-testid="studio-redraft" disabled={!decidable || !!rebuild} onClick={() => setRedraftOpen(true)} className={STUDIO_SECONDARY}>
              Ask for a redraft
            </button>
          )}
          <button type="button" data-testid="studio-approve" disabled={!(decidable || (rebuild && !busy)) || !script} onClick={() => void decide('approve')} className={STUDIO_PRIMARY}>
            {rebuild ? 'Approve & rebuild' : edited ? 'Approve my edits' : sState === 'stale' ? 'Keep & approve' : 'Approve script'}
          </button>
          {review?.status === 'waiting' && !rebuild && (
            <CancelDraftButton key={review.entryId} disabled={busy} onCancel={cancelDraft} className={STUDIO_SECONDARY} />
          )}
        </>
      ),
  }
  const reviewStateText = approvedByScript
    ? `Approved by script${approvedByScript.pipeline ? ` (${approvedByScript.pipeline})` : ''}. No one reviewed it by hand.`
    : SCRIPT_STATE_LABEL[sState]
  const canFull = script !== null && (stage === 'script' || (stage === 'build' && approved))

  let status: ReactNode = null
  let actions: ReactNode = null
  switch (stage) {
    case 'brief':
      status = !ready ? 'Fill in the required target to draft a script.' : !macro ? 'The built-in Demo Video macro is not available for this project.' : 'The agent drafts a script and stops for you. Nothing is built yet.'
      actions = (
        <>
          {script && next('script', 'Back to the script')}
          {draftButton}
        </>
      )
      break
    case 'script':
      status = scriptFooter.status
      actions = scriptFooter.actions
      break
    case 'look':
      status = `Style: ${cfg.style}`
      actions = next('voice', 'Voice & sound')
      break
    case 'voice':
      status = cfg.voice ? `Voice: ${cfg.voice}` : 'Voice: Default'
      actions = next(review ? 'script' : 'brief', review ? 'Back to the script' : 'Back to the Brief')
      break
    case 'build':
      status = phase === 'idle' ? 'Approve the script to start the build.' : `Build: ${phase}`
      actions = phase === 'idle' ? next('script', 'Go to the script') : null
      break
  }

  const rail = (
    <>
      <section className="flex flex-col gap-2">
        <span className={STUDIO_LABEL}>THIS VIDEO</span>
        <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[12px]">
          {[
            ['Kind', cfg.kind],
            ['Target', cfg.target.trim() || '—'],
            ['Length', lengthLabel(cfg.length)],
            ['Character', cfg.kind === 'Real content' ? 'off' : cfg.mascot ? personaName || 'on' : 'off'],
            ['Style', cfg.style],
            ['Voice', cfg.voice || 'Default'],
          ].map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="text-fg-faint">{k}</dt>
              <dd className="m-0 truncate text-fg" title={v}>
                {v}
              </dd>
            </div>
          ))}
        </dl>
      </section>
      {script && (
        <section className="flex flex-col gap-1">
          <span className={STUDIO_LABEL}>SCRIPT</span>
          <span className="text-[12px] text-fg">{SCRIPT_STATE_LABEL[sState]}</span>
          <span className="font-mono text-[10.5px] text-fg-faint">{`${budgetReading(script, cfg.length).words} words · ${script.lines.length} lines · ${script.claims.length} claims`}</span>
        </section>
      )}
      <section className="flex flex-col gap-1">
        <span className={STUDIO_LABEL}>SENT TO {macro?.agentName?.toUpperCase() ?? 'DEMO-VIDEO-BUILDER'}</span>
        <ul data-testid="studio-lines" className="m-0 flex list-none flex-col gap-0.5 p-0">
          {lines.map((l) => (
            <li key={l} className="break-words font-mono text-[10.5px] text-fg-dim">
              {l}
            </li>
          ))}
        </ul>
      </section>
    </>
  )

  return (
    <>
      <StudioShell
        testId="video-studio"
        title={title}
        sub={sub}
        pill={pill}
        stages={stages}
        current={stage}
        onStage={onStage}
        onClose={onClose}
        rail={rail}
        status={status}
        actions={full && script ? null : actions}
        tools={
          canFull && (
            <button type="button" data-testid="studio-full-screen" onClick={() => setFull(true)} className={`${STUDIO_SECONDARY} flex-none`}>
              Full screen
            </button>
          )
        }
      >
        {stage === 'brief' && <BriefStage cfg={cfg} onKind={pickKind} onChange={patch} personaName={personaName} locked={!!open.entryId} />}
        {stage === 'script' && (
          <ScriptStage
            state={sState}
            script={script}
            legacy={parsed?.legacy ?? false}
            lengthS={cfg.length}
            showCaption={kindHasCaption(cfg.kind)}
            approvedBy={approvedBy}
            approvedByScript={approvedByScript}
            onChange={setScript}
            onHear={(id, text) => void hear(id, text)}
            hearingId={hearingId}
            canHear={!!voices && voices.length > 0}
            redraftOpen={redraftOpen}
            onRedraftOpen={setRedraftOpen}
            note={note}
            onNote={setNote}
            images={images}
          />
        )}
        {stage === 'look' && (
          <LookStage
            kind={cfg.kind}
            style={cfg.style}
            onStyle={(style) => patch({ style })}
            entries={entries}
            savedStyles={savedStyles}
            onDeleteStyle={onDeleteStyle ? deleteStyle : undefined}
            personaName={personaName}
            mascot={cfg.mascot}
          />
        )}
        {stage === 'voice' && (
          <VoiceStage
            voices={voices}
            voice={cfg.voice ?? ''}
            onVoice={(voice) => patch({ voice })}
            personaName={personaName}
            script={script}
            hearingId={hearingId}
            onHear={(key, text, voiceId) => void hear(key, text, voiceId)}
          />
        )}
        {stage === 'build' && (
          <BuildStage
            phase={phase}
            reason={review?.job?.reason ?? null}
            images={images}
            epicId={review?.dispatch?.epicId ?? null}
            onOpenSession={onOpenSession}
            onRetry={review?.canRetry ? () => void retry() : undefined}
            onOpenVideo={review && onOpenEntry ? () => onOpenEntry(review.entryId) : undefined}
            approvedBy={approvedBy}
          />
        )}
      </StudioShell>
      {full && script && (
        <ScriptReview
          title={title}
          stateText={reviewStateText}
          script={script}
          readOnly={scriptReadOnly}
          lengthS={cfg.length}
          showCaption={kindHasCaption(cfg.kind)}
          images={images}
          onChange={setScript}
          onHear={(id, text) => void hear(id, text)}
          hearingId={hearingId}
          canHear={!!voices && voices.length > 0}
          redraftOpen={redraftOpen && !scriptReadOnly}
          onRedraftOpen={setRedraftOpen}
          note={note}
          onNote={setNote}
          status={scriptFooter.status}
          actions={approved ? null : scriptFooter.actions}
          onClose={() => setFull(false)}
        />
      )}
    </>
  )
}
