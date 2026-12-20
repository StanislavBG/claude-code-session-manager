/**
 * Per-project "last picked Agent" for the New Session card. Stored in the
 * project's ui-prefs file (`lastEpicAgent`); written by NewEpicCard only.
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

/** Intake Actor; removed once its consumers migrate (sibling PRD 6216). */
export const DEFAULT_ACTOR = 'sm'

/** lastAgent if it still exists in the library, else NO_AGENT (plain claude). */
export function pickDefaultEpicAgent(
  agents: AgentPersona[] | null,
  lastAgent: string | null | undefined,
): string {
  if (agents && lastAgent && agents.some((a) => a.name === lastAgent)) return lastAgent
  return NO_AGENT
}

export async function readLastEpicAgent(cwd: string): Promise<string | null> {
  if (!cwd) return null
  try {
    const v = (await readUiPrefs(cwd)).lastEpicAgent as unknown
    return typeof v === 'string' && v !== '' ? v : null
  } catch {
    return null
  }
}

export async function rememberEpicAgent(cwd: string, name: string): Promise<void> {
  if (!cwd || !name) return
  await writeUiPrefsPatch(cwd, { lastEpicAgent: name })
}
