// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { useChatPrefs, resolveProjectVerbosity, CHAT_PREFS_FILE } from '../chatPrefs'
import { CHAT_VERBOSITY_DEFAULT } from '../../lib/chatVerbosity'
import { useToast } from '../toast'

const CWD = '/proj-a'
const UI_PREFS_PATH = `${CWD}/session-manager-operations/ui-prefs/prefs.json`
const ACTIVE_INDEX_PATH = `${CWD}/session-manager-operations/prompt-sessions/active-index.json`

function installApi(opts: {
  global?: unknown
  uiPrefs?: unknown
  knownIds?: string[]
  archivedIds?: string[]
} = {}) {
  const files = new Map<string, unknown>()
  if (opts.global !== undefined) files.set(CHAT_PREFS_FILE, opts.global)
  if (opts.uiPrefs !== undefined) files.set(UI_PREFS_PATH, opts.uiPrefs)

  const readJson = vi.fn(async (path: string) => {
    if (path === ACTIVE_INDEX_PATH) {
      const sessions = Object.fromEntries((opts.knownIds ?? []).map((id) => [id, {}]))
      return { exists: true, data: { sessions } }
    }
    if (files.has(path)) return { exists: true, data: files.get(path) }
    return { exists: false, data: null }
  })
  const writeJson = vi.fn(async (path: string, data: unknown) => {
    files.set(path, data)
    return { ok: true }
  })
  const listDir = vi.fn(async () => ({
    ok: true,
    entries: (opts.archivedIds ?? []).map((id) => ({
      name: `${id}.json`,
      path: `${CWD}/session-manager-operations/prompt-sessions/${id}.json`,
      isDirectory: false,
      isFile: true,
      mtimeMs: 0,
      size: 0,
    })),
    error: null,
  }))
  ;(window as unknown as { api: unknown }).api = { config: { readJson, writeJson, listDir } }
  return { readJson, writeJson, listDir }
}

function resetStore() {
  useChatPrefs.setState({ verbosity: CHAT_VERBOSITY_DEFAULT, perProject: {}, hydrated: false, loadedCwds: {} })
}

describe('chatPrefs', () => {
  beforeEach(resetStore)
  afterEach(() => {
    delete (window as unknown as { api?: unknown }).api
  })

  it('migrates the retired 3-level "verbose" global default forward to "raw"', async () => {
    installApi({ global: { verbosity: 'verbose' } })
    await useChatPrefs.getState().hydrate(CWD)
    expect(useChatPrefs.getState().verbosity).toBe('raw')
  })

  it('drops an unrecognised global default rather than persisting it', async () => {
    installApi({ global: { verbosity: 'nonsense' } })
    await useChatPrefs.getState().hydrate(CWD)
    expect(useChatPrefs.getState().verbosity).toBe(CHAT_VERBOSITY_DEFAULT)
  })

  it('hydrate is one-shot per session for the global default', async () => {
    installApi({ global: { verbosity: 'summary' } })
    await useChatPrefs.getState().hydrate(CWD)
    expect(useChatPrefs.getState().verbosity).toBe('summary')
    installApi({ global: { verbosity: 'raw' } })
    await useChatPrefs.getState().hydrate(CWD)
    expect(useChatPrefs.getState().verbosity).toBe('summary')
  })

  it('reads the project override from the active project ui-prefs', async () => {
    const { writeJson } = installApi({ uiPrefs: { chatVerbosity: 'detail' } })
    await useChatPrefs.getState().hydrate(CWD)
    expect(useChatPrefs.getState().perProject).toEqual({ [CWD]: 'detail' })
    expect(writeJson).not.toHaveBeenCalled()
  })

  it('setProjectVerbosity writes the override to the project ui-prefs file', async () => {
    const { writeJson } = installApi({ uiPrefs: {} })
    await useChatPrefs.getState().hydrate(CWD)
    useChatPrefs.getState().setProjectVerbosity(CWD, 'raw')
    expect(useChatPrefs.getState().perProject).toEqual({ [CWD]: 'raw' })
    await vi.waitFor(() => {
      expect(writeJson).toHaveBeenCalledWith(UI_PREFS_PATH, expect.objectContaining({ chatVerbosity: 'raw' }), 'ui-prefs')
    })
  })

  it('setting a project to the current global level CLEARS its override', async () => {
    installApi({ uiPrefs: { chatVerbosity: 'raw' } })
    await useChatPrefs.getState().hydrate(CWD)
    useChatPrefs.getState().setProjectVerbosity(CWD, 'standard')
    expect(useChatPrefs.getState().perProject).toEqual({})
  })

  it('keeps a level picked before the global level loads, even when it equals the built-in default', async () => {
    const { writeJson } = installApi({ global: { verbosity: 'raw' } })
    useChatPrefs.getState().setProjectVerbosity(CWD, CHAT_VERBOSITY_DEFAULT)
    expect(useChatPrefs.getState().perProject).toEqual({ [CWD]: CHAT_VERBOSITY_DEFAULT })
    await vi.waitFor(() => {
      expect(writeJson).toHaveBeenCalledWith(
        UI_PREFS_PATH, expect.objectContaining({ chatVerbosity: CHAT_VERBOSITY_DEFAULT }), 'ui-prefs',
      )
    })

    await useChatPrefs.getState().hydrate(CWD)
    const { verbosity, perProject } = useChatPrefs.getState()
    expect(resolveProjectVerbosity(verbosity, perProject, CWD)).toBe(CHAT_VERBOSITY_DEFAULT)

    useChatPrefs.getState().setProjectVerbosity(CWD, 'raw')
    expect(useChatPrefs.getState().perProject).toEqual({})
  })

  describe('when a level is picked while the first project read is pending', () => {
    /** Starts hydrate and returns once its project read is waiting for `finish(savedPrefs)`. */
    async function hydrateWithPendingRead() {
      const { readJson } = installApi()
      let answer!: (r: unknown) => void
      const pending = new Promise((r) => { answer = r })
      const passThrough = readJson.getMockImplementation()!
      let held = false
      readJson.mockImplementation((async (path: string) => {
        if (path !== UI_PREFS_PATH || held) return passThrough(path)
        held = true
        return pending
      }) as typeof passThrough)
      const done = useChatPrefs.getState().hydrate(CWD)
      await vi.waitFor(() => expect(held).toBe(true))
      return async (saved: unknown) => {
        answer(saved === undefined ? { exists: false, data: null } : { exists: true, data: saved })
        await done
      }
    }

    it.each([
      ['another saved level', { chatVerbosity: 'detail' }],
      ['no saved level', undefined],
    ])('keeps the pick over %s', async (_name, saved) => {
      const finish = await hydrateWithPendingRead()
      useChatPrefs.getState().setProjectVerbosity(CWD, 'raw')
      await finish(saved)
      expect(useChatPrefs.getState().perProject).toEqual({ [CWD]: 'raw' })
    })

    it('keeps a pick that clears the override', async () => {
      const finish = await hydrateWithPendingRead()
      useChatPrefs.getState().setProjectVerbosity(CWD, CHAT_VERBOSITY_DEFAULT)
      await finish({ chatVerbosity: 'detail' })
      expect(useChatPrefs.getState().perProject).toEqual({})
    })

    it('applies the saved level when nothing was picked for this project', async () => {
      const finish = await hydrateWithPendingRead()
      useChatPrefs.getState().setProjectVerbosity('/proj-b', 'raw')
      await finish({ chatVerbosity: 'detail' })
      expect(useChatPrefs.getState().perProject).toEqual({ '/proj-b': 'raw', [CWD]: 'detail' })
    })
  })

  describe('when the project write is refused', () => {
    // The last failed reason is remembered per cwd for the app run, so each test uses its own project.
    const RAW = "Error invoking remote method 'config:write-json': Error: path not allowed"

    function setWrite(impl: () => Promise<unknown>) {
      const writeJson = vi.fn(impl)
      ;(window as unknown as { api: { config: { writeJson: unknown } } }).api.config.writeJson = writeJson
      return writeJson
    }
    const refuse = (message = RAW) => setWrite(async () => { throw new Error(message) })
    const errors = () => useToast.getState().history.filter((t) => t.kind === 'error').map((t) => t.message)
    const settle = () => new Promise((r) => setTimeout(r, 0))

    async function pick(cwd: string, level: 'detail' | 'raw', writeJson: ReturnType<typeof setWrite>) {
      const before = writeJson.mock.calls.length
      useChatPrefs.getState().setProjectVerbosity(cwd, level)
      await vi.waitFor(() => expect(writeJson.mock.calls.length).toBeGreaterThan(before))
      await settle()
    }

    beforeEach(() => {
      installApi()
      useToast.setState({ toasts: [], history: [], unreadCount: 0 })
    })

    it('keeps the picked level', async () => {
      await pick('/refused-keep', 'raw', refuse())
      expect(errors()).toHaveLength(1)
      expect(useChatPrefs.getState().perProject).toEqual({ '/refused-keep': 'raw' })
    })

    it('toasts the reason without the IPC wrapper', async () => {
      await pick('/refused-text', 'raw', refuse())
      expect(errors()).toEqual([
        "Couldn't save the chat detail level. It stays until the app restarts. Reason: path not allowed",
      ])
    })

    it('does not repeat the toast for the same reason, but shows a new reason', async () => {
      const writeJson = refuse()
      await pick('/refused-repeat', 'raw', writeJson)
      await pick('/refused-repeat', 'detail', writeJson)
      expect(errors()).toHaveLength(1)
      expect(useChatPrefs.getState().perProject).toEqual({ '/refused-repeat': 'detail' })

      await pick('/refused-repeat', 'raw', refuse('disk full'))
      expect(errors()).toHaveLength(2)
    })

    it('toasts again after an intervening successful save', async () => {
      await pick('/refused-again', 'raw', refuse())
      await pick('/refused-again', 'detail', setWrite(async () => ({ ok: true })))
      expect(errors()).toHaveLength(1)
      await pick('/refused-again', 'raw', refuse())
      expect(errors()).toHaveLength(2)
    })
  })

  it('resolveProjectVerbosity prefers the override, else the global default', () => {
    expect(resolveProjectVerbosity('standard', { [CWD]: 'raw' }, CWD)).toBe('raw')
    expect(resolveProjectVerbosity('standard', { [CWD]: 'raw' }, '/other')).toBe('standard')
  })
})
