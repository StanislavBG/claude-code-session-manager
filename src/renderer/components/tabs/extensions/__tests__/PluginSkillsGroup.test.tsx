// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { PluginSkillsGroup, usePluginSkills } from '../PluginSkillsGroup'
import { toast } from '../../../../state/toast'
import { flushAsync } from '../../../../testUtils/domFlush'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** Read failures in FROM PLUGINS: the plugin list, one plugin, its skills folder, and single SKILL.md files. */

const HOME = '/home/test'
const ROOT = '/plugins/demo'
const EMPTY_TEXT = 'No enabled plugin adds skills or commands'
const LIST_FAILED = 'Plugins could not be read'

interface Fixture {
  skills?: string[]
  unreadable?: string[]
  commands?: string[]
  folderError?: string
  throws?: boolean
}

function installApi({ skills = [], unreadable = [], commands = [], folderError, throws }: Fixture = {}) {
  const listeners: Array<(i: { path: string }) => void> = []
  const entry = (dir: string, name: string, isDirectory: boolean) => ({ name, path: `${dir}/${name}`, isDirectory, isFile: !isDirectory, mtimeMs: 0, size: 0 })
  const plugin = { key: 'demo@mkt', name: 'demo', marketplace: 'mkt', version: '1.0.0', scope: 'user', installPath: ROOT, enabled: true }
  const list = vi.fn(async () => [plugin])
  const readText = vi.fn(async (p: string) => {
    if (unreadable.some((n) => p === `${ROOT}/skills/${n}/SKILL.md`)) return { exists: false, text: '', mtimeMs: 0, error: 'EACCES' }
    return { exists: true, text: '---\ndescription: d\n---\nbody', mtimeMs: 0, error: null }
  })
  ;(window as unknown as { api: unknown }).api = {
    plugins: { list },
    config: {
      exists: vi.fn(async (p: string) => {
        if (throws) throw new Error('EIO')
        return p === `${ROOT}/skills` && (skills.length + unreadable.length > 0 || !!folderError)
      }),
      readJson: vi.fn(async () => ({ exists: false, data: null, parseError: false, error: null })),
      readText,
      listDir: vi.fn(async (p: string) => {
        if (p === `${ROOT}/skills`) {
          if (folderError) return { ok: false, error: folderError, entries: [] }
          return { ok: true, error: null, entries: [...skills, ...unreadable].map((n) => entry(p, n, true)) }
        }
        if (p === `${ROOT}/commands`) return { ok: true, error: null, entries: commands.map((n) => entry(p, `${n}.md`, false)) }
        return { ok: true, error: null, entries: [] }
      }),
      watch: vi.fn(),
      unwatch: vi.fn(),
      onChanged: vi.fn((cb: (i: { path: string }) => void) => {
        listeners.push(cb)
        return () => {}
      }),
    },
  }
  const emit = () => listeners.forEach((cb) => cb({ path: `${HOME}/.claude/settings.json` }))
  const reload = async () => {
    act(emit)
    await flushAsync(40)
  }
  return { list, emit, reload }
}

const onSelect = vi.fn()

function Harness() {
  const { entries, listError } = usePluginSkills(HOME, true)
  return <PluginSkillsGroup plugins={entries} listError={listError} needle="" selectedPath={null} onSelect={onSelect} />
}

let container: HTMLDivElement
let root: Root
let toastError: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  onSelect.mockClear()
  toastError = vi.spyOn(toast, 'error').mockImplementation(() => '')
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.restoreAllMocks()
})

async function render() {
  act(() => root.render(<Harness />))
  await flushAsync(40)
}

const q = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`)
const rows = () => container.querySelectorAll('[data-testid="plugin-skills-row"]')
const items = () => [...container.querySelectorAll<HTMLElement>('[data-testid="plugin-skills-item"]')]
const toggleRow = () => act(() => q('plugin-skills-row')!.click())

describe('PluginSkillsGroup plugin list failures', () => {
  it('toasts once and says the plugins could not be read; a good read clears it', async () => {
    const { list, reload } = installApi({ skills: ['one'] })
    list.mockRejectedValueOnce(new Error('EACCES')).mockRejectedValueOnce(new Error('EACCES'))
    await render()
    expect(container.textContent).toContain(LIST_FAILED)
    expect(container.textContent).not.toContain(EMPTY_TEXT)
    expect(toastError.mock.calls).toEqual([['Plugins could not be read: EACCES']])

    // The same failure on the next config:changed reload is not toasted again.
    await reload()
    expect(list).toHaveBeenCalledTimes(2)
    expect(toastError).toHaveBeenCalledTimes(1)

    await reload()
    expect(container.textContent).not.toContain(LIST_FAILED)
    expect(rows()).toHaveLength(1)

    // After a good read, a new failure is news again.
    list.mockRejectedValueOnce(new Error('EACCES'))
    await reload()
    expect(toastError).toHaveBeenCalledTimes(2)
  })

  it('keeps the plugins already listed when a reload fails, with the notice above them', async () => {
    const { list, reload } = installApi({ skills: ['one'] })
    await render()
    list.mockRejectedValueOnce(new Error('EACCES'))
    await reload()
    expect(rows()).toHaveLength(1)
    const notice = q('plugin-skills-list-error')!
    expect(notice.textContent).toBe(LIST_FAILED)
    expect(notice.compareDocumentPosition(rows()[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('never toasts for a load a newer one replaced', async () => {
    const { list, reload } = installApi({ skills: ['one'] })
    let fail: (e: Error) => void = () => {}
    list.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject }))
    await render()
    await reload()
    await act(async () => fail(new Error('late')))
    await flushAsync(10)
    expect(toastError).not.toHaveBeenCalled()
    expect(q('plugin-skills-list-error')).toBeNull()
    expect(rows()).toHaveLength(1)
  })

  it('still says no plugin adds anything when the list reads fine and is empty', async () => {
    const { list } = installApi()
    list.mockResolvedValueOnce([])
    await render()
    expect(container.textContent).toContain(EMPTY_TEXT)
    expect(toastError).not.toHaveBeenCalled()
  })
})

describe('PluginSkillsGroup skill failures', () => {
  it('lists and opens the readable items and notes the one unreadable skill with its path', async () => {
    installApi({ skills: ['good'], unreadable: ['bad'], commands: ['deploy'] })
    await render()
    expect(q('plugin-skills-row-counts')!.textContent).toBe('1 skill · 1 command')
    expect(q('plugin-skills-row-skill-errors')!.textContent).toBe('1 skill could not be read')
    expect(q('plugin-skills-row-skill-errors')!.title).toBe(`${ROOT}/skills/bad/SKILL.md: EACCES`)
    toggleRow()
    expect(items().map((i) => i.dataset.path)).toEqual([`${ROOT}/skills/good/SKILL.md`, `${ROOT}/commands/deploy.md`])
    act(() => items()[0].click())
    expect(onSelect).toHaveBeenCalledWith(`${ROOT}/skills/good/SKILL.md`)
  })

  it('gives the number of unreadable skills, and never "nothing to list" when all of them are', async () => {
    installApi({ unreadable: ['a', 'b'] })
    await render()
    expect(q('plugin-skills-row-skill-errors')!.textContent).toBe('2 skills could not be read')
    expect(container.textContent).not.toContain('nothing to list')
  })

  it('says the skills could not be read, without a count, when the skills folder cannot be listed', async () => {
    installApi({ folderError: 'EACCES', commands: ['deploy'] })
    await render()
    expect(q('plugin-skills-row-skill-errors')!.textContent).toBe('skills could not be read')
    expect(q('plugin-skills-row-skill-errors')!.title).toBe(`${ROOT}/skills: EACCES`)
    expect(q('plugin-skills-row-counts')!.textContent).toBe('1 command')
  })

  it('keeps the whole-plugin error when the read throws', async () => {
    installApi({ throws: true })
    await render()
    expect(q('plugin-skills-row-error')!.textContent).toBe('Could not read plugin')
    expect(q('plugin-skills-row-error')!.title).toBe('EIO')
    expect(q('plugin-skills-row-skill-errors')).toBeNull()
  })
})

describe('PluginSkillsGroup command and manifest failures', () => {
  type Config = Record<string, (...a: unknown[]) => Promise<unknown>>
  /** Rejects one config call for the given paths. */
  function failFor(call: string, paths: string[]) {
    const { config } = (window as unknown as { api: { config: Config } }).api
    const base = config[call]
    config[call] = async (p, ...rest) => {
      if (paths.includes(p as string)) throw new Error('EIO')
      return base(p, ...rest)
    }
  }
  const note = () => q('plugin-skills-row-skill-errors')!

  it('notes an unreadable command beside the unreadable skill, with both paths', async () => {
    installApi({ unreadable: ['bad'], commands: ['deploy', 'ok'] })
    failFor('readText', [`${ROOT}/commands/deploy.md`])
    await render()
    expect(note().textContent).toBe('1 command could not be read · 1 skill could not be read')
    expect(note().title).toBe(`${ROOT}/commands/deploy.md: EIO\n${ROOT}/skills/bad/SKILL.md: EACCES`)
    expect(q('plugin-skills-row-counts')!.textContent).toBe('1 command')
  })

  it.each([
    ['listDir', `${ROOT}/commands`, 'commands could not be read'],
    ['readJson', `${ROOT}/.claude-plugin/plugin.json`, 'manifest could not be read'],
  ])('notes a failed %s of %s, never "nothing to list"', async (call, path, expected) => {
    installApi()
    failFor(call, [path])
    await render()
    expect(note().textContent).toBe(expected)
    expect(note().title).toBe(`${path}: EIO`)
    expect(container.textContent).not.toContain('nothing to list')
  })

  it('notes nothing when the manifest and commands folder are just missing', async () => {
    installApi()
    await render()
    expect(q('plugin-skills-row-skill-errors')).toBeNull()
    expect(q('plugin-skills-row-counts')!.textContent).toBe('nothing to list')
  })
})
