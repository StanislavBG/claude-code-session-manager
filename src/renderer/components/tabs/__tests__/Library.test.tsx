// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { PluginsLibrary, SkillsLibrary } from '../Library'
import { toast } from '../../../state/toast'
import { flushAsync } from '../../../testUtils/domFlush'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const HOME = '/home/test'
const SKILLS = `${HOME}/.claude/skills`
const PLUGINS = `${HOME}/.claude/plugins`

const dir = (base: string, name: string) => ({ name, path: `${base}/${name}`, isDirectory: true, isFile: false, mtimeMs: 0, size: 0 })
const listing = (base: string, names: string[]) => ({ ok: true, error: null as string | null, entries: names.map((n) => dir(base, n)) })
/** What config.listDir returns for a folder that does not exist. */
const MISSING = { ok: true, error: null as string | null, entries: [] as ReturnType<typeof dir>[] }

let container: HTMLDivElement
let root: Root
let errorToast: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  errorToast = vi.spyOn(toast, 'error').mockImplementation(() => '')
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.restoreAllMocks()
})

function installApi(api: { config: Record<string, unknown>; plugins?: Record<string, unknown> }) {
  ;(window as unknown as { api: unknown }).api = { app: { homeDir: vi.fn().mockResolvedValue(HOME) }, ...api }
}

async function render(el: JSX.Element) {
  act(() => root.render(el))
  await flushAsync(30)
}

/** Whether the row with this title carries the `installed` badge. */
function isInstalled(title: string): boolean {
  const name = [...container.querySelectorAll('span.font-medium')].find((s) => s.textContent === title)
  if (!name) throw new Error(`no row ${title}`)
  return [...name.parentElement!.children].some((c) => c.textContent === 'installed')
}
const anyInstalled = () => [...container.querySelectorAll('span')].some((s) => s.textContent === 'installed')

describe('SkillsLibrary', () => {
  function installSkills(top: typeof MISSING, unreadable: string[] = []) {
    installApi({
      config: {
        listDir: vi.fn(async (p: string) => (p === SKILLS ? top : MISSING)),
        readText: vi.fn(async (p: string) =>
          unreadable.some((n) => p === `${SKILLS}/${n}/SKILL.md`)
            ? { exists: false, text: '', mtimeMs: 0, error: 'EACCES' }
            : { exists: true, text: '# skill', mtimeMs: 0, error: null },
        ),
      },
    })
  }

  it('toasts once for unreadable skills and still shows the readable ones as installed', async () => {
    installSkills(listing(SKILLS, ['pdf', 'docx', 'xlsx']), ['docx', 'xlsx'])
    await render(<SkillsLibrary />)
    expect(errorToast.mock.calls).toEqual([['Skills library: 2 skills could not be read']])
    expect(isInstalled('PDF')).toBe(true)
    expect(isInstalled('DOCX')).toBe(false)
  })

  it('toasts once when the skills folder cannot be listed', async () => {
    installSkills({ ...MISSING, ok: false, error: 'EACCES' })
    await render(<SkillsLibrary />)
    expect(errorToast.mock.calls).toEqual([['Skills library: skills could not be read']])
  })

  it('gives no toast and nothing installed when the skills folder does not exist', async () => {
    installSkills(MISSING)
    await render(<SkillsLibrary />)
    expect(container.textContent).toContain('PDF')
    expect(errorToast).not.toHaveBeenCalled()
    expect(anyInstalled()).toBe(false)
  })
})

describe('PluginsLibrary', () => {
  function installPlugins(folder: typeof MISSING | (() => Promise<typeof MISSING>), list: () => Promise<unknown>) {
    const json = (data: unknown) => ({ exists: true, parseError: null, data, mtimeMs: 0, error: null })
    installApi({
      config: {
        listDir: vi.fn(async (p: string) => (p !== PLUGINS ? MISSING : typeof folder === 'function' ? folder() : folder)),
        readJson: vi.fn(async (p: string) =>
          p.endsWith('known_marketplaces.json') ? json({ mkt: {} }) : json({ plugins: [{ name: 'alpha' }, { name: 'beta' }] }),
        ),
      },
      plugins: { list: vi.fn(list), onInstallProgress: vi.fn(() => () => {}) },
    })
  }

  it('toasts once when plugins.list rejects and keeps the ids from the plugins folder', async () => {
    installPlugins(listing(PLUGINS, ['alpha']), () => Promise.reject(new Error('EACCES')))
    await render(<PluginsLibrary />)
    expect(errorToast.mock.calls).toEqual([['Plugins library: could not read the installed plugins: EACCES']])
    expect(isInstalled('alpha')).toBe(true)
    expect(isInstalled('beta')).toBe(false)
  })

  it('toasts once when the plugins folder cannot be listed and keeps the plugins from plugins.list', async () => {
    installPlugins({ ...MISSING, ok: false, error: 'EACCES' }, async () => [{ name: 'beta', enabled: true }])
    await render(<PluginsLibrary />)
    expect(errorToast.mock.calls).toEqual([['Plugins library: could not read the plugins folder: EACCES']])
    expect(isInstalled('beta')).toBe(true)
    expect(isInstalled('alpha')).toBe(false)
  })

  it('toasts once when listing the plugins folder rejects and keeps the plugins from plugins.list', async () => {
    installPlugins(() => Promise.reject(new Error('ipc down')), async () => [{ name: 'beta', enabled: true }])
    await render(<PluginsLibrary />)
    expect(errorToast.mock.calls).toEqual([['Plugins library: could not read the plugins folder: ipc down']])
    expect(isInstalled('beta')).toBe(true)
  })

  it('gives one toast, not two, when both reads fail', async () => {
    installPlugins({ ...MISSING, ok: false, error: 'EACCES' }, () => Promise.reject(new Error('EIO')))
    await render(<PluginsLibrary />)
    expect(errorToast.mock.calls).toEqual([
      ['Plugins library: could not read the plugins folder: EACCES; could not read the installed plugins: EIO'],
    ])
    expect(anyInstalled()).toBe(false)
  })

  it('gives no toast and nothing installed when the plugins folder does not exist', async () => {
    installPlugins(MISSING, async () => [])
    await render(<PluginsLibrary />)
    expect(container.textContent).toContain('alpha')
    expect(errorToast).not.toHaveBeenCalled()
    expect(anyInstalled()).toBe(false)
  })
})
