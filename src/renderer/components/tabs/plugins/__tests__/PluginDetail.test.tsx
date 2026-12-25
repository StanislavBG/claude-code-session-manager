// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { PluginDetail, pluginUpdateState, compareVersions } from '../PluginDetail'
import type { PluginRow } from '../../../../lib/pluginContents'
import { toast } from '../../../../state/toast'
import { flushAsync } from '../../../../testUtils/domFlush'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/**
 * PluginDetail's header shows `Up to date` / `Update available` from the marketplace.json version the
 * catalog reader returns (omitted when it records none), and WHAT IT ADDS keeps manifest/folder order.
 */

const HOME = '/home/test'
const ROOT = `${HOME}/.claude/plugins`
const PATH = `${ROOT}/cache/mkt/commit-commands/1.0.1`
const MKT_FILE = `${ROOT}/marketplaces/mkt/.claude-plugin/marketplace.json`

const md = (name: string) => `---\nname: ${name}\ndescription: ${name} desc\n---\nbody\n`
const COMMANDS: Record<string, string> = {
  // Manifest-declared, deliberately not alphabetical.
  [`${PATH}/extra/zeta.md`]: md('zeta'),
  [`${PATH}/extra/alpha.md`]: md('alpha'),
  // Default folder, in listing order (also not alphabetical).
  [`${PATH}/commands/commit.md`]: md('commit'),
  [`${PATH}/commands/commit-push-pr.md`]: md('commit-push-pr'),
  [`${PATH}/commands/clean_gone.md`]: md('clean_gone'),
}
const FOLDER_ORDER = ['commit.md', 'commit-push-pr.md', 'clean_gone.md']

function makeRow(over: Partial<PluginRow> = {}): PluginRow {
  return {
    name: 'commit-commands',
    path: PATH,
    mtimeMs: 0,
    hasManifest: true,
    manifest: { name: 'commit-commands', version: '1.0.1', description: 'Git workflow commands' },
    hasLsp: false,
    monitors: 0,
    hooks: 0,
    agents: 0,
    commands: 5,
    skills: 0,
    binCount: 0,
    hasMcp: false,
    mcpServers: 0,
    marketplace: 'mkt',
    scope: 'user',
    key: 'commit-commands@mkt',
    enabled: true,
    ...over,
  }
}

const json = (data: unknown) => ({ exists: true, parseError: null, data, mtimeMs: 0, error: null })
const none = { exists: false, parseError: null, data: null, mtimeMs: 0, error: null }

function installApi(marketVersion: string | undefined) {
  ;(window as unknown as { api: unknown }).api = {
    app: { homeDir: vi.fn().mockResolvedValue(HOME) },
    config: {
      readJson: vi.fn(async (p: string) => {
        if (p === `${PATH}/.claude-plugin/plugin.json`)
          return json({ name: 'commit-commands', version: '1.0.1', commands: ['./extra/zeta.md', './extra/alpha.md'] })
        if (p === `${ROOT}/known_marketplaces.json`) return json({ mkt: {} })
        if (p === MKT_FILE)
          return json({
            plugins: [
              { name: 'other', version: '9.9.9' },
              { name: 'commit-commands', ...(marketVersion ? { version: marketVersion } : {}) },
            ],
          })
        return none
      }),
      readText: vi.fn(async (p: string) =>
        COMMANDS[p] !== undefined ? { exists: true, text: COMMANDS[p], mtimeMs: 0, error: null } : { exists: false, text: '', mtimeMs: 0, error: null },
      ),
      exists: vi.fn(async (p: string) => p === `${PATH}/.claude-plugin/plugin.json` || p === `${PATH}/commands`),
      listDir: vi.fn(async (p: string) => ({
        ok: true,
        error: null,
        entries:
          p === `${PATH}/commands`
            ? FOLDER_ORDER.map((name) => ({ name, path: `${p}/${name}`, isDirectory: false, isFile: true, mtimeMs: 0, size: 0 }))
            : [],
      })),
      watch: vi.fn(),
      unwatch: vi.fn(),
      onChanged: vi.fn(() => () => {}),
    },
  }
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.restoreAllMocks()
})

async function render(row: PluginRow = makeRow()) {
  act(() => {
    root.render(
      <PluginDetail row={row} home={HOME} busy={false} onToggle={() => {}} onUninstall={() => {}} onJump={() => {}} />,
    )
  })
  await flushAsync(30)
}

const updateControl = () => container.querySelector('[data-testid="plugin-update-state"]')

describe('PluginDetail update state', () => {
  it('shows "Up to date" when the marketplace lists the installed version', async () => {
    installApi('1.0.1')
    await render()
    expect(updateControl()?.textContent).toBe('Up to date')
    expect(updateControl()?.getAttribute('data-state')).toBe('up-to-date')
  })

  it('shows "Update available" when the marketplace lists a newer version', async () => {
    installApi('1.10.0')
    await render()
    expect(updateControl()?.textContent).toBe('Update available')
    expect(updateControl()?.getAttribute('title')).toBe('Installed v1.0.1 · mkt lists v1.10.0')
  })

  it('omits the control when the marketplace entry records no version', async () => {
    installApi(undefined)
    await render()
    expect(container.querySelector('[data-testid="plugin-detail"]')).not.toBeNull()
    expect(updateControl()).toBeNull()
  })

  it('omits the control when the installed manifest has no version', async () => {
    installApi('1.0.1')
    await render(makeRow({ manifest: { name: 'commit-commands' } }))
    expect(updateControl()).toBeNull()
  })

  it('compares versions numerically and never flags an older marketplace version', () => {
    expect(compareVersions('1.10.0', '1.9.2')).toBe(1)
    expect(compareVersions('v2.0', '2.0.0')).toBe(0)
    expect(pluginUpdateState('2.0.0', '1.9.0')).toBe('up-to-date')
    expect(pluginUpdateState('1.0.0', '1.0.1')).toBe('update-available')
    expect(pluginUpdateState('1.0.0', null)).toBeNull()
  })
})

describe('PluginDetail DESCRIPTION card', () => {
  it.each<[string, Partial<PluginRow>, string]>([
    ['the description', {}, 'Git workflow commands'],
    ['a readable manifest without one', { manifest: { name: 'commit-commands' } }, 'The manifest has no description.'],
    ['a manifest that could not be read', { manifest: null }, 'The manifest could not be read.'],
    ['no manifest', { hasManifest: false, manifest: null }, 'This plugin has no manifest.'],
  ])('shows the text for %s', async (_, over, expected) => {
    installApi('1.0.1')
    await render(makeRow(over))
    expect(container.querySelector('[data-testid="plugin-description"]')?.textContent).toBe(expected)
  })
})

describe('PluginDetail WHAT IT ADDS order', () => {
  it('lists manifest-declared commands in manifest order, then the folder in listing order — never alphabetical', async () => {
    installApi('1.0.1')
    await render()
    const names = [...container.querySelectorAll('[data-testid="plugin-adds-command"] .font-mono')].map((n) => n.textContent)
    expect(names).toEqual(['/zeta', '/alpha', '/commit', '/commit-push-pr', '/clean_gone'])
  })
})

/** Adds a skills folder to the installed API: `good` reads, each of `bad` fails; `folderError` fails the listing. */
function addSkills({ good = [], bad = [], folderError }: { good?: string[]; bad?: string[]; folderError?: string }) {
  const { config } = (window as unknown as { api: { config: Record<string, (...a: unknown[]) => Promise<unknown>> } }).api
  const dir = `${PATH}/skills`
  const { exists, listDir, readText } = config
  config.exists = async (p) => p === dir || exists(p)
  config.listDir = async (p, o) => {
    if (p !== dir) return listDir(p, o)
    if (folderError) return { ok: false, error: folderError, entries: [] }
    return {
      ok: true,
      error: null,
      entries: [...good, ...bad].map((name) => ({ name, path: `${dir}/${name}`, isDirectory: true, isFile: false, mtimeMs: 0, size: 0 })),
    }
  }
  config.readText = async (p) => {
    if (good.some((n) => p === `${dir}/${n}/SKILL.md`)) return { exists: true, text: md('good'), mtimeMs: 0, error: null }
    if (bad.some((n) => p === `${dir}/${n}/SKILL.md`)) return { exists: false, text: '', mtimeMs: 0, error: 'EACCES' }
    return readText(p)
  }
}

describe('PluginDetail skill read failures', () => {
  const rowsOf = (kind: string) => container.querySelectorAll(`[data-testid="plugin-adds-${kind}"]`)

  it('toasts once with the plugin and count, and still shows the readable items', async () => {
    installApi('1.0.1')
    addSkills({ good: ['good'], bad: ['x', 'y'] })
    const err = vi.spyOn(toast, 'error').mockImplementation(() => '')
    await render()
    expect(err.mock.calls).toEqual([['Failed to load plugin contents for commit-commands: 2 skills could not be read']])
    expect(rowsOf('skill')).toHaveLength(1)
    expect(rowsOf('command')).toHaveLength(5)
  })

  it('gives no skill count when the skills folder cannot be listed', async () => {
    installApi('1.0.1')
    addSkills({ folderError: 'EACCES' })
    const err = vi.spyOn(toast, 'error').mockImplementation(() => '')
    await render()
    expect(err.mock.calls).toEqual([['Failed to load plugin contents for commit-commands: skills could not be read']])
    expect(rowsOf('command')).toHaveLength(5)
  })

  it('does not toast when every skill reads', async () => {
    installApi('1.0.1')
    addSkills({ good: ['good'] })
    const err = vi.spyOn(toast, 'error').mockImplementation(() => '')
    await render()
    expect(err).not.toHaveBeenCalled()
    expect(rowsOf('skill')).toHaveLength(1)
  })
})

describe('PluginDetail WHAT IT ADDS card when reads fail', () => {
  type Config = Record<string, (...a: unknown[]) => Promise<unknown>>
  const config = () => (window as unknown as { api: { config: Config } }).api.config
  const EMPTY_TEXT = 'No commands, skills, agents or hooks.'
  const text = () => container.textContent ?? ''
  const readError = () => container.querySelector('[data-testid="plugin-adds-read-error"]')?.textContent ?? null
  const rows = () => container.querySelectorAll('[data-testid="plugin-adds"] > li').length

  /** A plugin whose manifest and folders add nothing. */
  function installEmptyPlugin() {
    installApi('1.0.1')
    const c = config()
    const { readJson } = c
    c.readJson = async (p) => (p === `${PATH}/.claude-plugin/plugin.json` ? json({ name: 'commit-commands' }) : readJson(p))
    c.exists = async (p) => p === `${PATH}/.claude-plugin/plugin.json`
    c.listDir = async () => ({ ok: true, error: null, entries: [] })
  }

  /** Makes every load throw; returns the undo. */
  function breakLoads() {
    const c = config()
    const { exists } = c
    c.exists = async () => {
      throw new Error('ipc down')
    }
    return () => {
      c.exists = exists
    }
  }

  /** Reports a component change and waits out the reload debounce. */
  async function reload() {
    const onChanged = config().onChanged as unknown as ReturnType<typeof vi.fn>
    const fire = onChanged.mock.calls[onChanged.mock.calls.length - 1][0] as (info: { path: string }) => void
    await act(async () => {
      fire({ path: `${PATH}/.claude-plugin/plugin.json` })
      await new Promise((r) => setTimeout(r, 300))
    })
    await flushAsync(30)
  }

  let err: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    err = vi.spyOn(toast, 'error').mockImplementation(() => '')
  })

  it.each([
    [{ folderError: 'EACCES' }, 'skills could not be read'],
    [{ bad: ['x', 'y'] }, '2 skills could not be read'],
  ])('says what could not be read when nothing loaded: %j', async (skills, expected) => {
    installEmptyPlugin()
    addSkills(skills)
    await render()
    expect(readError()).toBe(expected)
    expect(err.mock.calls).toEqual([[`Failed to load plugin contents for commit-commands: ${expected}`]])
    expect(text()).not.toContain('NOTHING')
    expect(text()).not.toContain(EMPTY_TEXT)
  })

  it('shows the loaded items and a line for what could not be read', async () => {
    installApi('1.0.1')
    addSkills({ good: ['good'], bad: ['x'] })
    await render()
    expect(rows()).toBe(6)
    expect(readError()).toBe('1 skill could not be read')
  })

  it('says the contents could not be read when the first load throws', async () => {
    installApi('1.0.1')
    breakLoads()
    await render()
    expect(readError()).toBe('contents could not be read')
    expect(text()).not.toContain('NOTHING')
    expect(text()).not.toContain(EMPTY_TEXT)
    expect(err).toHaveBeenCalledTimes(1)
  })

  it('keeps the shown items after a failed reload, and a clean reload clears the text', async () => {
    installApi('1.0.1')
    await render()
    expect(rows()).toBe(5)
    expect(readError()).toBeNull()
    const repair = breakLoads()
    await reload()
    expect(rows()).toBe(5)
    expect(readError()).toBe('contents could not be read')
    repair()
    await reload()
    expect(rows()).toBe(5)
    expect(readError()).toBeNull()
  })

  it('clears the skill read text after a clean reload', async () => {
    installEmptyPlugin()
    addSkills({ folderError: 'EACCES' })
    await render()
    expect(readError()).toBe('skills could not be read')
    addSkills({})
    await reload()
    expect(readError()).toBeNull()
    expect(text()).toContain('NOTHING')
    expect(text()).toContain(EMPTY_TEXT)
  })

  const ioError = async () => {
    throw new Error('EIO')
  }
  const file = (p: string) => ({ name: p.slice(p.lastIndexOf('/') + 1), path: p, isDirectory: false, isFile: true, mtimeMs: 0, size: 0 })
  /** Makes one config call fail for the given paths. */
  function failFor(call: 'readJson' | 'readText' | 'listDir', paths: string[], fail: () => Promise<unknown> = ioError) {
    const c = config()
    const base = c[call]
    c[call] = async (p, ...rest) => (paths.includes(p as string) ? fail() : base(p, ...rest))
  }
  function listFiles(dir: string, names: string[]) {
    const c = config()
    const { listDir } = c
    c.listDir = async (p, o) => (p === dir ? { ok: true, error: null, entries: names.map((n) => file(`${dir}/${n}`)) } : listDir(p, o))
  }

  it.each<[string, () => void]>([
    ['2 commands could not be read', () => {
      listFiles(`${PATH}/commands`, ['a.md', 'b.md'])
      failFor('readText', [`${PATH}/commands/a.md`, `${PATH}/commands/b.md`])
    }],
    ['commands could not be read', () => failFor('listDir', [`${PATH}/commands`], async () => ({ ok: false, error: 'EACCES', entries: [] }))],
    ['1 agent could not be read', () => {
      listFiles(`${PATH}/agents`, ['a.md'])
      failFor('readText', [`${PATH}/agents/a.md`])
    }],
    ['agents could not be read', () => failFor('listDir', [`${PATH}/agents`])],
    ['hooks could not be read', () => failFor('readJson', [`${PATH}/hooks/hooks.json`])],
    ['MCP servers could not be read', () => failFor('readJson', [`${PATH}/.mcp.json`], async () => ({ ...none, exists: true, parseError: 'bad' }))],
    ['manifest could not be read', () => failFor('readJson', [`${PATH}/.claude-plugin/plugin.json`])],
    ['1 command could not be read · 2 skills could not be read', () => {
      listFiles(`${PATH}/commands`, ['a.md'])
      failFor('readText', [`${PATH}/commands/a.md`])
      addSkills({ bad: ['x', 'y'] })
    }],
  ])('names the kind that failed, in the card and one toast: %s', async (expected, setup) => {
    installEmptyPlugin()
    setup()
    await render()
    expect(readError()).toBe(expected)
    expect(err.mock.calls).toEqual([[`Failed to load plugin contents for commit-commands: ${expected}`]])
    expect(text()).not.toContain('NOTHING')
    expect(text()).not.toContain(EMPTY_TEXT)
  })

  it('keeps the readable commands beside an unreadable one', async () => {
    installApi('1.0.1')
    failFor('readText', [`${PATH}/commands/commit.md`])
    await render()
    expect(rows()).toBe(4)
    expect(readError()).toBe('1 command could not be read')
  })

  describe('after a first load that throws', () => {
    const watched = () => (config().watch as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0] as string[])

    it('watches the default locations that exist and reloads clean after a change there', async () => {
      installApi('1.0.1')
      // Only the check of the skills folder rejects, and only until it is repaired.
      const c = config()
      const { exists } = c
      c.exists = async (p) => (p === `${PATH}/skills` ? ioError() : exists(p))
      await render()
      expect(readError()).toBe('contents could not be read')
      expect(watched()).toEqual([[`${PATH}/commands`, `${PATH}/.claude-plugin/plugin.json`]])
      c.exists = exists
      await reload()
      expect(readError()).toBeNull()
      expect(rows()).toBe(5)
    })

    it('watches the install dir when no location can be checked, and the locations once they can', async () => {
      installApi('1.0.1')
      const repair = breakLoads()
      await render()
      expect(watched()).toEqual([[PATH]])
      repair()
      const onChanged = config().onChanged as unknown as ReturnType<typeof vi.fn>
      await act(async () => {
        onChanged.mock.calls.at(-1)![0]({ path: PATH })
        await new Promise((r) => setTimeout(r, 300))
      })
      await flushAsync(30)
      expect(readError()).toBeNull()
      expect(rows()).toBe(5)
      expect(watched().at(-1)).toContain(`${PATH}/commands`)
    })
  })

  it('still says NOTHING for a plugin that adds nothing', async () => {
    installEmptyPlugin()
    await render()
    expect(text()).toContain('NOTHING')
    expect(text()).toContain(EMPTY_TEXT)
    expect(readError()).toBeNull()
    expect(err).not.toHaveBeenCalled()
  })

  it('keeps the inspection error, also beside a read failure', async () => {
    installEmptyPlugin()
    await render(makeRow({ error: 'bad manifest' }))
    expect(text()).toContain('Inspection failed: bad manifest')
    expect(readError()).toBeNull()
    addSkills({ folderError: 'EACCES' })
    await reload()
    expect(text()).toContain('Inspection failed: bad manifest')
    expect(readError()).toBe('skills could not be read')
  })
})

describe('PluginDetail enabled switch', () => {
  const sw = () => container.querySelector('[data-testid="plugin-detail-switch"]') as HTMLButtonElement
  const button = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement

  it('is disabled when the on/off state is unknown; the other actions stay available', async () => {
    installApi('1.0.1')
    await render(makeRow({ enabled: undefined }))
    expect(sw().disabled).toBe(true)
    expect(button('plugin-menu').disabled).toBe(false)
    expect(button('plugin-reveal').disabled).toBe(false)
    expect(button('plugin-open-in-skills').disabled).toBe(false)
    expect(container.querySelector('[data-testid="config-saved-line"]')).toBeNull()
  })

  it('works when the plugin is known to be off', async () => {
    installApi('1.0.1')
    await render(makeRow({ enabled: false }))
    expect(sw().disabled).toBe(false)
    expect(container.querySelector('[data-testid="config-saved-line"]')).not.toBeNull()
  })
})
