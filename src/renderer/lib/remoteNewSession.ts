/**
 * Renderer listener for main's "start a Session" requests: a paired phone (no
 * `via`), a script, or a person approving a video script whose session is closed. Main has
 * already validated the payload; this just runs it through launchSession, the
 * same path a desktop macro press takes. Separate from state/chat.ts because
 * launchSession imports useChat (registering there would be an import cycle).
 */
import { launchSession } from './launchSession'
import { toast } from '../state/toast'
import type { ChatExternalNewSessionResult } from '../../preload/api'

/** Answer main's awaited request; a failed report is logged, never thrown into the handler. */
function report(result: ChatExternalNewSessionResult): void {
  Promise.resolve()
    .then(() => window.api.chat.reportExternalNewSessionResult(result))
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err)
      window.api?.logs?.write('webRemote', 'warn', `external new-session result report failed for ${result.requestId}: ${msg}`)
    })
}

export function registerRemoteNewSession(): () => void {
  return window.api.chat.onExternalNewSession(async ({ cwd, agentName, tag, title, prompt, macroId, externalRef, requestId, via, startedBy, effort, reviewStage, mintOnly }) => {
    const isScript = via === 'script'
    // A person approved a video script whose own session is closed.
    const isPerson = via === 'person'
    const label = isScript ? 'Script' : isPerson ? 'Video' : 'Phone'
    // Main queues the build itself, so the macro's job settings do not matter here.
    const mint = mintOnly === true && (isScript || isPerson)
    try {
      let agentDescription: string | undefined
      try {
        const personas = await window.api.agents.listPersonas()
        agentDescription = personas.find((p) => p.name === agentName)?.description ?? undefined
      } catch {
        // persona lookup is best-effort; a thinner opening prompt beats no session
      }
      let isJob = false
      if (macroId && !mint) {
        try {
          isJob = !!(await window.api.macros.list()).find((m) => m.id === macroId)?.job
        } catch {
          // macro lookup is best-effort; fall back to the chat path
        }
      }
      const marker = '\n\nAdditional instructions: '
      const at = prompt.indexOf(marker)
      const extra = isJob && at >= 0 ? prompt.slice(at + marker.length) : ''
      // Only a scripted job press may ask for a review cut; the phone path never forwards it.
      const forwardReview = reviewStage === true && isScript && isJob
      const { epicId, entryId, slug, stage } = await launchSession({
        cwd, agentName, tag, title, goal: prompt, agentDescription,
        source: `${isScript || isPerson ? label : 'WebRemote'} ${agentName}`,
        // A script-typed or app-composed prompt must never enter humanPromptLedger as a verified human quote.
        ...(isScript || isPerson ? { origin: 'external' as const } : {}),
        ...(macroId ? { macroId } : {}),
        ...(typeof externalRef === 'string' && externalRef ? { externalRef } : {}),
        ...(mint ? { run: 'none' as const } : isJob ? { run: 'job' as const } : {}),
        ...(extra ? { extraInstructions: extra } : {}),
        ...(typeof effort === 'string' && effort ? { effort } : {}),
        ...(isScript && startedBy && typeof startedBy === 'object' ? { startedBy } : {}),
        ...(forwardReview ? { reviewStage: true } : {}),
      })
      if (requestId) {
        report({
          requestId, ok: true, epicId,
          ...(entryId ? { entryId } : {}),
          ...(slug ? { slug } : {}),
          ...(stage !== undefined ? { stage } : {}),
        })
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      // main's chatExternalNewSessionResult caps error at 500; an over-long report is rejected and the caller times out.
      if (requestId) report({ requestId, ok: false, error: msg.slice(0, 500) })
      toast.error(`${label} session start failed: ${msg}`)
      window.api?.logs?.write('webRemote', 'warn', `${label.toLowerCase()} session start failed for ${agentName} in ${cwd}: ${msg}`)
    }
  })
}
