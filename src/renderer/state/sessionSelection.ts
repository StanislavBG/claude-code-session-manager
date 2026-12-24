import { create } from 'zustand'

/**
 * Per-project (cwd) session selection + New Session card visibility.
 * In-memory island store; a missing entry means null / false.
 */
interface SessionSelectionState {
  selectedByCwd: Record<string, string | null>
  newOpenByCwd: Record<string, boolean>
  select: (cwd: string, id: string | null) => void
  openNew: (cwd: string) => void
  closeNew: (cwd: string) => void
}

export const useSessionSelection = create<SessionSelectionState>((set) => ({
  selectedByCwd: {},
  newOpenByCwd: {},
  select: (cwd, id) =>
    set((s) => {
      const sel = s.selectedByCwd[cwd] ?? null
      const open = s.newOpenByCwd[cwd] ?? false
      const closeCard = id !== null && open
      if (sel === id && !closeCard) return s
      return {
        selectedByCwd: { ...s.selectedByCwd, [cwd]: id },
        newOpenByCwd: id !== null ? { ...s.newOpenByCwd, [cwd]: false } : s.newOpenByCwd,
      }
    }),
  openNew: (cwd) =>
    set((s) => {
      if ((s.selectedByCwd[cwd] ?? null) === null && (s.newOpenByCwd[cwd] ?? false)) return s
      return {
        selectedByCwd: { ...s.selectedByCwd, [cwd]: null },
        newOpenByCwd: { ...s.newOpenByCwd, [cwd]: true },
      }
    }),
  closeNew: (cwd) =>
    set((s) => {
      if (!(s.newOpenByCwd[cwd] ?? false)) return s
      return { newOpenByCwd: { ...s.newOpenByCwd, [cwd]: false } }
    }),
}))
