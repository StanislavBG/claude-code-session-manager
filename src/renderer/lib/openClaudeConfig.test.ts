// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { useTabSwitchTerminalRouting } from '../App'
import { useSessions, type SessionTab } from '../state/sessions'
import { useLayout } from '../state/layout'
import { useToast } from '../state/toast'
import { openClaudeConfig } from './openClaudeConfig'

const tab = (id: string, cwd: string) => ({ id, cwd, label: id }) as unknown as SessionTab
const settle = () => new Promise((r) => setTimeout(r, 20))

function Harness() {
  useTabSwitchTerminalRouting()
  return null
}

let root: Root

beforeEach(async () => {
  // Off so React flushes on its real schedule: inside act() the routing effect
  // would be held back until after the helper's timer, which never happens in the app.
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false)
  useSessions.setState({ tabs: [tab('a', '/work/a'), tab('b', '/work/b'), tab('a2', '/work/a')], activeTabId: 'a' })
  useLayout.setState({ focusedPanelId: 'terminal', navFace: 'home', panelTabHint: null })
  useToast.setState({ toasts: [] })
  root = createRoot(document.createElement('div'))
  root.render(createElement(Harness))
  await settle()
})

afterEach(() => {
  root.unmount()
  vi.unstubAllGlobals()
})

describe('openClaudeConfig', () => {
  it('home: opens Claude config on the tab', () => {
    openClaudeConfig({ face: 'home', tab: 'mcp' })
    expect(useLayout.getState()).toMatchObject({
      focusedPanelId: 'claude-config', navFace: 'home', panelTabHint: { id: 'claude-config', tab: 'mcp' },
    })
  })

  it.each(['a', 'a2'])('project already active (tab %s): opens at once and keeps that tab', (id) => {
    useSessions.setState({ activeTabId: id })
    openClaudeConfig({ face: 'project', cwd: '/work/a/', tab: 'skills' })
    expect(useSessions.getState().activeTabId).toBe(id)
    expect(useLayout.getState()).toMatchObject({
      focusedPanelId: 'memory', navFace: 'project', panelTabHint: { id: 'memory', tab: 'skills' },
    })
  })

  it('project not active: selects its tab and survives the terminal routing', async () => {
    const seen: (string | null)[] = []
    const unsub = useLayout.subscribe((s) => seen.push(s.focusedPanelId))
    openClaudeConfig({ face: 'project', cwd: '/work//b/', tab: 'settings' })
    await settle()
    unsub()
    expect(useSessions.getState().activeTabId).toBe('b')
    // The routing really ran, and ran first.
    expect(seen[0]).toBe('terminal')
    expect(useLayout.getState()).toMatchObject({
      focusedPanelId: 'memory', navFace: 'project', panelTabHint: { id: 'memory', tab: 'settings' },
    })
  })

  it.each(['/work/closed', ''])('project not open (%j): info toast, nothing changes', async (cwd) => {
    const layout = useLayout.getState()
    const sessions = useSessions.getState()
    openClaudeConfig({ face: 'project', cwd, tab: 'mcp' })
    await settle()
    const { toasts } = useToast.getState()
    expect(toasts).toHaveLength(1)
    expect(toasts[0].kind).toBe('info')
    expect(toasts[0].message).toMatch(/open the project first/i)
    expect(useLayout.getState()).toBe(layout)
    expect(useSessions.getState()).toBe(sessions)
  })
})
