/**
 * chatStatus — one compact label for what a chat's agent is doing right now.
 * Pure: derived from the TabChat fields Chat already has. 'Waiting for you'
 * reuses needsHuman.hasOpenQuestion. 'Working: <tool>' while the turn's last
 * event is a tool_use; 'Thinking' once text follows it (or no tool ran).
 */
import { hasOpenQuestion } from './needsHuman'
import type { BadgeTone } from '../components/ui/Badge'

export interface ChatStatusInput {
  running: boolean
  lastEventKind?: 'text' | 'tool' | null
  liveToolUses?: ReadonlyArray<{ label: string }>
  ticketHistory?: ReadonlyArray<{ status: string }>
}

export interface ChatStatus {
  label: string
  tone: BadgeTone
}

export const TOOL_NAME_MAX = 40

function truncate(name: string): string {
  return name.length > TOOL_NAME_MAX ? `${name.slice(0, TOOL_NAME_MAX - 1)}…` : name
}

export function chatStatusLabel(state: ChatStatusInput | undefined | null): ChatStatus {
  if (!state) return { label: 'Idle', tone: 'dim' }
  if (state.running) {
    const tools = state.liveToolUses ?? []
    const last = tools[tools.length - 1]
    if (last && state.lastEventKind === 'tool') return { label: `Working: ${truncate(last.label)}`, tone: 'accent' }
    return { label: 'Thinking', tone: 'default' }
  }
  if (hasOpenQuestion(state.ticketHistory)) {
    return { label: 'Waiting for you', tone: 'warn' }
  }
  return { label: 'Idle', tone: 'dim' }
}
