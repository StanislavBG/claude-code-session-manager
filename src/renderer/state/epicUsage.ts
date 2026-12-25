import { create } from 'zustand'

/** `lastContext` = input + cache-read + cache-creation tokens of the newest
 *  API call (what the next turn re-reads), null when unknown; `calls` = API
 *  calls counted; `contextWindow` = the token window the CLI measures that
 *  context against, null when unknown. All optional: older payloads/tests may
 *  omit them. */
export type EpicUsage = {
  inputTokens: number
  outputTokens: number
  lastContext?: number | null
  calls?: number
  contextWindow?: number | null
}

/** Session ids per usageFor call. Must stay under the 500-id cap of
 *  `transcriptUsageFor` in src/main/ipcSchemas.cjs, which refuses a larger
 *  request whole. */
const USAGE_CHUNK_SIZE = 200

/**
 * Token-usage totals per Epic, fetched in batches from
 * `window.api.transcripts.usageFor(cwd, sessionIds)` — chunked calls per
 * distinct cwd among the given Epics, never per row. Keyed by Epic id (not
 * claudeSessionId) so it joins directly into EpicSnapshots alongside
 * sessions/chats/jobs/prds. An Epic whose transcript hasn't produced a usage
 * event yet is omitted from the map rather than stored as null, so callers'
 * `usage[epicId]` reads are a plain presence check. A failed call changes no
 * entry: the last known usage stays, and `fetch` resolves to the Epic ids
 * whose read failed, so a caller that reads once can try them again.
 */
interface EpicUsageState {
  usage: Record<string, EpicUsage>
  fetch: (epics: ReadonlyArray<{ id: string; cwd: string; claudeSessionId: string }>) => Promise<string[]>
}

export const useEpicUsage = create<EpicUsageState>((set, get) => ({
  usage: {},

  fetch: async (epics) => {
    if (epics.length === 0) return []
    const failed: string[] = []
    const byCwd = new Map<string, { id: string; claudeSessionId: string }[]>()
    for (const e of epics) {
      const list = byCwd.get(e.cwd) ?? []
      list.push({ id: e.id, claudeSessionId: e.claudeSessionId })
      byCwd.set(e.cwd, list)
    }

    const merge = (rows: { id: string; claudeSessionId: string }[], res: Record<string, EpicUsage | null>) => {
      // Read after the await, so overlapping fetches do not undo each other.
      const next = { ...get().usage }
      for (const row of rows) {
        const u = res[row.claudeSessionId]
        if (u) next[row.id] = u
        else delete next[row.id]
      }
      set({ usage: next })
    }

    await Promise.all(
      Array.from(byCwd.entries()).map(async ([cwd, rows]) => {
        // One after another: the main process opens a transcript per id.
        for (let i = 0; i < rows.length; i += USAGE_CHUNK_SIZE) {
          const chunk = rows.slice(i, i + USAGE_CHUNK_SIZE)
          try {
            merge(chunk, await window.api.transcripts.usageFor(cwd, chunk.map((r) => r.claudeSessionId)))
          } catch {
            // Best-effort: these sessions keep the usage they had.
            for (const r of chunk) failed.push(r.id)
          }
        }
      }),
    )
    return failed
  },
}))
