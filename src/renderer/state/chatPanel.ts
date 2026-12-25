import { create } from 'zustand'
import { isNarrowViewport } from '../lib/useNarrowViewport'

/**
 * The right-hand panel's state. File tabs, active tab and selected artifact are
 * kept per scope (a session id, or `project:<cwd>`), so they outlive the
 * provider; open and expanded are shared by every scope. In-memory island store.
 */

export interface ChatPanelItem {
  id: string
  label: string
  kind: 'image' | 'video' | 'doc'
  path: string
}

export interface ChatPanelScope {
  /** File tabs, oldest first. */
  items: ChatPanelItem[]
  /** null = nothing picked yet: the panel shows its first tab. */
  activeId: string | null
  /** `artifactKey` of the artifact open in the Artifacts tab. */
  selectedArtifact: string | null
}

export const ARTIFACTS_TAB = 'artifacts'
export const ACTIVITY_TAB = 'activity'
export const MAX_FILE_TABS = 12

export const EMPTY_PANEL_SCOPE: ChatPanelScope = { items: [], activeId: null, selectedArtifact: null }

interface ChatPanelStore {
  open: boolean
  expanded: boolean
  scopes: Record<string, ChatPanelScope>
  /** Playback position in seconds, by scope and then media URL. */
  mediaTimes: Record<string, Record<string, number>>
  /** Open the panel on a file tab, adding it if needed. */
  openItem: (scopeId: string, item: ChatPanelItem) => void
  /** Open the panel on a tab that already exists. */
  openTab: (scopeId: string, tabId: string) => void
  /** `fixedTabBefore`: where to go when the first file tab closes while active. */
  closeItem: (scopeId: string, id: string, fixedTabBefore: string | null) => void
  selectArtifact: (scopeId: string, key: string | null) => void
  setExpanded: (expanded: boolean) => void
  setMediaTime: (scopeId: string, src: string, seconds: number) => void
  /** The user picked a session or New Session: uncover it. Restores an expanded
   *  panel; below 1100px, where any open panel covers the session, closes it. */
  stepAside: () => void
  /** Hides the panel; every scope keeps its tabs. */
  close: () => void
}

/** Stored value or one shared constant, so the result is reference-stable. */
export const selectPanelScope = (scopeId: string) => (s: Pick<ChatPanelStore, 'scopes'>): ChatPanelScope =>
  s.scopes[scopeId] ?? EMPTY_PANEL_SCOPE

function patchScope(s: ChatPanelStore, scopeId: string, patch: Partial<ChatPanelScope>): Pick<ChatPanelStore, 'scopes'> {
  return { scopes: { ...s.scopes, [scopeId]: { ...selectPanelScope(scopeId)(s), ...patch } } }
}

function withItem({ items, activeId }: ChatPanelScope, item: ChatPanelItem): ChatPanelItem[] {
  if (items.some((i) => i.id === item.id)) return items
  if (items.length < MAX_FILE_TABS) return [...items, item]
  const drop = items.findIndex((i) => i.id !== activeId)
  return [...items.filter((_, i) => i !== drop), item]
}

export const useChatPanelStore = create<ChatPanelStore>((set) => ({
  open: false,
  expanded: false,
  scopes: {},
  mediaTimes: {},
  openItem: (scopeId, item) =>
    set((s) => ({
      open: true,
      ...patchScope(s, scopeId, { items: withItem(selectPanelScope(scopeId)(s), item), activeId: item.id }),
    })),
  openTab: (scopeId, tabId) => set((s) => ({ open: true, ...patchScope(s, scopeId, { activeId: tabId }) })),
  closeItem: (scopeId, id, fixedTabBefore) =>
    set((s) => {
      const { items, activeId } = selectPanelScope(scopeId)(s)
      const at = items.findIndex((i) => i.id === id)
      if (at < 0) return s
      return patchScope(s, scopeId, {
        items: items.filter((i) => i.id !== id),
        activeId: activeId === id ? items[at - 1]?.id ?? fixedTabBefore : activeId,
      })
    }),
  selectArtifact: (scopeId, key) => set((s) => patchScope(s, scopeId, { selectedArtifact: key })),
  setExpanded: (expanded) => set({ expanded }),
  setMediaTime: (scopeId, src, seconds) =>
    set((s) => ({ mediaTimes: { ...s.mediaTimes, [scopeId]: { ...s.mediaTimes[scopeId], [src]: seconds } } })),
  stepAside: () =>
    set((s) => {
      if (!s.open) return s
      if (isNarrowViewport()) return { open: false, expanded: false }
      return s.expanded ? { expanded: false } : s
    }),
  close: () => set({ open: false, expanded: false }),
}))
