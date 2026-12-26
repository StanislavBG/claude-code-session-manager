// Opens a project, or a session inside it, from Home. Callers: the Needs you
// "Open session" button and the Guild board's agent cards (Home.tsx). It owns
// the "does a tab for this cwd already exist?" join against useSessions.
import { flushSync } from 'react-dom'
import { useSessions } from '../state/sessions'
import { sameProjectCwd } from './guildRooms'
import { setPendingPromptSessionId } from './promptSessionDeepLink'

/**
 * Activates the project's tab, or adds one when it has none. Call it from an
 * event handler only.
 *
 * Flushed: the previous project's workspace stays mounted behind Home. Without
 * the flush it would take a deep link sent next and select that session under
 * its own folder.
 */
export function openProjectTab(cwd: string): void {
  const { tabs, activeTabId, addTab, setActive } = useSessions.getState()
  const own = tabs.filter((t) => sameProjectCwd(t.cwd, cwd))
  if (own.some((t) => t.id === activeTabId)) return
  flushSync(() => {
    if (own.length > 0) setActive(own[0].id)
    else addTab({ cwd, startupCommand: null, dormant: true })
  })
}

/** Opens the session's project, then selects the session. With no known folder the tabs stay as they are. */
export function openProjectSession(sessionId: string, cwd: string | null | undefined): void {
  if (cwd) openProjectTab(cwd)
  setPendingPromptSessionId(sessionId)
}
