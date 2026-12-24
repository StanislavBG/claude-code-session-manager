import { useCallback, useEffect, useSyncExternalStore } from 'react'
import type { ArtifactEntry } from '../../preload/api'
import { toast } from '../state/toast'

/**
 * A project's Artifacts store (window.api.artifacts.list →
 * lib/epic/artifactIpc.cjs): path + grouping helpers, and one shared,
 * ref-counted read per cwd for every surface that lists artifacts.
 */

const POLL_MS = 5000
const OPS_ARTIFACTS = 'session-manager-operations/artifacts'

/** `<cwd>/session-manager-operations/artifacts` — the store folder. */
export function artifactsDir(cwd: string): string {
  return `${cwd.replace(/\/+$/, '')}/${OPS_ARTIFACTS}`
}

/** Absolute path of one stored artifact: `<store>/<ownerId>/<name>`. */
export function artifactPath(cwd: string, a: Pick<ArtifactEntry, 'ownerId' | 'name'>): string {
  return `${artifactsDir(cwd)}/${a.ownerId}/${a.name}`
}

/**
 * The reverse of `artifactPath` for a project-relative path: its owner (an Epic
 * id, or `_tasks/<id>`) and file name. Null when it isn't a file in the store.
 */
export function parseArtifactPath(relPath: string): Pick<ArtifactEntry, 'ownerId' | 'name'> | null {
  if (!relPath.startsWith(`${OPS_ARTIFACTS}/`)) return null
  const parts = relPath.slice(OPS_ARTIFACTS.length + 1).split('/')
  if (parts.length !== (parts[0] === '_tasks' ? 3 : 2)) return null
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return null
  const name = parts[parts.length - 1]
  return { ownerId: parts.slice(0, -1).join('/'), name }
}

function createdMs(a: ArtifactEntry): number {
  const v = a.createdAt ? Date.parse(a.createdAt) : NaN
  return Number.isFinite(v) ? v : 0
}

function groupLabel(a: ArtifactEntry): string {
  if (a.epicTitle) return a.epicTitle
  if (a.ownerId.startsWith('_tasks/')) return `Task ${a.ownerId.slice('_tasks/'.length)}`
  return a.ownerId
}

export interface ArtifactGroup { ownerId: string; label: string; rows: ArtifactEntry[] }

/** Groups by owner; groups ordered by their newest artifact, rows newest first. */
export function groupArtifacts(list: ArtifactEntry[]): ArtifactGroup[] {
  const sorted = [...list].sort((a, b) => createdMs(b) - createdMs(a))
  const byOwner = new Map<string, ArtifactGroup>()
  for (const a of sorted) {
    let g = byOwner.get(a.ownerId)
    if (!g) { g = { ownerId: a.ownerId, label: groupLabel(a), rows: [] }; byOwner.set(a.ownerId, g) }
    g.rows.push(a)
  }
  return [...byOwner.values()]
}

export interface ArtifactsState {
  artifacts: ArtifactEntry[]
  /** True once the first read for this cwd settled (success or failure). */
  loaded: boolean
  /** The last read's failure; null after a success. */
  error: string | null
}

const NO_ROWS: ArtifactEntry[] = []
const LOADING: ArtifactsState = { artifacts: NO_ROWS, loaded: false, error: null }
const IDLE: ArtifactsState = { artifacts: NO_ROWS, loaded: true, error: null }

/** One cwd's shared state; it lives only while the cwd has subscribers. */
interface Entry {
  cwd: string
  state: ArtifactsState
  /** Serialized `state.artifacts`, to spot an unchanged answer. */
  rowsKey: string
  subscribers: Set<() => void>
  liveCount: number
  timer: ReturnType<typeof setInterval> | null
  inflight: boolean
  /** One more read is owed once the in-flight one settles. */
  queued: boolean
  /** refresh() callers waiting for a read that starts after their call. */
  pending: Array<() => void>
  onFocus: () => void
  onVisible: () => void
}

const entries = new Map<string, Entry>()

async function fetchRows(cwd: string): Promise<ArtifactEntry[]> {
  const r = await window.api.artifacts.list({ cwd })
  if (!r.ok) throw new Error(r.error || 'unknown error')
  return Array.isArray(r.artifacts) ? r.artifacts : []
}

function publish(e: Entry, next: ArtifactsState): void {
  const cur = e.state
  if (cur.artifacts === next.artifacts && cur.loaded === next.loaded && cur.error === next.error) return
  e.state = next
  for (const notify of [...e.subscribers]) notify()
}

async function read(e: Entry): Promise<void> {
  const mine = e.pending
  e.pending = []
  try {
    await readOnce(e)
  } finally {
    for (const done of mine) done()
  }
}

async function readOnce(e: Entry): Promise<void> {
  e.inflight = true
  let next: ArtifactsState
  let rowsKey = e.rowsKey
  try {
    const rows = await fetchRows(e.cwd)
    rowsKey = JSON.stringify(rows)
    next = { artifacts: rowsKey === e.rowsKey ? e.state.artifacts : rows, loaded: true, error: null }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    next = { artifacts: e.state.artifacts, loaded: true, error }
  }
  e.inflight = false
  if (entries.get(e.cwd) !== e) return // everyone left while it was running
  // One toast per failure streak, not one every 5 s.
  if (next.error !== null && e.state.error === null) toast.error(`Couldn't list artifacts: ${next.error}`)
  e.rowsKey = rowsKey
  if (e.queued) {
    e.queued = false
    void read(e)
  }
  publish(e, next)
}

/** Guarantees an answer read after this call: joins no read already in flight. */
function requestRead(e: Entry): void {
  if (e.inflight) e.queued = true
  else void read(e)
}

/** A poll beat: skipped while hidden or while a read is still running. */
function tick(e: Entry): void {
  if (document.visibilityState === 'visible' && !e.inflight) void read(e)
}

function subscribe(cwd: string, notify: () => void): () => void {
  let e = entries.get(cwd)
  if (!e) {
    const created: Entry = {
      cwd,
      state: LOADING,
      rowsKey: '[]',
      subscribers: new Set(),
      liveCount: 0,
      timer: null,
      inflight: false,
      queued: false,
      pending: [],
      onFocus: () => requestRead(created),
      onVisible: () => { if (created.liveCount > 0) tick(created) },
    }
    e = created
    entries.set(cwd, e)
    window.addEventListener('focus', e.onFocus)
    document.addEventListener('visibilitychange', e.onVisible)
  }
  const entry = e
  entry.subscribers.add(notify)
  requestRead(entry)
  return () => {
    entry.subscribers.delete(notify)
    if (entry.subscribers.size > 0) return
    entries.delete(cwd)
    stopTimer(entry)
    for (const done of entry.pending.splice(0)) done()
    window.removeEventListener('focus', entry.onFocus)
    document.removeEventListener('visibilitychange', entry.onVisible)
  }
}

function stopTimer(e: Entry): void {
  if (e.timer) clearInterval(e.timer)
  e.timer = null
}

function goLive(e: Entry): () => void {
  e.liveCount += 1
  if (!e.timer) {
    e.timer = setInterval(() => tick(e), POLL_MS)
    tick(e) // a no-op on mount, where the subscribe read is already running
  }
  return () => {
    e.liveCount -= 1
    if (e.liveCount === 0) stopTimer(e)
  }
}

/**
 * The artifacts of `cwd`, shared by every mount for that cwd: one timer, one
 * read in flight. `live` polls every 5 s while the document is visible;
 * otherwise it reads on mount, on window focus and on `refresh()`. An unchanged
 * answer keeps the same array, so nothing re-renders.
 */
export function useArtifacts(
  cwd: string | null,
  { live }: { live: boolean },
): ArtifactsState & { refresh: (onSettled?: () => void) => void } {
  const key = cwd && window.api?.artifacts ? cwd : null

  const state = useSyncExternalStore(
    useCallback((notify: () => void) => (key ? subscribe(key, notify) : () => {}), [key]),
    () => (key ? entries.get(key)?.state ?? LOADING : IDLE),
  )

  // Declared after the subscription, so the entry already exists here.
  useEffect(() => {
    const e = key && live ? entries.get(key) : undefined
    return e ? goLive(e) : undefined
  }, [key, live])

  /** `onSettled` runs once a read started after this call has settled. */
  const refresh = useCallback((onSettled?: () => void) => {
    const e = key ? entries.get(key) : undefined
    if (!e) { onSettled?.(); return }
    if (onSettled) e.pending.push(onSettled)
    requestRead(e)
  }, [key])

  return { ...state, refresh }
}
