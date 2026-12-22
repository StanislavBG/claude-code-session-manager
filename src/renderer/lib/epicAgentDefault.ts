/**
 * Per-project default Agent for the New Session card. Stored in the
 * project's ui-prefs file (`defaultEpicAgent`); written only by NewEpicCard's explicit
 * "Make default for this project" control — never implicitly on create.
 */
import type { AgentPersona } from '../../preload/api'
import { readUiPrefs, writeUiPrefsPatch } from './uiPrefs'

/**
 * Owner decision: plain claude (no agent, NO_AGENT) is the New Session default;
 * `sm` is the system/operator agent for Session Manager's own tools (OPERATOR_ACTOR).
 */
export const OPERATOR_ACTOR = 'sm'

/** Option value for "no persona" (plain Claude); NewEpicCard maps it to agentType absent. */
export const NO_AGENT = '__none__'

/** lastAgent if it still exists in the library, else NO_AGENT (plain claude). */
export function pickDefaultEpicAgent(
  agents: AgentPersona[] | null,
  lastAgent: string | null | undefined,
): string {
  if (agents && lastAgent && agents.some((a) => a.name === lastAgent)) return lastAgent
  return NO_AGENT
}

export async function readDefaultEpicAgent(cwd: string): Promise<string | null> {
  if (!cwd) return null
  try {
    const v = (await readUiPrefs(cwd)).defaultEpicAgent as unknown
    return typeof v === 'string' && v !== '' && v !== NO_AGENT ? v : null
  } catch {
    return null
  }
}

/** Explicit "Make default for this project". null / NO_AGENT clears it (back to plain claude). */
export async function saveDefaultEpicAgent(cwd: string, name: string | null): Promise<void> {
  if (!cwd) return
  await writeUiPrefsPatch(cwd, { defaultEpicAgent: name && name !== NO_AGENT ? name : null })
}
