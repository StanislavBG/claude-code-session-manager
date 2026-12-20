import type { AmbientState } from '../../preload/api'

export type AmbientUiPhase = 'off' | 'listening' | 'thinking' | 'acting' | 'speaking' | 'confirm' | 'needs' | 'error'

/** How long an error entry keeps the widget in the 'error' phase. */
export const ERROR_SHOW_MS = 8000

export type PhaseStatus = Pick<AmbientState, 'enabled' | 'state' | 'pending'> & { needs?: boolean }
export interface PhaseEntry { kind?: string; at?: number; [k: string]: unknown }

/** The one phase derivation shared by capsule, panel and shell.
 *  Precedence: off > confirm > thinking/acting/speaking > needs > error-or-listening —
 *  an active turn shows over a waiting session; needs shows once the agent is idle. */
export function derivePhase(status: PhaseStatus | null | undefined, entries: readonly PhaseEntry[], now: number): AmbientUiPhase {
  if (!status || !status.enabled || status.state === 'off') return 'off'
  if (status.pending) return 'confirm'
  if (status.state === 'thinking' || status.state === 'acting' || status.state === 'speaking') return status.state
  if (status.needs) return 'needs'
  // The newest entry is the error → no newer turn has started since.
  const last = entries[entries.length - 1]
  if (last && last.kind === 'error' && typeof last.at === 'number' && now - last.at < ERROR_SHOW_MS) return 'error'
  return status.state
}
