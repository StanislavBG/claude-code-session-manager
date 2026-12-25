import { useLayout } from '../state/layout'
import { useSessions } from '../state/sessions'
import { toast } from '../state/toast'
import { normalizeCwd } from './knownProjectAggregate'
import type { HomeConfigTab } from './navGroups'

/** Tab keys of the project Claude config page (ProjectClaudeConfig.tsx, panel 'memory'). */
export type ProjectConfigTab = 'memory' | 'claude-md' | 'settings' | 'mcp' | 'skills'

export type ClaudeConfigTarget =
  | { face: 'home'; tab: HomeConfigTab }
  | { face: 'project'; cwd: string; tab: ProjectConfigTab }

function showProjectConfig(tab: ProjectConfigTab): void {
  const layout = useLayout.getState()
  layout.openPanel('memory', tab)
  layout.setNavFace('project')
}

/** Open Home's Claude config, or that of an open project, on a given tab. */
export function openClaudeConfig(target: ClaudeConfigTarget): void {
  if (target.face === 'home') {
    useLayout.getState().openPanel('claude-config', target.tab)
    return
  }
  const { tab } = target
  const cwd = normalizeCwd(target.cwd)
  const { tabs, activeTabId, setActive } = useSessions.getState()
  const matches = cwd ? tabs.filter((t) => normalizeCwd(t.cwd ?? '') === cwd) : []
  if (matches.length === 0) {
    toast.info('Open the project first, then try again.')
    return
  }
  if (matches.some((t) => t.id === activeTabId)) {
    showProjectConfig(tab)
    return
  }
  setActive(matches[0].id)
  // App's useTabSwitchTerminalRouting sends a tab switch to the terminal in an
  // effect; wait until React has flushed it, or it overwrites this jump.
  setTimeout(() => showProjectConfig(tab), 0)
}
