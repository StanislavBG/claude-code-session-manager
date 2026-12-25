import { describe, expect, it, vi } from 'vitest'
import { listPluginSkills } from '../pluginSkills'
import {
  countHooks,
  inspectPluginDir,
  listPluginMcpServers,
  pluginReadErrorsText,
  readMdEntries,
  readPluginManifest,
  resolvePluginComponents,
  summarizePluginContents,
} from '../pluginContents'

const ROOT = '/home/u/.claude/plugins/cache/mkt/demo/1.0.0'

/** A plugin dir held in memory behind a stub `window.api.config`: file path → text; directories are implied. */
function stubConfigApi(files: Record<string, string>) {
  const isDir = (p: string) => Object.keys(files).some((f) => f.startsWith(`${p}/`))
  const exists = vi.fn(async (p: string) => p in files || isDir(p))
  const readJson = vi.fn(async (p: string) => {
    if (!(p in files)) return { exists: false, parseError: false, data: null, mtimeMs: 0, error: null }
    return { exists: true, parseError: false, data: JSON.parse(files[p]) as unknown, mtimeMs: 0, error: null }
  })
  const readText = vi.fn(async (p: string) =>
    p in files ? { exists: true, text: files[p], mtimeMs: 0, error: null } : { exists: false, text: '', mtimeMs: 0, error: null },
  )
  const listDir = vi.fn(async (dir: string, opts: { filesOnly?: boolean; dirsOnly?: boolean } = {}) => {
    const children = new Map<string, boolean>()
    for (const f of Object.keys(files)) {
      if (!f.startsWith(`${dir}/`)) continue
      const rest = f.slice(dir.length + 1)
      const slash = rest.indexOf('/')
      children.set(slash < 0 ? rest : rest.slice(0, slash), slash >= 0)
    }
    const entries = [...children]
      .filter(([, d]) => (opts.filesOnly ? !d : opts.dirsOnly ? d : true))
      .map(([name, d]) => ({ name, path: `${dir}/${name}`, isDirectory: d, isFile: !d, mtimeMs: 0, size: 0 }))
    return { ok: true, error: null, entries }
  })
  ;(globalThis as unknown as { window: unknown }).window = { api: { config: { exists, readJson, readText, listDir } } }
  return { listDir, readText, readJson }
}

const json = (v: unknown) => JSON.stringify(v)

describe('pluginContents', () => {
  it('summarizes a plugin dir with the Plugins table counts and lists its .mcp.json server', async () => {
    stubConfigApi({
      [`${ROOT}/.claude-plugin/plugin.json`]: json({ name: 'demo', version: '1.0.0' }),
      [`${ROOT}/skills/alpha/SKILL.md`]: '---\nname: alpha\ndescription: First.\n---\nA\n',
      [`${ROOT}/skills/beta/SKILL.md`]: '---\nname: beta\ndescription: Second.\n---\nB\n',
      [`${ROOT}/commands/deploy.md`]: '---\ndescription: Ship it.\n---\n',
      [`${ROOT}/commands/notes.txt`]: 'not a command',
      [`${ROOT}/agents/reviewer.md`]: '---\nname: reviewer\ndescription: Reviews.\n---\n',
      [`${ROOT}/hooks/hooks.json`]: json({
        hooks: {
          PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'a' }, { type: 'command', command: 'b' }] }],
          Stop: [{ hooks: [{ type: 'command', command: 'c' }] }],
        },
      }),
      [`${ROOT}/.mcp.json`]: json({ mcpServers: { db: { command: 'npx', args: ['db-mcp'] } } }),
    })

    const row = await inspectPluginDir({ name: 'demo', path: ROOT, isDirectory: true, isFile: false, mtimeMs: 0, size: 0 })

    expect(summarizePluginContents(row)).toEqual({ skills: 2, commands: 1, agents: 1, hooks: 3, mcpServers: 1 })
    expect(row.hasMcp).toBe(true)
    expect(await listPluginMcpServers(ROOT)).toEqual({ servers: [{ id: 'db', name: 'db', description: 'npx' }], errors: [] })
  })

  it('keeps the row of a plugin with an unreadable skill, counting the readable ones and reporting nothing', async () => {
    const { readText } = stubConfigApi({
      [`${ROOT}/skills/alpha/SKILL.md`]: '---\nname: alpha\n---\nA\n',
      [`${ROOT}/skills/beta/SKILL.md`]: '---\nname: beta\n---\nB\n',
    })
    const read = readText.getMockImplementation()!
    const bad = `${ROOT}/skills/beta/SKILL.md`
    readText.mockImplementation(async (p) => {
      if (p === bad) throw new Error('EACCES')
      return read(p)
    })
    const logs = [vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')]

    const row = await inspectPluginDir({ name: 'demo', path: ROOT, isDirectory: true, isFile: false, mtimeMs: 0, size: 0 })

    expect(row).toMatchObject({ name: 'demo', skills: 1 })
    expect(row.error).toBeUndefined()
    for (const l of logs) {
      expect(l).not.toHaveBeenCalled()
      l.mockRestore()
    }
    const listed = await listPluginSkills(`${ROOT}/skills`)
    expect(listed.entries.map((e) => e.id)).toEqual(['alpha'])
    expect(listed.errors).toEqual([{ path: bad, error: 'EACCES' }])
  })

  it.each([
    ['a declared path', './config/servers.json'],
    ['an inline object', { api: { url: 'https://api.example.com/mcp' } }],
  ])('lists servers from %s exactly as resolvePluginComponents does, without listing component dirs', async (_, decl) => {
    const { listDir } = stubConfigApi({
      [`${ROOT}/.claude-plugin/plugin.json`]: json({ name: 'demo', mcpServers: decl }),
      [`${ROOT}/config/servers.json`]: json({ api: { url: 'https://api.example.com/mcp' } }),
      [`${ROOT}/.mcp.json`]: json({ mcpServers: { api: { command: 'shadowed' }, db: { command: 'npx' } } }),
    })

    const { servers, errors } = await listPluginMcpServers(ROOT)

    expect(servers).toEqual([
      { id: 'api', name: 'api', description: 'https://api.example.com/mcp' },
      { id: 'db', name: 'db', description: 'npx' },
    ])
    expect(errors).toEqual([])
    expect(listDir).not.toHaveBeenCalled()
    const { manifest } = await readPluginManifest(ROOT)
    expect((await resolvePluginComponents(ROOT, manifest)).mcpServers).toEqual(servers)
  })
})

describe('pluginContents read failures', () => {
  const MANIFEST = `${ROOT}/.claude-plugin/plugin.json`
  const HOOKS = `${ROOT}/hooks/hooks.json`
  const MCP = `${ROOT}/.mcp.json`
  const NO_ERRORS = { commands: [], agents: [], hooks: [], mcpServers: [] }
  type Stub = ReturnType<typeof stubConfigApi>

  /** The three ways one JSON file can fail; each is reported as `boom`. */
  const jsonFailures: Array<[string, (s: Stub, path: string) => void]> = [
    ['an error result', (s, path) => failJson(s, path, async () => ({ exists: false, parseError: null, data: null, mtimeMs: 0, error: 'boom' }))],
    ['a body that does not parse', (s, path) => failJson(s, path, async () => ({ exists: true, parseError: 'boom', data: null, mtimeMs: 0, error: null }))],
    ['a rejection', (s, path) => failJson(s, path, async () => Promise.reject(new Error('boom')))],
  ]
  function failJson({ readJson }: Stub, path: string, result: () => Promise<unknown>) {
    const read = readJson.getMockImplementation()!
    readJson.mockImplementation(async (p) => (p === path ? (result() as never) : read(p)))
  }

  it.each(jsonFailures)('returns the manifest, hooks and MCP files that failed with %s', async (_, fail) => {
    const s = stubConfigApi({ [`${ROOT}/commands/ok.md`]: 'x' })
    for (const p of [MANIFEST, HOOKS, MCP]) fail(s, p)
    expect(await readPluginManifest(ROOT)).toEqual({ hasManifest: true, manifest: null, errors: [{ path: MANIFEST, error: 'boom' }] })
    const comps = await resolvePluginComponents(ROOT, null)
    expect(comps.errors).toEqual({ ...NO_ERRORS, hooks: [{ path: HOOKS, error: 'boom' }], mcpServers: [{ path: MCP, error: 'boom' }] })
    expect(comps.commandFiles).toEqual([`${ROOT}/commands/ok.md`])
  })

  it('returns the folders that could not be listed: ok false and a rejection', async () => {
    const { listDir } = stubConfigApi({})
    listDir.mockImplementation(async (dir) => {
      if (dir === `${ROOT}/agents`) throw new Error('EIO')
      return { ok: false, error: 'EACCES', entries: [] } as never
    })
    const { errors } = await resolvePluginComponents(ROOT, null)
    expect(errors).toEqual({
      ...NO_ERRORS,
      commands: [{ path: `${ROOT}/commands`, error: 'EACCES' }],
      agents: [{ path: `${ROOT}/agents`, error: 'EIO' }],
    })
  })

  it('returns the .md files that failed beside the readable ones; a missing file is no failure', async () => {
    const { readText } = stubConfigApi({ '/p/ok.md': '---\nname: ok\n---\n' })
    const read = readText.getMockImplementation()!
    readText.mockImplementation(async (p) => {
      if (p === '/p/rejects.md') throw new Error('EIO')
      if (p === '/p/errors.md') return { exists: false, text: '', mtimeMs: 0, error: 'EACCES' } as never
      return read(p)
    })
    const r = await readMdEntries(['/p/errors.md', '/p/ok.md', '/p/missing.md', '/p/rejects.md'])
    expect(r.entries.map((e) => e.name)).toEqual(['ok'])
    expect(r.errors).toEqual([{ path: '/p/errors.md', error: 'EACCES' }, { path: '/p/rejects.md', error: 'EIO' }])
  })

  it('reports nothing for missing files and folders', async () => {
    stubConfigApi({})
    expect(await readPluginManifest(ROOT)).toEqual({ hasManifest: false, manifest: null, errors: [] })
    expect((await resolvePluginComponents(ROOT, null)).errors).toEqual(NO_ERRORS)
    expect(await listPluginMcpServers(ROOT)).toEqual({ servers: [], errors: [] })
  })

  it('keeps the list row and the MCP servers that read when others fail', async () => {
    const s = stubConfigApi({
      [MANIFEST]: json({ name: 'demo', mcpServers: './more.json' }),
      [`${ROOT}/commands/ok.md`]: 'x',
      [MCP]: json({ mcpServers: { db: { command: 'npx' } } }),
    })
    jsonFailures[2][1](s, `${ROOT}/more.json`)
    jsonFailures[2][1](s, HOOKS)
    const row = await inspectPluginDir({ name: 'demo', path: ROOT, isDirectory: true, isFile: false, mtimeMs: 0, size: 0 })
    expect(summarizePluginContents(row)).toEqual({ skills: 0, commands: 1, agents: 0, hooks: 0, mcpServers: 1 })
    expect(row).not.toHaveProperty('errors')
    expect(await listPluginMcpServers(ROOT)).toEqual({
      servers: [{ id: 'db', name: 'db', description: 'npx' }],
      errors: [{ path: `${ROOT}/more.json`, error: 'boom' }],
    })
  })

  it.each(jsonFailures)('listPluginMcpServers returns the manifest and MCP files that failed with %s', async (_, fail) => {
    const s = stubConfigApi({ [MCP]: json({ mcpServers: { db: { command: 'npx' } } }) })
    fail(s, MANIFEST)
    expect(await listPluginMcpServers(ROOT)).toEqual({
      servers: [{ id: 'db', name: 'db', description: 'npx' }],
      errors: [{ path: MANIFEST, error: 'boom' }],
    })
    fail(s, MCP)
    expect(await listPluginMcpServers(ROOT)).toEqual({
      servers: [],
      errors: [{ path: MANIFEST, error: 'boom' }, { path: MCP, error: 'boom' }],
    })
  })

  it('names each kind once, counts a path once, and gives no count for an unlistable folder', () => {
    const at = (path: string) => ({ path: `${ROOT}/${path}`, error: 'E' })
    expect(pluginReadErrorsText(ROOT, { commands: [], hooks: [] })).toBeNull()
    expect(
      pluginReadErrorsText(ROOT, {
        manifest: [at('plugin.json')],
        commands: [at('commands/a.md'), at('commands/b.md'), at('commands/a.md')],
        skills: [at('skills/x/SKILL.md')],
        agents: [at('agents'), at('extra/a.md')],
        hooks: [at('hooks/hooks.json'), at('hooks/hooks.json')],
        mcpServers: [at('.mcp.json')],
      })?.text,
    ).toBe(
      'manifest could not be read · 2 commands could not be read · 1 skill could not be read · agents could not be read · hooks could not be read · MCP servers could not be read',
    )
    expect(pluginReadErrorsText(ROOT, { hooks: [at('h.json'), at('h.json')] })?.detail).toBe(`${ROOT}/h.json: E`)
  })
})

describe('countHooks', () => {
  const events = { PreToolUse: [{ matcher: 'Bash', hooks: [{}, {}] }, { matcher: 'Edit', hooks: [{}] }], Stop: [{ hooks: [{}, {}] }] }

  it('counts each hook across events and matcher groups, wrapped or bare', () => {
    expect(countHooks({ hooks: events })).toBe(5)
    expect(countHooks(events)).toBe(5)
  })

  it.each([[undefined], [null], ['x'], [[]], [{}], [{ Stop: 'x' }], [{ Stop: [null, {}, { hooks: 'x' }] }]])('counts 0 for %j', (data) => {
    expect(countHooks(data)).toBe(0)
  })
})
