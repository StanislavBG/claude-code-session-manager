import { Fragment, type ReactNode } from 'react'
import type { ChatTurn } from '../../state/chat'
import { chatTimeMarkerIds, showsTimeMarkers as levelShowsTimeMarkers } from '../../lib/chatTimeMarkers'
import { formatHourMarker, formatTurnTimeFull } from '../../lib/formatTime'

/** Ids of turns that get a coarse time marker at this level, or null when the level shows none. */
export function timeMarkerIdsFor(level: string, turns: readonly Pick<ChatTurn, 'id' | 'role' | 'at'>[]): Set<string> | null {
  return levelShowsTimeMarkers(level) ? chatTimeMarkerIds(turns) : null
}

/** Prefixes a feed node with its coarse time marker when the turn is in `ids`. */
export function withTimeMarker(node: ReactNode, turn: Pick<ChatTurn, 'id' | 'at'>, ids: Set<string> | null): ReactNode {
  if (!ids?.has(turn.id)) return node
  return (
    <Fragment key={`marker-${turn.id}`}>
      <div data-testid="chat-time-marker" title={formatTurnTimeFull(turn.at)} className="text-center text-[10px] text-fg-faint">
        {formatHourMarker(turn.at)}
      </div>
      {node}
    </Fragment>
  )
}
