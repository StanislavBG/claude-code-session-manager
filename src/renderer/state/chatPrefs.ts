import { create } from 'zustand'
import { CHAT_VERBOSITY_DEFAULT, isChatVerbosity, type ChatVerbosity } from '../lib/chatVerbosity'
import { readUiPrefs, writeUiPrefsPatch } from '../lib/uiPrefs'
import { toast } from './toast'
import { appSettingsFile } from '../lib/appSettingsFile'

/**
 * Persisted chat-feed display prefs. Follows the `epicsPrefs.ts` pattern:
 * zustand store + tmp+rename JSON via `appSettingsFile`, hydrated
 * once on mount.
 *
 * Two tiers: a global machine-wide default (how you like to read chat in
 * general, in the file below) and a sparse per-PROJECT override picked in the
 * chat's Detail menu ("Remembered per project"). The override lives in the
 * project's own `ui-prefs/prefs.json` (`chatVerbosity`); `perProject` maps
 * cwd → level for every project hydrated this session. A project set back to
 * the global level drops its override, so it follows the default again.
 */
interface PersistedChatPrefs {
  verbosity: ChatVerbosity
}

interface ChatPrefsState extends PersistedChatPrefs {
  perProject: Record<string, ChatVerbosity>
  hydrated: boolean
  /** cwds whose override is settled: read from ui-prefs, or picked by the user
   *  (a pick is newer than any read still in flight, so hydrate must not replace it). */
  loadedCwds: Record<string, true>
  hydrate: (cwd: string) => Promise<void>
  setVerbosity: (level: ChatVerbosity) => void
  /** Passing the current global level CLEARS the override, but only once that
   *  level is loaded: before then `verbosity` is just the built-in default. */
  setProjectVerbosity: (cwd: string, level: ChatVerbosity) => void
}

export const CHAT_PREFS_FILE = '~/.claude/session-manager/chat-prefs.json'

/**
 * Values written by the first (3-level) shipment of the dial. Mapped forward
 * on read so an existing prefs file doesn't silently reset to the default.
 */
const LEGACY_LEVELS: Record<string, ChatVerbosity> = { verbose: 'raw' }

function readLevel(v: unknown): ChatVerbosity | null {
  if (isChatVerbosity(v)) return v
  if (typeof v === 'string' && LEGACY_LEVELS[v]) return LEGACY_LEVELS[v]
  return null
}

function persist(get: () => ChatPrefsState): void {
  const s = get()
  const payload: PersistedChatPrefs = { verbosity: s.verbosity }
  appSettingsFile<PersistedChatPrefs>(CHAT_PREFS_FILE).patch(payload).catch(() => {})
}

/** cwd → reason of its last failed save, so one cause toasts once. Cleared by a successful save. */
const lastSaveFailure = new Map<string, string>()

/** The rejection's message without Electron's IPC wrapper. */
function saveFailureReason(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  return message.replace(/^Error invoking remote method '[^']*': /, '').replace(/^Error: /, '')
}

export const useChatPrefs = create<ChatPrefsState>((set, get) => ({
  verbosity: CHAT_VERBOSITY_DEFAULT,
  perProject: {},
  hydrated: false,
  loadedCwds: {},

  hydrate: async (cwd) => {
    if (!get().hydrated) {
      const d = await appSettingsFile<Partial<PersistedChatPrefs>>(CHAT_PREFS_FILE).read()
      if (Object.keys(d).length > 0) {
        set({ verbosity: readLevel(d.verbosity) ?? CHAT_VERBOSITY_DEFAULT })
      }
      set({ hydrated: true })
    }

    if (!get().loadedCwds[cwd]) {
      const prefs = await readUiPrefs(cwd)
      // A level picked during the read wins, including a pick that cleared the override.
      if (get().loadedCwds[cwd]) return
      const level = readLevel(prefs.chatVerbosity)
      const perProject = { ...get().perProject }
      if (level) perProject[cwd] = level
      else delete perProject[cwd]
      set({ perProject, loadedCwds: { ...get().loadedCwds, [cwd]: true } })
    }
  },

  setVerbosity: (verbosity) => {
    set({ verbosity })
    persist(get)
  },

  setProjectVerbosity: (cwd, level) => {
    const { verbosity, hydrated, perProject, loadedCwds } = get()
    const next = { ...perProject }
    if (hydrated && level === verbosity) delete next[cwd]
    else next[cwd] = level
    set({ perProject: next, loadedCwds: { ...loadedCwds, [cwd]: true } })
    writeUiPrefsPatch(cwd, { chatVerbosity: next[cwd] }).then(
      () => { lastSaveFailure.delete(cwd) },
      (err: unknown) => {
        // Keep the picked level for this app run; only the save failed.
        const reason = saveFailureReason(err)
        if (lastSaveFailure.get(cwd) === reason) return
        lastSaveFailure.set(cwd, reason)
        toast.error(`Couldn't save the chat detail level. It stays until the app restarts. Reason: ${reason}`)
      },
    )
  },
}))

/**
 * Resolve the level for one project. Call from a component with the RAW
 * slices already selected — never build this inside a zustand selector.
 */
export function resolveProjectVerbosity(
  globalLevel: ChatVerbosity,
  perProject: Record<string, ChatVerbosity>,
  cwd: string,
): ChatVerbosity {
  return perProject[cwd] ?? globalLevel
}
