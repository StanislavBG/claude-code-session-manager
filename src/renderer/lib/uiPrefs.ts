/**
 * Per-project UI state — `<cwd>/session-manager-operations/ui-prefs/prefs.json`.
 * Single-writer namespace `ui-prefs` (`src/main/lib/opsOwnership.cjs`'s OWNERS).
 * Mirrors `uiSettingsPrefs.ts`'s shared-file pattern (read-modify-write, writes
 * serialized so independent field-owners can't interleave and drop each
 * other's change) but keyed PER CWD instead of one machine-wide file — each
 * project gets its own file, so two projects can never collide on the same
 * field the way a single global `localStorage` key used to (PRD 1398:
 * `sm.scheduler.hiddenCompletedSlugs` hid one project's completed rows because another project happened to reuse
 * the same PRD slug).
 */
/** state/editor.ts — the Editor scene's STRUCTURAL session only (which paths
 *  are open, which is active, each path's view mode). Buffers/baselines/dirty
 *  are deliberately never persisted here — a stale unsaved edit silently
 *  reappearing after a restart is a data-integrity risk, not a convenience;
 *  every restored path is re-read from disk fresh instead. */
export interface EditorSessionPrefs {
  openFiles: string[]
  activeFilePath: string | null
  viewModeByPath: Record<string, string>
}

export interface UiPrefs {
  /** FileTree.tsx — expanded folder paths in the Files sidebar. */
  fileTreeExpanded?: string[]
  /** SchedulePanel.tsx — "Clear completed" hides (renderer-side only; queue.json is unchanged). */
  hiddenCompletedSlugs?: string[]
  /** SchedulePanel.tsx — the queue's status filter chip. */
  queueFilterStatus?: string
  /** epicsPrefs.ts — pinned-to-top Epic ids for this project (PRD 1399: an
   *  Epic belongs to exactly one project, so this moved off the global
   *  ~/.claude/session-manager/epics-prefs.json, which mixed every project's
   *  pins into one file). */
  epicPins?: Record<string, boolean>
  /** chatPrefs.ts — this project's chat Detail level override (the Detail menu
   *  is remembered per project); absent = follow the global default. */
  chatVerbosity?: string
  /** editor.ts — the Editor scene's open-files tab strip for this project. */
  editorSession?: EditorSessionPrefs
  /** NewEpicCard.tsx — Agent the human explicitly made this project's New Session default (lib/epicAgentDefault.ts); null/absent = plain claude. */
  defaultEpicAgent?: string | null
}

export function uiPrefsPath(cwd: string): string {
  return `${cwd.replace(/\/+$/, '')}/session-manager-operations/ui-prefs/prefs.json`
}

export async function readUiPrefs(cwd: string): Promise<UiPrefs> {
  if (!cwd || typeof window === 'undefined' || !window.api?.config?.readJson) return {}
  try {
    const r = await window.api.config.readJson(uiPrefsPath(cwd))
    if (r?.exists && r.data && typeof r.data === 'object') return r.data as UiPrefs
  } catch { /* diagnostic surface only */ }
  return {}
}

// One queue for ALL writes, not one per cwd: main maps a subfolder's prefs path
// to the project root's file, so two different cwds can read-modify-write the
// same file and the renderer cannot tell which ones do. Without the queue, an
// overlapping write could read before an earlier write lands, and
// `{ ...current, ...patch }` would drop the earlier write's field. Saves are
// rare and small, so projects waiting on each other costs nothing noticeable.
let writeQueue: Promise<void> = Promise.resolve()

export function writeUiPrefsPatch(cwd: string, patch: UiPrefs): Promise<void> {
  if (!cwd) return Promise.resolve()
  const run = writeQueue.then(async () => {
    if (typeof window === 'undefined' || !window.api?.config?.writeJson) return
    const current = await readUiPrefs(cwd)
    await window.api.config.writeJson(uiPrefsPath(cwd), { ...current, ...patch }, 'ui-prefs')
  })
  // Chain the queue through a swallowed copy so one write's rejection never
  // stalls the next caller's turn; `run` itself still rejects for its own caller.
  writeQueue = run.catch(() => {})
  return run
}
