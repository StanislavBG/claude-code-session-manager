// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { McpServers } from '../McpServers'
import { useConfig } from '../../../state/config'
import { useToast } from '../../../state/toast'
import { useSessions } from '../../../state/sessions'
import { flushAsync } from '../../../testUtils/domFlush'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** FROM PLUGINS: the plugins that could not be read are named in one toast, and the readable servers still list. */

const HOME = '/home/test'
const none = { raw: '', exists: false, parseError: null, data: null, mtimeMs: 0, error: null }
const json = (data: unknown) => ({ ...none, raw: JSON.stringify(data), exists: true, data })
const unparsable = { ...none, exists: true, parseError: 'Unexpected token' }
const unreadable = { ...none, error: 'EACCES' }

const dir = (name: string) => `${HOME}/plugins/${name}`
const manifestOf = (name: string) => `${dir(name)}/.claude-plugin/plugin.json`
const mcpOf = (name: string) => `${dir(name)}/.mcp.json`
const plugin = (name: string, marketplace = 'mkt') => ({
  key: `${name}@${marketplace}`, name, marketplace, enabled: true, installPath: dir(name),
})
const servers = (...names: string[]) => json({ mcpServers: Object.fromEntries(names.map((n) => [n, { command: 'npx' }])) })

/** `reads`: path → readJson result; any other path is missing. `gate` holds back every plugin file read. */
function installApi(plugins: ReturnType<typeof plugin>[], reads: Record<string, unknown>, gate?: Promise<void>) {
  const list = vi.fn().mockResolvedValue(plugins)
  const readJson = vi.fn(async (p: string) => {
    if (p === `${HOME}/.claude.json`) return json({ mcpServers: {} })
    if (gate && p.startsWith(`${HOME}/plugins/`)) await gate
    return reads[p] ?? none
  })
  ;(window as unknown as { api: unknown }).api = {
    app: { homeDir: vi.fn().mockResolvedValue(HOME) },
    plugins: { list },
    config: {
      listDir: vi.fn().mockResolvedValue({ ok: true, error: null, entries: [] }),
      readText: vi.fn().mockResolvedValue({ text: '', exists: false, mtimeMs: 0, error: null }),
      readJson,
      watch: vi.fn(),
      unwatch: vi.fn(),
      onChanged: vi.fn(() => () => {}),
    },
    claudeConfig: { read: vi.fn().mockResolvedValue({ path: '', data: {} }) },
  }
  return { list, readJson }
}

let container: HTMLDivElement
let root: Root
let mounted = false

async function render(scope: 'user' | 'project' = 'user') {
  act(() => root.render(<McpServers scope={scope} />))
  mounted = true
  await flushAsync(30)
}

function unmount() {
  if (mounted) act(() => root.unmount())
  mounted = false
}

const errors = () => useToast.getState().history.filter((t) => t.kind === 'error').map((t) => t.message)
const rows = () =>
  [...container.querySelectorAll('[data-testid^="mcp-plugin-row-"]')].map((r) => r.getAttribute('data-testid')!.slice('mcp-plugin-row-'.length))

beforeEach(() => {
  useSessions.setState({ tabs: [], activeTabId: null })
  useConfig.setState({ files: {}, watchRefs: {} })
  useToast.setState({ toasts: [], history: [] })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  unmount()
  container.remove()
  delete (window as unknown as { api?: unknown }).api
})

describe('McpServers plugins that could not be read', () => {
  it.each([
    ['cannot be read', unreadable],
    ['does not parse', unparsable],
  ])('names a plugin whose manifest %s, and lists its servers and the others', async (_, failure) => {
    installApi([plugin('bad'), plugin('good')], {
      [manifestOf('bad')]: failure,
      [mcpOf('bad')]: servers('db'),
      [mcpOf('good')]: servers('web'),
    })
    await render()
    expect(errors()).toEqual(['Could not read the MCP servers of plugin bad'])
    expect(rows()).toEqual(['bad@mkt/db', 'good@mkt/web'])
  })

  it.each([
    ['cannot be read', unreadable],
    ['does not parse', unparsable],
  ])('names a plugin whose MCP file %s, and lists the servers its manifest declares', async (_, failure) => {
    installApi([plugin('bad')], {
      [manifestOf('bad')]: json({ name: 'bad', mcpServers: { inline: { command: 'npx' } } }),
      [mcpOf('bad')]: failure,
    })
    await render()
    expect(errors()).toEqual(['Could not read the MCP servers of plugin bad'])
    expect(rows()).toEqual(['bad@mkt/inline'])
  })

  it('gives one toast naming each plugin once', async () => {
    // `a` fails in both files and is installed twice.
    installApi([plugin('a'), plugin('a', 'other'), plugin('b'), plugin('good')], {
      [manifestOf('a')]: unparsable,
      [mcpOf('a')]: unreadable,
      [mcpOf('b')]: unparsable,
      [mcpOf('good')]: servers('web'),
    })
    await render()
    expect(errors()).toEqual(['Could not read the MCP servers of plugin a, b'])
    expect(rows()).toEqual(['good@mkt/web'])
  })

  it('gives no toast for a plugin with no MCP file or no manifest', async () => {
    installApi([plugin('no-mcp'), plugin('no-manifest'), plugin('empty')], {
      [manifestOf('no-mcp')]: json({ name: 'no-mcp' }),
      [mcpOf('no-manifest')]: servers('web'),
    })
    await render()
    expect(errors()).toEqual([])
    expect(rows()).toEqual(['no-manifest@mkt/web'])
  })

  it.each<[string, () => void | Promise<void>]>([
    ['the page closed', unmount],
    ['the scope changed', () => render('project')],
  ])('gives no toast when the load finishes after %s', async (_, leave) => {
    let open = () => {}
    const { readJson } = installApi([plugin('bad')], { [mcpOf('bad')]: unparsable }, new Promise<void>((r) => (open = r)))
    await render()
    expect(readJson).toHaveBeenCalledWith(manifestOf('bad'))
    await leave()
    open()
    await flushAsync(30)
    expect(readJson).toHaveBeenCalledWith(mcpOf('bad'))
    expect(errors()).toEqual([])
  })

  it('still reports a plugin list that could not be read', async () => {
    const { list } = installApi([], {})
    list.mockRejectedValue(new Error('ipc down'))
    await render()
    expect(errors()).toEqual(['Could not list plugin MCP servers: ipc down'])
  })
})
