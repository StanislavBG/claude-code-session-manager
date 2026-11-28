/**
 * Full AIM opening prompt for an auto-started inbound Epic. The stored opening
 * prompt of a cross-project proposal carries input/goal/reference only (its
 * agentType sets model + effort, nothing else), so an auto-start would never
 * tell the architect to act as one. Composed here through composeEpicIntake.
 * Deliberately does not import launchSession.ts (import cycle via state/chat).
 */
import type { PromptSession } from '../state/promptSessions'
import { composeEpicIntake, toAimSections, type EpicIntakeSection } from './epicIntake'
import { defaultContextInjectionsForTag } from './contextInjections'

export interface InboundOpening {
  openingPrompt: string
  sections: EpicIntakeSection[]
}

/** Never throws; null when there is nothing stored to compose from or any lookup fails. */
export async function composeInboundOpening(epic: PromptSession): Promise<InboundOpening | null> {
  return composeFromStored(epic)
}

/**
 * Opening prompt for Approve with comment. Never throws, never null: falls back
 * to the stored opening prompt / goal text when no stored sections compose, so
 * the owner's comment always reaches the first prompt verbatim.
 */
export async function composeApprovalOpening(epic: PromptSession, comment: string): Promise<InboundOpening> {
  const stored = await composeFromStored(epic, comment)
  if (stored) return stored
  const intake = composeEpicIntake({
    title: '',
    goal: epic.openingPrompt || epic.goalText,
    tag: epic.tag,
    ownerCorrection: comment,
  })
  return { openingPrompt: intake.openingPrompt, sections: intake.sections }
}

async function composeFromStored(epic: PromptSession, ownerCorrection?: string): Promise<InboundOpening | null> {
  try {
    const stored = epic.sections
    if (!stored || stored.length === 0) return null
    const aim = toAimSections(stored)
    const goal = aim.find((s) => s.part === 'goal')?.text
    if (!goal) return null
    const inputSummary = aim.find((s) => s.part === 'grounding')?.text
    const referencePaths = aim
      .filter((s) => s.part === 'reference')
      .map((s) => s.source ?? s.text.replace(/^Reference:\s*/, ''))

    let agentName: string | undefined
    let agentDescription: string | undefined
    let agentBody: string | undefined
    let agentPath: string | undefined
    if (epic.agentType) {
      const personas = await window.api.agents.listPersonas()
      const persona = personas.find((p) => p.name === epic.agentType)
      if (persona?.description) {
        agentName = persona.name
        agentDescription = persona.description
      }
      const body = await window.api.agents.getPersonaBody({ cwd: epic.cwd, name: epic.agentType })
      if (body) {
        agentBody = body.text
        agentPath = body.path
      }
    }

    const intake = composeEpicIntake({
      title: '',
      goal,
      referencePaths,
      tag: epic.tag,
      agentName,
      agentDescription,
      agentBody,
      agentPath,
      inputSummary,
      contextInjections: epic.tag ? defaultContextInjectionsForTag(epic.tag) : undefined,
      ownerCorrection,
    })
    return { openingPrompt: intake.openingPrompt, sections: intake.sections }
  } catch {
    return null
  }
}
