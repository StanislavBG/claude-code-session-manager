/**
 * Creates + starts the Session a Macro button stands for. Delegates mint -> approve ->
 * send to launchSession — the one path both SessionActionsBar (Sessions workspace) and
 * Project Home share for pressing a macro. Lifted out of SessionActionsBar.tsx
 * (PRD 1459) so Project Home can press macros through the same authority
 * instead of re-deriving it.
 *
 * Job macros (Project Home background builds) are gated on delegation readiness and a
 * strict missing-persona check, and reuse the active Epic that same macro opened. Video presses (Demo
 * Video, project Video tools) are the exception: each new video mints its own Epic, and the scheduler
 * queues the builds; a rebuild ('Replace entry:' line) joins `opts.epicId` while that Epic is active in
 * this project, else mints. Job-less macros behave
 * identically on every surface — the same act as New Session (SINGLE-CREATOR LAW: born
 * proposed, approved by the press), always minting a new Epic.
 *
 * A persona at xhigh/max effort (macroCostNotice) opens the high-effort cost dialog
 * (useMacroCostPrompt) before minting: cancel mints nothing; run as-is keeps the
 * persona's effort; run lower carries the chosen effort into the launch — the Epic's
 * per-Epic `effort` override for chat macros, the dispatchJob payload for job macros.
 *
 * A job press may ask for the review stage (`opts.reviewStage`, the Demo Video composer's Review first):
 * the dispatchJob payload then carries `reviewStage: true`; otherwise the field is omitted.
 * A project Video job tool press may carry its picked voice (`opts.voiceId`), sent as dispatchJob `voiceId`.
 *
 * `opts.sessionTitle` titles a job press's new session; without it the macro's label does.
 *
 * `launch` resolves to true when a session or background build was started, false on every other exit.
 */
import { useState } from 'react'
import { usePromptSessions } from '../state/promptSessions'
import { useSessions } from '../state/sessions'
import { toast } from '../state/toast'
import { launchSession } from './launchSession'
import { macroCostNotice } from './macroCost'
import { useMacroCostPrompt } from '../state/macroCostPrompt'
import { defaultMacroValues, renderMacroPrompt } from './macroPrompt'
import type { AgentPersona, Macro } from '../../preload/api'

/** The press line that names the saved entry to rebuild (macroJobDispatch.cjs reads the same line). */
const REPLACE_ENTRY_RE = /^\s*Replace entry:\s*\S+/im

export function useMacroLaunch(
  onSelect: (id: string) => void,
  personas: AgentPersona[],
) {
  const activeTabCwd = useSessions((s) => s.tabs.find((t) => t.id === s.activeTabId)?.cwd ?? null)
  const [launching, setLaunching] = useState<string | null>(null)

  const launch = async (
    macro: Macro,
    extraInstructions?: string,
    inputValues?: Record<string, string>,
    opts?: { reviewStage?: boolean; voiceId?: string; epicId?: string; sessionTitle?: string },
  ): Promise<boolean> => {
    const reviewStage = opts?.reviewStage === true
    const voiceId = opts?.voiceId || undefined
    if (!activeTabCwd || launching) return false

    const makesVideo = macro.job?.entryKind === 'video' || macro.surface === 'project-video'
    // A non-video press joins only the active Epic this same macro opened (launchSession stamps
    // source.macroId). Never match on tag + agent: several built-in tools share both.
    // A video press never matches on macroId: that Epic may hold another video.
    const findActive = () => {
      const active = Object.values(usePromptSessions.getState().sessions).filter(
        (s) => s.cwd === activeTabCwd && s.status === 'active',
      )
      if (!makesVideo) return active.find((s) => s.source?.macroId === macro.id)
      if (!opts?.epicId || !REPLACE_ENTRY_RE.test(extraInstructions ?? '')) return undefined
      return active.find((s) => s.id === opts.epicId)
    }

    const persona = personas.find((p) => p.name === macro.agentName)
    // Empty list = personas still loading (or none): proceed with a thinner
    // prompt rather than block. Once loaded, a missing agent must not mint.
    // Job macros tighten this: a missing persona blocks even while the list
    // is still empty, since that path must never mint on a guess.
    // A project Video tool is exempt: its persona may live in <cwd>/.claude/agents/
    // (absent from the global list); main's PRD write validates it and a refusal
    // surfaces as the dispatch error toast.
    const projectVideoTool = macro.surface === 'project-video'
    if (!persona && !projectVideoTool && (personas.length > 0 || !!macro.job)) {
      toast.error(`Agent ${macro.agentName} not found — edit the macro`)
      return false
    }

    const notice = macroCostNotice(macro, persona)
    const choice = notice
      ? await useMacroCostPrompt.getState().ask({
          cwd: activeTabCwd,
          macroLabel: macro.label,
          agentName: macro.agentName,
          model: notice.model,
          effort: notice.effort,
          message: notice.message,
        })
      : null
    if (choice && !choice.proceed) return false
    const effort = choice && choice.proceed && choice.effort ? choice.effort : undefined

    const values = inputValues ?? defaultMacroValues(macro.inputs)
    const rendered = renderMacroPrompt(macro.prompt, macro.inputs, values)
    if (!rendered.ok) {
      toast.error(`Cannot start "${macro.label}" — ${rendered.error}`)
      return false
    }

    setLaunching(macro.id)
    try {
      if (macro.job) {
        let readiness: Awaited<ReturnType<typeof window.api.app.delegationReadiness>>
        try {
          readiness = await window.api.app.delegationReadiness(activeTabCwd)
        } catch (err) {
          toast.error(
            `Cannot start "${macro.label}" — could not check delegation readiness: ${err instanceof Error ? err.message : String(err)}`,
          )
          return false
        }
        if (!readiness.ok) {
          const reasons = readiness.checks
            .filter((c) => !c.ok)
            .map((c) => c.label)
            .join('; ')
          toast.error(`Cannot start "${macro.label}" — delegation isn't ready (${reasons || 'unknown reason'}).`)
          return false
        }
      }

      const trimmedExtra = extraInstructions?.trim()
      if (macro.job) {
        // Background build: join the Epic findActive picks, else mint; never a chat turn, never navigate.
        const existing = findActive()
        if (existing) {
          const res = await window.api.macros.dispatchJob({
            cwd: activeTabCwd,
            macroId: macro.id,
            epicId: existing.id,
            extraInstructions: trimmedExtra || undefined,
            ...(effort ? { effort } : {}),
            inputValues: values,
            ...(reviewStage ? { reviewStage: true } : {}),
            ...(voiceId ? { voiceId } : {}),
          })
          if (!res.ok) throw new Error(res.error)
        } else {
          await launchSession({
            cwd: activeTabCwd,
            agentName: macro.agentName,
            tag: macro.tag,
            title: opts?.sessionTitle || macro.label,
            goal: rendered.prompt,
            agentDescription: persona?.description ?? undefined,
            source: `SessionActionsBar ${macro.agentName}`,
            macroId: macro.id,
            run: 'job',
            extraInstructions: trimmedExtra || undefined,
            ...(effort ? { effort } : {}),
            inputValues: values,
            ...(reviewStage ? { reviewStage: true } : {}),
            ...(voiceId ? { voiceId } : {}),
          })
        }
        toast.success(
          makesVideo
            ? `${macro.label} is queued — the scheduler builds it`
            : `${macro.label} is building in the background`,
        )
        return true
      }
      const goal = trimmedExtra ? `${rendered.prompt}\n\nAdditional instructions: ${trimmedExtra}` : rendered.prompt
      const result = await launchSession({
        cwd: activeTabCwd,
        agentName: macro.agentName,
        tag: macro.tag,
        title: macro.label,
        goal,
        agentDescription: persona?.description ?? undefined,
        source: `SessionActionsBar ${macro.agentName}`,
        macroId: macro.id,
        ...(effort ? { effort } : {}),
      })
      onSelect(result.epicId)
      return true
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
      return false
    } finally {
      setLaunching(null)
    }
  }

  return { launch, launching, cwd: activeTabCwd }
}
