import { create } from 'zustand'

/**
 * The owner's comments on MD network fix-list rows, keyed by project cwd, then finding id
 * (`MdFixRow.id`). They live here, not in component state, so a comment survives switching
 * tools and tabs and never shows in another project.
 *
 * - In memory only: never persisted.
 * - An island: never subscribes to or reads another store.
 *
 * CALLERS: select the raw slice (`s.notes[cwd]`) and default it OUTSIDE the selector with a
 * module constant; a fresh object from a selector re-renders forever.
 */
interface MdFixNotesState {
  notes: Record<string, Record<string, string>>
  setNote: (cwd: string, id: string, text: string) => void
}

export const useMdFixNotes = create<MdFixNotesState>((set) => ({
  notes: {},
  setNote: (cwd, id, text) => set((s) => ({ notes: { ...s.notes, [cwd]: { ...s.notes[cwd], [id]: text } } })),
}))
