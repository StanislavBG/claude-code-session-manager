/**
 * FileTree — VS Code-style file explorer scoped to the active tab's cwd.
 *
 * Features:
 *   - Lazy expand: children are fetched on first toggle, then cached on the node.
 *   - Hidden-file toggle (re-fetches the root + re-restores expanded subtrees so
 *     their children reflect the new filter).
 *   - Expansion persists per-cwd (the active project's ui-prefs/prefs.json) and
 *     is restored on return.
 *   - Fuzzy substring search filter against node names.
 *   - Per-row right-click context menu: rename / delete / new file / new folder
 *     / open externally / reveal in OS / copy path / send to chat.
 *   - Best-effort git status badges if `window.api.git?.fileStatus` exists; the
 *     call is wrapped so a missing IPC degrades silently.
 *   - Selection + reveal: a click selects its row; the `reveal` prop
 *     (ProjectsWorkspace's `reveal:<path>` hint, lib/revealInFileExplorer.ts)
 *     expands the folders down to a path, selects it and scrolls it into view.
 *
 * The component does not own the cwd selector — MainPane passes the active
 * terminal tab's cwd in. When the cwd changes, transient state (search, inline
 * rename) is reset and the persisted expansion for the new cwd is restored.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Z } from '../../lib/zLayers'
import type { FileEntry, GitFileStatusMap, GitFileStatusType } from '../../../preload/api'
import { extOf, IMAGE_EXTS } from '../../state/editor'
import { toast } from '../../state/toast'
import { copyText } from '../../lib/clipboard'
import { usePanelFocus, usePanelFocusRef } from '../../lib/panelFocus'
import { scrollWithin } from '../../lib/scrollWithin'
import { useConfigDirWatch } from '../../lib/useConfigDirWatch'
import { dirname, basename, segments, isUnder, join } from '../../lib/pathSep'
import { relativeSegments } from '../../lib/revealInFileExplorer'
import { readUiPrefs,writeUiPrefsPatch } from '../../lib/uiPrefs'
import { readUiSettingsPrefs, writeUiSettingsPrefs } from '../../lib/uiSettingsPrefs'

// Persist which folders are expanded, per-cwd, in the active project's own
// ui-prefs/prefs.json (session-manager-operations/ui-prefs/ — see its
// README) rather than a `sm.fileTree.expanded:${cwd}` localStorage key per
// cwd ever browsed, so browsing state survives navigating away from the
// Files sidebar and back (the component unmounts, and cwd changes wipe
// in-memory state) without growing one global key per project forever.
// Capped to avoid unbounded growth from deep one-off explorations.
async function loadExpanded(cwd: string): Promise<string[]> {
  const prefs = await readUiPrefs(cwd)
  return Array.isArray(prefs.fileTreeExpanded) ? prefs.fileTreeExpanded.filter((p) => typeof p === 'string') : []
}
function saveExpanded(cwd: string, set: Set<string>): Promise<void> {
  return writeUiPrefsPatch(cwd, { fileTreeExpanded: [...set].slice(0, 500) })
}
// Drop `path` and any descendant of it from the expanded set, so a deleted or
// renamed folder doesn't leave a dead entry that fires a doomed files.list on
// every project switch. Returns a new set only when something was removed.
// Persist the hidden-files toggle in the machine-wide ui-settings-prefs.json
// (lib/uiSettingsPrefs.ts) — it's a personal viewing preference, not per-cwd
// browsing state, so it deliberately does NOT live in the per-project
// ui-prefs file above. Falls back to `true` (the default) until hydration
// resolves or if it was never set.
export async function loadShowHidden(): Promise<boolean> {
  const prefs = await readUiSettingsPrefs()
  return typeof prefs.fileTreeShowHidden === 'boolean' ? prefs.fileTreeShowHidden : true
}
export function saveShowHidden(value: boolean) {
  writeUiSettingsPrefs({ fileTreeShowHidden: value }).catch(() => {})
}
export function pruneExpanded(set: Set<string>, path: string): Set<string> {
  let changed = false
  const next = new Set<string>()
  for (const p of set) {
    if (p === path || isUnder(p, path)) { changed = true; continue }
    next.add(p)
  }
  return changed ? next : set
}

interface FileTreeProps {
  cwd: string
  /** When the user picks a previewable file. */
  onPreviewFile?: (path: string) => void
  /** Pipe an @-mention to the active terminal. */
  onSendToChat?: (path: string) => void
  /** Active tab id — used to send "@path " via pty.write. */
  activeTabId?: string | null
  /**
   * Show `path` (inside `cwd`) once the tree has loaded: expand the folders
   * down to it, select it, scroll it into view. A new `token` repeats a reveal.
   */
  reveal?: FileTreeReveal | null
  /** Called with the reveal's token once it was handled — shown, or toasted as not found. */
  onRevealDone?: (token: number) => void
  /**
   * Called (before onRevealDone) when a reveal landed on a FILE — never for a
   * folder or a failed reveal — with the tree's own (real) path for it.
   */
  onRevealFile?: (path: string, token: number) => void
  /**
   * Browse only: no create / rename / delete (toolbar, context menu, inline
   * rename). Set for an unmerged Epic worktree root (ProjectsWorkspace).
   */
  readOnly?: boolean
}

export interface FileTreeReveal {
  path: string
  token: number
}

// Identifies which listing the root currently shows; a reveal waits until it
// matches the live cwd + hidden filter (see the reveal effect).
const rootKeyOf = (cwd: string, showHidden: boolean) => `${showHidden ? 1 : 0}:${cwd}`

interface TreeNode extends FileEntry {
  children?: TreeNode[]
  loading?: boolean
}

type GitStatusType = GitFileStatusType
type GitStatusMap = GitFileStatusMap

const GIT_BADGES: Record<GitStatusType, { color: string; label: string }> = {
  modified: { color: '#e2a93d', label: 'M' },
  added: { color: '#3fb950', label: 'A' },
  deleted: { color: '#f85149', label: 'D' },
  renamed: { color: '#a371f7', label: 'R' },
  untracked: { color: '#8b949e', label: 'U' },
  staged: { color: '#3fb950', label: 'S' },
  conflict: { color: '#f85149', label: '!' },
}

const PREVIEWABLE_TEXT_EXTS = new Set([
  'md', 'txt', 'json', 'jsonl', 'ndjson', 'js', 'jsx', 'ts', 'tsx', 'py', 'go', 'rs', 'rb',
  'c', 'cpp', 'h', 'hpp', 'java', 'sh', 'bash', 'css', 'scss', 'html', 'xml',
  'yaml', 'yml', 'toml', 'ini', 'conf', 'env', 'log', 'sql', 'gitignore', 'csv', 'tsv',
])

// Media extensions the Editor scene owns a dedicated pane for — kept in sync
// with editor.ts's IMAGE_EXTS/isPdf rather than a hand-maintained duplicate,
// so a file type EditorView can render in-app doesn't silently fall through
// to launching the OS's default viewer instead.
function isPreviewable(name: string): boolean {
  const ext = extOf(name)
  return PREVIEWABLE_TEXT_EXTS.has(ext) || IMAGE_EXTS.has(ext) || ext === 'pdf'
}

function getExtColor(name: string, isDir: boolean): string {
  if (isDir) return '#d97757'
  const ext = extOf(name)
  switch (ext) {
    case 'ts': case 'tsx': return '#3178c6'
    case 'js': case 'jsx': return '#f7df1e'
    case 'json': return '#cbcb41'
    case 'md': return '#8a93a0'
    case 'css': case 'scss': return '#cc6699'
    case 'py': return '#3776ab'
    case 'go': return '#00add8'
    case 'rs': return '#dea584'
    case 'sh': case 'bash': return '#89e051'
    case 'png': case 'jpg': case 'jpeg': case 'gif': case 'svg': return '#a4c639'
    default: return '#8a93a0'
  }
}

async function tryLoadGitStatus(cwd: string): Promise<GitStatusMap> {
  try {
    return await window.api.git.fileStatus(cwd)
  } catch {
    return {}
  }
}

const MAX_WATCHED_PATHS = 64
const WATCH_DEBOUNCE_MS = 250
const WATCH_OPTS = { depth: 0 } as const
// useConfigDirWatch echoes paths with doubled/trailing slashes collapsed.
function normalizeDir(p: string): string {
  const collapsed = p.replace(/\/{2,}/g, '/')
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : collapsed
}

interface ContextMenuState {
  x: number
  y: number
  node: TreeNode
}

export function FileTree({ cwd, onPreviewFile, onSendToChat, activeTabId, reveal, onRevealDone, onRevealFile, readOnly = false }: FileTreeProps) {
  const focusedRef = usePanelFocusRef()
  const focused = usePanelFocus()
  const [root, setRoot] = useState<TreeNode[]>([])
  // Live mirror of `root` for the reveal walk, which runs after async listings.
  const rootRef = useRef(root)
  rootRef.current = root
  // Selected row (click or reveal). Transient — cleared when cwd changes.
  const [selected, setSelected] = useState<string | null>(null)
  const selectedRowRef = useRef<HTMLDivElement | null>(null)
  // The tree's own scroll container — reveals scroll only this, never the layout frames.
  const listScrollRef = useRef<HTMLDivElement | null>(null)
  // Bumped by a reveal so the effect below scrolls the selected row into view.
  const [scrollRequest, setScrollRequest] = useState(0)
  // Reveal gate: `hydratedCwd` = cwd whose first listing + persisted expansion
  // landed; `rootKey` = rootKeyOf() of the listing the root shows.
  const [hydratedCwd, setHydratedCwd] = useState<string | null>(null)
  const [rootKey, setRootKey] = useState<string | null>(null)
  const handledRevealRef = useRef<number | null>(null)
  const [revealRetry, setRevealRetry] = useState(0)
  const onRevealDoneRef = useRef(onRevealDone)
  onRevealDoneRef.current = onRevealDone
  const onRevealFileRef = useRef(onRevealFile)
  onRevealFileRef.current = onRevealFile
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  // Live mirror of `expanded` so effects keyed on other deps (e.g. showHidden)
  // can read the current set without re-subscribing to every expand/collapse.
  const expandedRef = useRef(expanded)
  expandedRef.current = expanded
  // Guards the cwd-change effect's restored-expansion apply against a user
  // toggle that lands before the ui-prefs read resolves — same ordering
  // hazard as showHiddenUserSetRef above. Reset per cwd in that effect; set
  // by persistExpanded, the single point where the expanded set mutates.
  const expandedUserSetRef = useRef(false)
  const [search, setSearch] = useState('')
  // Starts at the default (true) and hydrates from the machine-wide
  // ui-settings-prefs.json below — loadShowHidden() is now an async IPC read,
  // so it can no longer seed useState's synchronous initializer. Guarded by
  // showHiddenUserSetRef against the same ordering hazard uiSettingsPrefs.ts's
  // owners hit under code review (a slow hydration read resolving AFTER the
  // user already toggled must not silently revert their click).
  const [showHidden, setShowHiddenState] = useState(true)
  const showHiddenUserSetRef = useRef(false)
  useEffect(() => {
    let cancelled = false
    loadShowHidden().then((v) => { if (!cancelled && !showHiddenUserSetRef.current) setShowHiddenState(v) })
    return () => { cancelled = true }
  }, [])
  const setShowHidden = useCallback((updater: boolean | ((prev: boolean) => boolean)) => {
    showHiddenUserSetRef.current = true
    setShowHiddenState((prev) => {
      const next = typeof updater === 'function' ? (updater as (prev: boolean) => boolean)(prev) : updater
      saveShowHidden(next)
      return next
    })
  }, [])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [gitStatus, setGitStatus] = useState<GitStatusMap>({})
  const [menu, setMenu] = useState<ContextMenuState | null>(null)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [createPrompt, setCreatePrompt] = useState<{ parent: string; kind: 'file' | 'folder' } | null>(null)
  const [createName, setCreateName] = useState('')
  const [deleteConfirm, setDeleteConfirm] = useState<TreeNode | null>(null)

  const renameInputRef = useRef<HTMLInputElement>(null)
  const createInputRef = useRef<HTMLInputElement>(null)

  // Monotonic load-request id. Every root load / subtree restore stamps the
  // request it belongs to and drops its writes if a newer load (a faster cwd
  // switch, a hidden-toggle) has superseded it — so a slow IPC for project A
  // can never clobber the tree after the user moved to project B.
  const loadReqRef = useRef(0)
  const loadRoot = useCallback(async () => {
    if (!cwd) return
    const req = ++loadReqRef.current
    setLoading(true)
    setError(null)
    const result = await window.api.files.list(cwd, showHidden)
    if (loadReqRef.current !== req) return
    if (!result.ok) {
      setError(result.error ?? 'failed to list')
      setRoot([])
    } else {
      setRoot(result.entries.map((e) => ({ ...e })))
    }
    setRootKey(rootKeyOf(cwd, showHidden))
    setLoading(false)
  }, [cwd, showHidden])

  // Re-fetch children for already-expanded folders. Shallow-first so a parent's
  // children exist before a grandchild attaches, but siblings AT THE SAME DEPTH
  // are fetched concurrently — O(maxDepth) IPC round-trips instead of O(N)
  // serial, which matters for the "return instantly to where you were" feature.
  // Returns the paths that no longer exist so the caller can prune dead entries.
  const restoreSubtrees = useCallback(async (paths: string[]): Promise<string[]> => {
    const req = loadReqRef.current
    const byDepth = new Map<number, string[]>()
    for (const p of paths) {
      const d = segments(p).length
      const bucket = byDepth.get(d)
      if (bucket) bucket.push(p); else byDepth.set(d, [p])
    }
    const dead: string[] = []
    for (const d of [...byDepth.keys()].sort((a, b) => a - b)) {
      const level = byDepth.get(d)!
      const results = await Promise.all(
        level.map(async (p) => ({ p, result: await window.api.files.list(p, showHidden) }))
      )
      if (loadReqRef.current !== req) return dead   // superseded by a newer load
      for (const { p, result } of results) {
        if (result.ok) setRoot((prev) => attachChildren(prev, p, result.entries.map((e) => ({ ...e })), expandedRef.current))
        else dead.push(p)
      }
    }
    return dead
  }, [showHidden])

  // Fresh root load, then re-open the persisted expanded folders (children
  // re-fetched) so you return to a project right where you were browsing.
  // Returns the paths that no longer exist for the caller to prune. Both the
  // load and the restore are loadReqRef-guarded, so a superseding cwd/hidden
  // change discards stale writes.
  const reloadAndRestore = useCallback(async (paths: string[]): Promise<string[]> => {
    await loadRoot()
    if (!paths.length) return []
    return restoreSubtrees(paths)
  }, [loadRoot, restoreSubtrees])

  // Load + RESTORE expansion when cwd changes. `cancelled` gates only the
  // non-root tail (dead-entry prune + git status); the tree writes themselves
  // are guarded by loadReqRef inside restoreSubtrees.
  useEffect(() => {
    setSearch('')
    setRenaming(null)
    setMenu(null)
    setCreatePrompt(null)
    setDeleteConfirm(null)
    setGitStatus({})
    setSelected(null)
    let cancelled = false
    expandedUserSetRef.current = false
    ;(async () => {
      // loadExpanded (an IPC read of the project's ui-prefs file) and loadRoot
      // run concurrently rather than serially, so the expansion-prefs round
      // trip doesn't delay the root listing from starting. restoreSubtrees is
      // only called once BOTH have resolved — it attaches children onto the
      // root nodes loadRoot's setRoot produced, so it must never race ahead
      // of that write.
      const [restored] = await Promise.all([loadExpanded(cwd), loadRoot()])
      if (cancelled) return
      // A user already toggled a folder (persistExpanded) while this read was
      // in flight — that choice wins over the now-stale disk snapshot.
      if (!expandedUserSetRef.current) {
        const initial = new Set(restored)
        expandedRef.current = initial
        setExpanded(initial)
      }
      setHydratedCwd(cwd)
      if (!restored.length) return
      const dead = await restoreSubtrees(restored)
      if (cancelled || !dead.length) return
      // Single pass: drop every persisted path that is dead or a descendant of
      // one, so a folder deleted while away leaves no ghost re-firing files.list.
      persistExpanded((prev) => {
        const next = new Set<string>()
        let changed = false
        for (const p of prev) {
          if (dead.some((d) => p === d || isUnder(p, d))) { changed = true; continue }
          next.add(p)
        }
        return changed ? next : prev
      })
    })()
    tryLoadGitStatus(cwd).then((s) => { if (!cancelled) setGitStatus(s) })
    return () => { cancelled = true }
    // cwd alone drives this effect. loadRoot/restoreSubtrees also close over
    // showHidden, so listing it would wrongly re-reset transient state on a
    // hidden toggle — the separate effect below owns that path.
  }, [cwd])

  // Re-load when the hidden toggle changes. Skip the initial mount (the cwd
  // effect already loaded), and re-restore expanded subtrees so their children
  // reflect the new hidden-filter instead of showing stale pre-toggle contents.
  // loadReqRef guards the writes, so no per-effect cancellation flag is needed.
  const hiddenMountRef = useRef(true)
  useEffect(() => {
    if (hiddenMountRef.current) { hiddenMountRef.current = false; return }
    void reloadAndRestore([...expandedRef.current])
    // showHidden alone drives this effect: reloadAndRestore reads the current
    // cwd/expansion at call time, and depending on `expanded` would reload on
    // every folder toggle. The cwd effect owns cwd changes.
  }, [showHidden])

  // Refresh git status every 5s while mounted AND focused — a backgrounded
  // file tree (dockview keeps every opened panel mounted) has no business
  // spawning a `git status` child process every 5s. Regaining focus refreshes
  // immediately rather than waiting a full interval.
  useEffect(() => {
    if (!cwd || !focused) return
    tryLoadGitStatus(cwd).then(setGitStatus)
    const id = window.setInterval(() => {
      tryLoadGitStatus(cwd).then(setGitStatus)
    }, 5000)
    return () => window.clearInterval(id)
  }, [cwd, focused])

  // Live refresh: watch the root plus each expanded folder NON-recursively
  // (depth 0) so a file written by the CLI, a terminal or another app shows up.
  // Never recursive — on the Home face the root is the user's home folder.
  // Capped: the root, then the most recently expanded folders (Set insertion
  // order is expansion order).
  const watchPaths = useMemo(() => {
    if (!cwd) return []
    const rest = [...expanded].filter((p) => p !== cwd)
    return [cwd, ...rest.slice(-(MAX_WATCHED_PATHS - 1))]
  }, [cwd, expanded])
  const capWarnedRef = useRef(false)
  useEffect(() => {
    if (!cwd || expanded.size + 1 <= MAX_WATCHED_PATHS || capWarnedRef.current) return
    capWarnedRef.current = true
    console.warn(`FileTree: watching only ${MAX_WATCHED_PATHS} of ${expanded.size + 1} folders (cap reached)`)
  }, [cwd, expanded])

  // Per-folder debounce timers + folders whose refresh was deferred because an
  // inline rename/create edit box was open.
  const watchTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  const pendingRefreshRef = useRef(new Set<string>())
  const editingRef = useRef(false)
  editingRef.current = renaming !== null || createPrompt !== null
  const runRefreshRef = useRef<(path: string) => void>(() => {})
  runRefreshRef.current = (path: string) => {
    if (path !== normalizeDir(cwd) && !expandedRef.current.has(path)) return  // collapsed since
    if (editingRef.current) { pendingRefreshRef.current.add(path); return }
    if (path === normalizeDir(cwd)) void reloadAndRestore([...expandedRef.current])
    else void refreshNode(path)
  }
  useConfigDirWatch(watchPaths, (changed) => {
    if (changed !== normalizeDir(cwd) && !expandedRef.current.has(changed)) return
    const timers = watchTimersRef.current
    const existing = timers.get(changed)
    if (existing) clearTimeout(existing)
    timers.set(changed, setTimeout(() => {
      timers.delete(changed)
      runRefreshRef.current(changed)
    }, WATCH_DEBOUNCE_MS))
  }, WATCH_OPTS)
  // Flush deferred refreshes once the edit box closes.
  useEffect(() => {
    if (renaming !== null || createPrompt !== null) return
    const pending = [...pendingRefreshRef.current]
    pendingRefreshRef.current.clear()
    for (const p of pending) runRefreshRef.current(p)
  }, [renaming, createPrompt])
  // Drop every pending timer on unmount and on cwd change.
  useEffect(() => {
    const timers = watchTimersRef.current
    const pending = pendingRefreshRef.current
    return () => {
      for (const t of timers.values()) clearTimeout(t)
      timers.clear()
      pending.clear()
    }
  }, [cwd])

  // Close context menu on outside click / escape.
  useEffect(() => {
    if (!menu) return
    const onDown = () => setMenu(null)
    const onKey = (e: KeyboardEvent) => {
      if (!focusedRef.current) return
      if (e.key === 'Escape') setMenu(null)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [menu])

  // Auto-focus rename input.
  useEffect(() => {
    if (renaming) setTimeout(() => renameInputRef.current?.select(), 30)
  }, [renaming])

  // Auto-focus create input.
  useEffect(() => {
    if (createPrompt) setTimeout(() => createInputRef.current?.focus(), 30)
  }, [createPrompt])

  // Single point where the expanded set mutates: apply the update, persist the
  // result, and sync the live mirror — so "expanded in memory" and "expanded on
  // disk" can never drift. `expandedRef.current` is the source of truth for the
  // previous set (kept current every render + updated here for back-to-back
  // calls), keeping the setExpanded updater a pure value, not a side effect.
  const persistExpanded = useCallback((updater: (prev: Set<string>) => Set<string>) => {
    const prev = expandedRef.current
    const next = updater(prev)
    if (next === prev) return
    expandedUserSetRef.current = true
    expandedRef.current = next
    setExpanded(next)
    // A read-only root (an unmerged worktree) is never written to — not even its ui-prefs.
    if (readOnly) return
    saveExpanded(cwd, next).catch(() => {
      // Only revert if nothing else has moved the set on since this call
      // (writeUiPrefsPatch runs all writes in one queue, so a later toggle's write can
      // settle and persist successfully before this one's failure is caught
      // here) — otherwise this stale failure would stomp that later,
      // already-persisted change.
      if (expandedRef.current !== next) return
      expandedRef.current = prev
      setExpanded(prev)
      toast.error("Couldn't save folder expansion — reverted.")
    })
  }, [cwd, readOnly])

  const toggleDir = useCallback(async (node: TreeNode) => {
    if (expanded.has(node.path)) {
      // Collapsing also drops descendants from the set — a closed folder's
      // children aren't visible, so persisting them as "expanded" would leave
      // ghost entries that re-fire a doomed files.list on every project return.
      persistExpanded((prev) => pruneExpanded(prev, node.path))
      return
    }
    persistExpanded((prev) => new Set(prev).add(node.path))
    if (node.children) return
    const result = await window.api.files.list(node.path, showHidden)
    if (!result.ok) return
    // Mutate the tree to attach children.
    setRoot((prev) => attachChildren(prev, node.path, result.entries.map((e) => ({ ...e })), expandedRef.current))
  }, [expanded, showHidden, persistExpanded])

  const refreshNode = useCallback(async (nodePath: string) => {
    if (nodePath === cwd) {
      await loadRoot()
      return
    }
    const result = await window.api.files.list(nodePath, showHidden)
    if (result.ok) {
      setRoot((prev) => attachChildren(prev, nodePath, result.entries.map((e) => ({ ...e })), expandedRef.current))
    }
  }, [cwd, loadRoot, showHidden])

  // Reveal `req.path` (`rel` = its segments below cwd): list the folders on
  // the way down, attach them, expand them (persisted like any expansion),
  // select the target and scroll to it.
  const revealInTree = useCallback(async (req: FileTreeReveal, rel: string[]) => {
    const done = () => onRevealDoneRef.current?.(req.token)
    if (!rel.length) { setSelected(null); done(); return } // cwd itself — the tree already shows it
    const loadReq = loadReqRef.current
    // Every folder on the way down is known up front, so list them concurrently.
    const dirs = rel.slice(0, -1).map((_, i) => join(cwd, ...rel.slice(0, i + 1)))
    const listings = await Promise.all(dirs.map((d) => window.api.files.list(d, showHidden)))
    if (loadReqRef.current !== loadReq) {
      // A newer root load replaced the tree mid-walk — run again once it settles.
      handledRevealRef.current = null
      setRevealRetry((n) => n + 1)
      return
    }
    // Walk by NAME, not joined path: main lists real paths (symlinks resolved),
    // so a node's path can differ from the joined one.
    let level: TreeNode[] = rootRef.current
    const opened: Array<{ path: string; children: TreeNode[] }> = []
    let target: TreeNode | null = null
    let failure = 'not found'
    for (let i = 0; i < rel.length; i++) {
      const node = level.find((n) => n.name === rel[i])
      if (!node) break
      if (i === rel.length - 1) { target = node; break }
      const listing = listings[i]
      if (!node.isDirectory) break
      if (!listing.ok) { failure = listing.error ?? 'could not list its folder'; break }
      const children: TreeNode[] = listing.entries.map((e) => ({ ...e }))
      opened.push({ path: node.path, children })
      level = children
    }
    if (!target) {
      toast.error(`Couldn't reveal ${req.path}: ${failure}`)
      done()
      return
    }
    const folders = opened.map((o) => o.path)
    persistExpanded((prev) => (folders.every((f) => prev.has(f)) ? prev : new Set([...prev, ...folders])))
    setRoot((prev) => opened.reduce((acc, o) => attachChildren(acc, o.path, o.children, expandedRef.current), prev))
    setSearch('') // the top-level filter could hide the revealed row
    setError(null) // a stale rename/create error hides the whole tree
    setSelected(target.path)
    setScrollRequest((n) => n + 1)
    if (!target.isDirectory) onRevealFileRef.current?.(target.path, req.token)
    done()
  }, [cwd, showHidden, persistExpanded])

  // Run a reveal once the tree is settled: this cwd's first listing and
  // persisted expansion have landed (earlier would attach to an empty tree or
  // clobber the restored expansion) and the root shows the live hidden filter.
  useEffect(() => {
    if (!reveal || handledRevealRef.current === reveal.token) return
    if (hydratedCwd !== cwd || rootKey !== rootKeyOf(cwd, showHidden) || loading) return
    const rel = relativeSegments(reveal.path, cwd)
    if (!rel) {
      handledRevealRef.current = reveal.token
      toast.error(`Couldn't reveal ${reveal.path}: it is outside ${cwd}`)
      onRevealDoneRef.current?.(reveal.token)
      return
    }
    if (rel.some((seg) => seg.startsWith('.'))) {
      // Under a hidden folder: show hidden files in this view — not saved as
      // the preference, and pinned so a late hydration read can't hide it
      // again. The re-listed tree re-runs this effect.
      showHiddenUserSetRef.current = true
      if (!showHidden) { setShowHiddenState(true); return }
    }
    handledRevealRef.current = reveal.token
    void revealInTree(reveal, rel)
  }, [reveal, hydratedCwd, rootKey, loading, cwd, showHidden, revealRetry, revealInTree])

  useEffect(() => {
    if (!scrollRequest) return
    const container = listScrollRef.current
    const row = selectedRowRef.current
    if (container && row) scrollWithin(container, row, { block: 'nearest' })
  }, [scrollRequest])

  const handleFileClick = useCallback((node: TreeNode) => {
    if (node.isDirectory) {
      toggleDir(node)
      return
    }
    if (isPreviewable(node.name) && onPreviewFile) {
      onPreviewFile(node.path)
    } else {
      window.api.shell.open({ as: 'openPath', path: node.path })
    }
  }, [toggleDir, onPreviewFile])

  const sendPathToChat = useCallback((nodePath: string) => {
    if (onSendToChat) {
      onSendToChat(nodePath)
      return
    }
    if (activeTabId) {
      // Convert absolute path to a relative one when possible, then "@path ".
      const rel = isUnder(nodePath, cwd) ? nodePath.slice(cwd.replace(/[\\/]+$/, '').length + 1) : nodePath
      window.api.pty.write({ tabId: activeTabId, data: `@${rel} ` })
    }
  }, [onSendToChat, activeTabId, cwd])

  const openContextMenu = useCallback((e: React.MouseEvent, node: TreeNode) => {
    e.preventDefault()
    e.stopPropagation()
    setMenu({ x: e.clientX, y: e.clientY, node })
  }, [])

  const startRename = (node: TreeNode) => {
    if (readOnly) return
    setRenaming(node.path)
    setRenameValue(node.name)
  }

  const commitRename = async () => {
    if (readOnly || !renaming) return
    const name = renameValue.trim()
    if (!name) { setRenaming(null); return }
    const result = await window.api.files.rename(renaming, name)
    setRenaming(null)
    if (result.ok) {
      const parent = dirname(renaming)
      persistExpanded((prev) => pruneExpanded(prev, renaming))
      await refreshNode(parent || cwd)
      tryLoadGitStatus(cwd).then(setGitStatus)
    } else {
      const msg = result.error ?? 'rename failed'
      setError(msg)
      toast.error(msg)
    }
  }

  const commitCreate = async () => {
    if (readOnly || !createPrompt) return
    const name = createName.trim()
    if (!name) { setCreatePrompt(null); setCreateName(''); return }
    const result = await window.api.files.create(createPrompt.parent, name, createPrompt.kind)
    setCreatePrompt(null)
    setCreateName('')
    if (result.ok) {
      await refreshNode(createPrompt.parent)
      if (createPrompt.kind === 'folder') {
        persistExpanded((prev) => new Set(prev).add(createPrompt.parent))
      }
    } else {
      const msg = result.error ?? 'create failed'
      setError(msg)
      toast.error(msg)
    }
  }

  const confirmDelete = async () => {
    if (readOnly || !deleteConfirm) return
    const result = await window.api.files.delete(deleteConfirm.path)
    const parent = dirname(deleteConfirm.path)
    setDeleteConfirm(null)
    if (result.ok) {
      persistExpanded((prev) => pruneExpanded(prev, deleteConfirm.path))
      await refreshNode(parent || cwd)
      tryLoadGitStatus(cwd).then(setGitStatus)
    } else {
      const msg = result.error ?? 'delete failed'
      setError(msg)
      toast.error(msg)
    }
  }

  // Search filter applies to top-level node names only — same as Unleashed.
  // O(n) where n = current root size.
  const filteredRoot = useMemo(() => {
    if (!search.trim()) return root
    const q = search.toLowerCase()
    return root.filter((n) => n.name.toLowerCase().includes(q))
  }, [root, search])

  const projectName = (cwd ? basename(cwd) : '') || 'project'

  return (
    <div className="w-full h-full flex flex-col bg-bg-elev text-fg">
      {/* Header */}
      <div className="p-3 border-b border-line shrink-0">
        <div className="flex items-center gap-2 mb-2 min-w-0">
          <FolderIcon size={14} className="shrink-0 text-accent" />
          <div className="flex-1 min-w-0">
            <p className="text-xs font-medium text-fg truncate">{projectName}</p>
            <p className="text-[10px] text-fg-faint truncate" title={cwd}>{cwd}</p>
          </div>
          <button
            onClick={loadRoot}
            className="p-1 rounded text-fg-faint hover:text-fg hover:bg-bg-hi transition-colors"
            title="Refresh"
            disabled={loading}
          >
            <RefreshIcon size={12} className={loading ? 'animate-spin' : ''} />
          </button>
        </div>
        <div className="relative">
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search files…"
            className="w-full px-2 py-1 text-xs bg-bg-hi border border-line rounded text-fg placeholder-fg-faint focus:outline-none focus:border-accent/40"
          />
        </div>
      </div>

      {/* Toolbar */}
      <div className="flex items-center gap-1 px-3 py-1.5 border-b border-line shrink-0">
        {!readOnly && (<>
        <button
          onClick={() => setCreatePrompt({ parent: cwd, kind: 'file' })}
          className="p-1.5 rounded text-fg-faint hover:text-fg hover:bg-bg-hi transition-colors"
          title="New file"
        >
          <FilePlusIcon size={12} />
        </button>
        <button
          onClick={() => setCreatePrompt({ parent: cwd, kind: 'folder' })}
          className="p-1.5 rounded text-fg-faint hover:text-fg hover:bg-bg-hi transition-colors"
          title="New folder"
        >
          <FolderPlusIcon size={12} />
        </button>
        </>)}
        <div className="flex-1" />
        <button
          onClick={() => setShowHidden((v) => !v)}
          className={`p-1.5 rounded transition-colors ${showHidden ? 'text-accent' : 'text-fg-faint hover:text-fg'} hover:bg-bg-hi`}
          title={showHidden ? 'Hide hidden files' : 'Show hidden files'}
        >
          {showHidden ? <EyeIcon size={12} /> : <EyeOffIcon size={12} />}
        </button>
      </div>

      {/* Tree */}
      <div ref={listScrollRef} className="flex-1 overflow-y-auto py-1">
        {error && (
          <div className="px-3 py-2 text-[11px] text-red-400">{error}</div>
        )}
        {!error && filteredRoot.length === 0 && !loading && (
          <div className="p-4 text-center text-[11px] text-fg-faint">
            {search ? 'no matches' : 'empty folder'}
          </div>
        )}
        {!error && (
          <Rows
            nodes={filteredRoot}
            depth={0}
            expanded={expanded}
            gitStatus={gitStatus}
            renaming={renaming}
            selected={selected}
            selectedRowRef={selectedRowRef}
            onSelect={setSelected}
            renameValue={renameValue}
            renameInputRef={renameInputRef}
            onRenameChange={setRenameValue}
            onRenameCommit={commitRename}
            onRenameCancel={() => setRenaming(null)}
            onToggleDir={toggleDir}
            onFileClick={handleFileClick}
            onSendToChat={sendPathToChat}
            onContextMenu={openContextMenu}
          />
        )}
      </div>

      {/* Footer hint */}
      <div className="px-3 py-1.5 border-t border-line text-[10px] text-fg-faint shrink-0">
        Click to preview · Double-click external · Right-click for more
      </div>

      {/* Context menu */}
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          node={menu.node}
          readOnly={readOnly}
          onClose={() => setMenu(null)}
          onRename={() => { startRename(menu.node); setMenu(null) }}
          onDelete={() => { setDeleteConfirm(menu.node); setMenu(null) }}
          onNewFile={() => { setCreatePrompt({ parent: menu.node.path, kind: 'file' }); setMenu(null) }}
          onNewFolder={() => { setCreatePrompt({ parent: menu.node.path, kind: 'folder' }); setMenu(null) }}
          onOpenExternal={() => { window.api.shell.open({ as: 'openPath', path: menu.node.path }); setMenu(null) }}
          onShowInFinder={() => { window.api.shell.open({ as: 'revealPath', path: menu.node.path }); setMenu(null) }}
          onCopyPath={() => {
            const p = menu.node.path
            void copyText(p).then((ok) => { if (!ok) toast.error(`Couldn't copy path`) })
            setMenu(null)
          }}
          onSendToChat={() => { sendPathToChat(menu.node.path); setMenu(null) }}
        />
      )}

      {/* Create prompt */}
      {createPrompt && !readOnly && (
        <Modal
          title={`New ${createPrompt.kind}`}
          subtitle={`in ${displayName(createPrompt.parent)}`}
          onCancel={() => { setCreatePrompt(null); setCreateName('') }}
          onConfirm={commitCreate}
          confirmLabel="Create"
          confirmDisabled={!createName.trim()}
        >
          <input
            ref={createInputRef}
            value={createName}
            onChange={(e) => setCreateName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitCreate()
              if (e.key === 'Escape') { setCreatePrompt(null); setCreateName('') }
            }}
            placeholder={createPrompt.kind === 'file' ? 'filename.txt' : 'folder-name'}
            className="w-full px-3 py-2 rounded bg-bg-hi border border-line text-fg text-sm placeholder-fg-faint focus:outline-none focus:border-accent/50"
          />
        </Modal>
      )}

      {/* Delete confirm */}
      {deleteConfirm && !readOnly && (
        <Modal
          title={`Delete ${deleteConfirm.isDirectory ? 'folder' : 'file'}`}
          subtitle={null}
          onCancel={() => setDeleteConfirm(null)}
          onConfirm={confirmDelete}
          confirmLabel="Delete"
          danger
        >
          <p className="text-sm text-fg-dim">
            Move <span className="text-fg font-medium">"{deleteConfirm.name}"</span> to the trash?
            {deleteConfirm.isDirectory && (
              <span className="block text-xs text-fg-faint mt-1">
                All contents will be moved with it.
              </span>
            )}
          </p>
        </Modal>
      )}
    </div>
  )
}

// -------------------------------------------------------------------------
// Tree rows
// -------------------------------------------------------------------------

interface RowsProps {
  nodes: TreeNode[]
  depth: number
  expanded: Set<string>
  gitStatus: GitStatusMap
  renaming: string | null
  selected: string | null
  selectedRowRef: React.MutableRefObject<HTMLDivElement | null>
  onSelect: (path: string) => void
  renameValue: string
  renameInputRef: React.RefObject<HTMLInputElement>
  onRenameChange: (v: string) => void
  onRenameCommit: () => void
  onRenameCancel: () => void
  onToggleDir: (node: TreeNode) => void
  onFileClick: (node: TreeNode) => void
  onSendToChat: (path: string) => void
  onContextMenu: (e: React.MouseEvent, node: TreeNode) => void
}

function Rows(props: RowsProps): React.ReactElement {
  const { nodes, depth, expanded, gitStatus, renaming, selected, onContextMenu } = props
  return (
    <>
      {nodes.map((node) => {
        const isExpanded = expanded.has(node.path)
        const isRenaming = renaming === node.path
        const isSelected = selected === node.path
        const status = gitStatus[node.path]
        const color = getExtColor(node.name, node.isDirectory)
        return (
          <div key={node.path}>
            <div
              ref={isSelected ? props.selectedRowRef : undefined}
              data-path={node.path}
              data-selected={isSelected ? 'true' : undefined}
              className={`group flex items-center gap-1.5 py-0.5 pr-2 cursor-pointer transition-colors hover:bg-bg-hi ${isSelected ? 'bg-accent/15' : ''}`}
              style={{ paddingLeft: `${8 + depth * 14}px` }}
              onClick={() => {
                if (isRenaming) return
                props.onSelect(node.path)
                if (node.isDirectory) props.onToggleDir(node)
                else props.onFileClick(node)
              }}
              onDoubleClick={() => {
                if (!node.isDirectory) window.api.shell.open({ as: 'openPath', path: node.path })
              }}
              onContextMenu={(e) => onContextMenu(e, node)}
            >
              {node.isDirectory ? (
                <ChevronIcon
                  size={10}
                  className={`shrink-0 text-fg-faint transition-transform ${isExpanded ? 'rotate-90' : ''}`}
                />
              ) : (
                <span className="w-[10px] shrink-0" />
              )}
              {node.isDirectory ? (
                isExpanded ? <FolderOpenIcon size={12} color={color} /> : <FolderIcon size={12} color={color} />
              ) : (
                <FileIcon size={12} color={color} />
              )}
              {isRenaming ? (
                <input
                  ref={props.renameInputRef}
                  value={props.renameValue}
                  onChange={(e) => props.onRenameChange(e.target.value)}
                  onClick={(e) => e.stopPropagation()}
                  onBlur={props.onRenameCommit}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') props.onRenameCommit()
                    if (e.key === 'Escape') props.onRenameCancel()
                  }}
                  className="flex-1 min-w-0 px-1 py-0 text-xs bg-bg border border-accent/40 rounded text-fg focus:outline-none"
                />
              ) : (
                <span
                  className={`flex-1 truncate text-xs ${node.name.startsWith('.') ? 'text-fg-faint' : 'text-fg-dim'}`}
                >
                  {node.name}
                </span>
              )}
              {status && (
                <span
                  className="shrink-0 text-[9px] font-bold px-1 rounded"
                  style={{ color: GIT_BADGES[status].color, backgroundColor: `${GIT_BADGES[status].color}20` }}
                  title={status}
                >
                  {GIT_BADGES[status].label}
                </span>
              )}
              {!node.isDirectory && (
                <button
                  onClick={(e) => { e.stopPropagation(); props.onSendToChat(node.path) }}
                  title="Send @path to active terminal"
                  className="opacity-0 group-hover:opacity-100 p-0.5 rounded text-fg-faint hover:text-accent hover:bg-bg transition-all shrink-0"
                >
                  <SendIcon size={10} />
                </button>
              )}
            </div>
            {node.isDirectory && isExpanded && node.children && (
              <Rows {...props} nodes={node.children} depth={depth + 1} />
            )}
          </div>
        )
      })}
    </>
  )
}

// -------------------------------------------------------------------------
// Context menu
// -------------------------------------------------------------------------

interface ContextMenuProps {
  x: number
  y: number
  node: TreeNode
  /** Hide every mutating action (rename / new / delete). */
  readOnly?: boolean
  onClose: () => void
  onRename: () => void
  onDelete: () => void
  onNewFile: () => void
  onNewFolder: () => void
  onOpenExternal: () => void
  onShowInFinder: () => void
  onCopyPath: () => void
  onSendToChat: () => void
}

function ContextMenu(props: ContextMenuProps) {
  const { x, y, node } = props
  return (
    <div
      onMouseDown={(e) => e.stopPropagation()}
      className={`fixed ${Z.contextMenu} w-56 rounded-lg border border-line bg-bg-elev shadow-xl text-xs py-1`}
      style={{ left: x, top: y }}
    >
      {!node.isDirectory && (
        <MenuItem label="Send to chat" onClick={props.onSendToChat} />
      )}
      <MenuItem label="Open in default app" onClick={props.onOpenExternal} />
      <MenuItem label="Reveal in OS" onClick={props.onShowInFinder} />
      <Divider />
      <MenuItem label="Copy path" onClick={props.onCopyPath} />
      {!props.readOnly && (
        <>
          <MenuItem label="Rename" onClick={props.onRename} />
          {node.isDirectory && (
            <>
              <Divider />
              <MenuItem label="New file" onClick={props.onNewFile} />
              <MenuItem label="New folder" onClick={props.onNewFolder} />
            </>
          )}
          <Divider />
          <MenuItem label="Delete" onClick={props.onDelete} danger />
        </>
      )}
    </div>
  )
}

function MenuItem({ label, onClick, danger }: { label: string; onClick: () => void; danger?: boolean }) {
  return (
    <button
      onClick={onClick}
      className={`w-full text-left px-3 py-1.5 hover:bg-bg-hi transition-colors ${danger ? 'text-red-400' : 'text-fg-dim hover:text-fg'}`}
    >
      {label}
    </button>
  )
}

function Divider() {
  return <div className="my-1 border-t border-line" />
}

// -------------------------------------------------------------------------
// Modal
// -------------------------------------------------------------------------

interface ModalProps {
  title: string
  subtitle?: string | null
  onCancel: () => void
  onConfirm: () => void
  confirmLabel?: string
  confirmDisabled?: boolean
  danger?: boolean
  children: React.ReactNode
}

function Modal(props: ModalProps) {
  return (
    <div
      className={`fixed inset-0 ${Z.contextMenuDialog} flex items-center justify-center bg-black/60`}
      onMouseDown={(e) => { if (e.target === e.currentTarget) props.onCancel() }}
    >
      <div className="w-96 rounded-lg border border-line bg-bg-elev p-4 shadow-2xl">
        <h3 className="text-sm font-medium text-fg mb-1">{props.title}</h3>
        {props.subtitle && (
          <p className="text-[11px] text-fg-faint mb-3 truncate">{props.subtitle}</p>
        )}
        <div className="mb-4">{props.children}</div>
        <div className="flex justify-end gap-2">
          <button
            onClick={props.onCancel}
            className="px-3 py-1 text-xs text-fg-dim hover:text-fg border border-line rounded transition-colors"
          >
            Cancel
          </button>
          <button
            onClick={props.onConfirm}
            disabled={!!props.confirmDisabled}
            className={`px-3 py-1 text-xs text-white rounded transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${props.danger ? 'bg-red-600 hover:bg-red-500' : 'bg-accent hover:bg-accent/90'}`}
          >
            {props.confirmLabel ?? 'OK'}
          </button>
        </div>
      </div>
    </div>
  )
}

// -------------------------------------------------------------------------
// Helpers
// -------------------------------------------------------------------------

export function displayName(p: string): string {
  return basename(p)
}

/**
 * Immutable tree update: returns a new node array with `children` attached at
 * `targetPath`. A child folder still in `expanded` keeps its loaded subtree, so
 * re-listing a parent (watcher refresh, a restore landing after a reveal)
 * never empties an open subfolder; collapsed ones re-list on their next expand.
 */
function attachChildren(nodes: TreeNode[], targetPath: string, children: TreeNode[], expanded: ReadonlySet<string>): TreeNode[] {
  return nodes.map((n) => {
    if (n.path === targetPath) return { ...n, children: keepOpenSubtrees(n.children, children, expanded) }
    if (n.children) return { ...n, children: attachChildren(n.children, targetPath, children, expanded) }
    return n
  })
}

function keepOpenSubtrees(prev: TreeNode[] | undefined, next: TreeNode[], expanded: ReadonlySet<string>): TreeNode[] {
  const loaded = new Map<string, TreeNode[]>()
  for (const c of prev ?? []) if (c.children && expanded.has(c.path)) loaded.set(c.path, c.children)
  if (!loaded.size) return next
  return next.map((c) => {
    const kept = c.isDirectory ? loaded.get(c.path) : undefined
    return kept ? { ...c, children: kept } : c
  })
}

// -------------------------------------------------------------------------
// Inline SVG icons (matches Header's pattern — no new dependency)
// -------------------------------------------------------------------------

function Svg({ size, children, className, color }: { size: number; children: React.ReactNode; className?: string; color?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={color || 'currentColor'}
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      {children}
    </svg>
  )
}

function FolderIcon({ size, className, color }: { size: number; className?: string; color?: string }) {
  return (
    <Svg size={size} className={className} color={color}>
      <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
    </Svg>
  )
}
function FolderOpenIcon({ size, className, color }: { size: number; className?: string; color?: string }) {
  return (
    <Svg size={size} className={className} color={color}>
      <path d="M6 14l1.45-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.55 6a2 2 0 0 1-1.94 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.93a2 2 0 0 1 1.66.9l.82 1.2a2 2 0 0 0 1.66.9H18a2 2 0 0 1 2 2v2" />
    </Svg>
  )
}
function FileIcon({ size, className, color }: { size: number; className?: string; color?: string }) {
  return (
    <Svg size={size} className={className} color={color}>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14 2 14 8 20 8" />
    </Svg>
  )
}
function ChevronIcon({ size, className }: { size: number; className?: string }) {
  return (
    <Svg size={size} className={className}>
      <polyline points="9 18 15 12 9 6" />
    </Svg>
  )
}
function RefreshIcon({ size, className }: { size: number; className?: string }) {
  return (
    <Svg size={size} className={className}>
      <polyline points="23 4 23 10 17 10" />
      <polyline points="1 20 1 14 7 14" />
      <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
    </Svg>
  )
}
function FilePlusIcon({ size, className }: { size: number; className?: string }) {
  return (
    <Svg size={size} className={className}>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14 2 14 8 20 8" />
      <line x1="12" y1="18" x2="12" y2="12" />
      <line x1="9" y1="15" x2="15" y2="15" />
    </Svg>
  )
}
function FolderPlusIcon({ size, className }: { size: number; className?: string }) {
  return (
    <Svg size={size} className={className}>
      <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
      <line x1="12" y1="11" x2="12" y2="17" />
      <line x1="9" y1="14" x2="15" y2="14" />
    </Svg>
  )
}
function EyeIcon({ size, className }: { size: number; className?: string }) {
  return (
    <Svg size={size} className={className}>
      <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
      <circle cx="12" cy="12" r="3" />
    </Svg>
  )
}
function EyeOffIcon({ size, className }: { size: number; className?: string }) {
  return (
    <Svg size={size} className={className}>
      <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24" />
      <line x1="1" y1="1" x2="23" y2="23" />
    </Svg>
  )
}
function SendIcon({ size, className }: { size: number; className?: string }) {
  return (
    <Svg size={size} className={className}>
      <line x1="22" y1="2" x2="11" y2="13" />
      <polygon points="22 2 15 22 11 13 2 9 22 2" />
    </Svg>
  )
}
