import type { ChatTurn } from '../state/chat'
import { isSameLocalDay } from './formatTime'

/** Gap after which a new coarse time marker appears. */
export const CHAT_TIME_MARKER_GAP_MS = 30 * 60_000

/**
 * Ids of user/assistant turns that get a coarse time marker before them:
 * the first such turn, one ≥30 min after the previous such turn, or one on a
 * new local calendar day. Pure — computed at render, never stored.
 */
export function chatTimeMarkerIds(turns: readonly Pick<ChatTurn, 'id' | 'role' | 'at'>[]): Set<string> {
  const out = new Set<string>()
  let prev: number | null = null
  for (const t of turns) {
    if (t.role !== 'user' && t.role !== 'assistant') continue
    if (typeof t.at !== 'number' || !Number.isFinite(t.at)) continue
    if (prev === null || t.at - prev >= CHAT_TIME_MARKER_GAP_MS || !isSameLocalDay(prev, t.at)) out.add(t.id)
    prev = t.at
  }
  return out
}

/** Coarse markers show only at 'brief' and 'standard' (per-turn times take over at detail/raw). */
export function showsTimeMarkers(level: string): boolean {
  return level === 'brief' || level === 'standard'
}
