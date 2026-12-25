// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest'
import { computeAgentContext } from './agentContextLayers'

interface Opts {
  files?: Record<string, string>
  imports?: Record<string, string[]>
  reject?: string[]
  mem?: { on: boolean; text?: string }
  start?: { tokens: number; measuredAt: string } | null
  badJson?: string[]
  badDirs?: string[]
  plugins?: Array<{ enabled: boolean }> | Error
}
function install(o: Opts = {}) {
  const files = o.files ?? {}
  ;(window as unknown as { api: unknown }).api = {
    config: {
      readText: vi.fn(async (p: string) => {
        if (o.reject?.includes(p)) throw new Error('boom')
        return { exists: p in files, text: files[p] ?? '', mtimeMs: 0, error: null }
      }),
      readJson: vi.fn(async (p: string) => {
        const bad = o.badJson?.includes(p) ?? false
        return { exists: bad, raw: '', data: null, parseError: bad ? 'Unexpected token' : null, mtimeMs: 0, error: null }
      }),
      listDir: vi.fn(async (p: string) => (o.badDirs?.includes(p)
        ? { ok: false, entries: [], error: 'EACCES' }
        : { ok: true, entries: [], error: null })),
      exists: vi.fn(async () => false),
      parseImports: vi.fn(async (p: string) => ({ ok: true, imports: (o.imports?.[p] ?? []).map((i) => ({ path: i, exists: i in files, sizeBytes: 0, tokenEstimate: 0, ok: true })) })),
    },
    memory: {
      list: vi.fn(async () => ({ entries: [], workspace: '', dir: '/m', autoMemoryEnabled: o.mem?.on ?? true, error: null })),
      read: vi.fn(async () => ({ content: o.mem?.text ?? '', exists: Boolean(o.mem?.text), mtimeMs: 0, bytes: 0, error: null })),
    },
    plugins: {
      list: vi.fn(async () => {
        if (o.plugins instanceof Error) throw o.plugins
        return o.plugins ?? []
      }),
    },
    agents: { contextStart: vi.fn(async () => (o.start === undefined ? null : o.start)) },
  }
}
const base = { home: '/h', cwd: '/p', agent: null, failingUserServers: 0 }
const row = (c: Awaited<ReturnType<typeof computeAgentContext>>, layer: string, key: string) =>
  c.layers.find((l) => l.key === layer)!.rows.find((r) => r.key === key)!

describe('computeAgentContext', () => {
  it('counts imports', async () => {
    install({ files: { '/h/.claude/CLAUDE.md': 'a'.repeat(400), '/x.md': 'b'.repeat(400) }, imports: { '/h/.claude/CLAUDE.md': ['/x.md', '/missing.md'] } })
    const c = await computeAgentContext(base)
    const r = row(c, 'system', 'sys-claude-md')
    expect(r.tokens).toBe(200)
    expect(r.detail).toContain('1 imported file')
  })
  it('has no project layer without cwd', async () => {
    install({ start: { tokens: 100, measuredAt: 't' } })
    const c = await computeAgentContext({ ...base, cwd: null })
    expect(c.layers.map((l) => l.key)).toEqual(['anthropic', 'system', 'session'])
    expect(c.totalTokens).toBeNull()
    expect(c.remainderTokens).toBeNull()
  })
  it('has null totals without a measurement', async () => {
    install()
    const c = await computeAgentContext(base)
    expect(c.totalTokens).toBeNull()
    expect(c.remainderTokens).toBeNull()
  })
  it('remainder null when known exceeds total', async () => {
    install({ files: { '/h/.claude/CLAUDE.md': 'a'.repeat(4000) }, start: { tokens: 10, measuredAt: 't' } })
    expect((await computeAgentContext(base)).remainderTokens).toBeNull()
  })
  it('computes the remainder', async () => {
    install({ files: { '/h/.claude/CLAUDE.md': 'a'.repeat(400) }, start: { tokens: 1000, measuredAt: 't' } })
    expect((await computeAgentContext(base)).remainderTokens).toBe(900)
  })
  it('warns on a failing MCP server', async () => {
    install()
    const c = await computeAgentContext({ ...base, failingUserServers: 1 })
    expect(row(c, 'system', 'sys-mcp').warning).toBe('1 not connecting')
  })
  it('shows automatic memory off', async () => {
    install({ mem: { on: false } })
    const r = row(await computeAgentContext(base), 'project', 'proj-memory')
    expect(r.detail).toBe('off')
    expect(r.tokens).toBeNull()
  })
  it('counts only the loaded part of an over-budget memory index', async () => {
    install({ mem: { on: true, text: Array(300).fill('x'.repeat(10)).join('\n') } })
    const r = row(await computeAgentContext(base), 'project', 'proj-memory')
    expect(r.tokens).toBe(Math.round((200 * 10 + 199) / 4))
    expect(r.detail).toContain('larger')
  })
  it('keeps other rows when one read rejects', async () => {
    install({ files: { '/p/CLAUDE.md': 'abcd' }, reject: ['/h/.claude/CLAUDE.md'], start: { tokens: 100, measuredAt: 't' } })
    const c = await computeAgentContext(base)
    const r = row(c, 'system', 'sys-claude-md')
    expect(r.detail).toBe('could not be read')
    expect(r.tokens).toBeNull()
    expect(c.errors).toHaveLength(1)
    expect(row(c, 'project', 'proj-claude-md').tokens).toBe(1)
    expect(c.remainderTokens).toBeNull()
  })
  it.each([
    ['system', 'sys-skills', '/h/.claude/skills'],
    ['project', 'proj-skills', '/p/.claude/skills'],
  ])('says the %s skills could not be read when the walker returns errors', async (layer, key, dir) => {
    install({ badDirs: [dir], start: { tokens: 100, measuredAt: 't' } })
    const c = await computeAgentContext(base)
    expect(row(c, layer, key)).toMatchObject({ detail: 'could not be read', tokens: null })
    expect(c.errors).toEqual([`Could not read ${dir}.`])
    expect(c.remainderTokens).toBe(100)
  })
  it('says plugins could not be read when the list rejects', async () => {
    install({ plugins: new Error('boom'), start: { tokens: 100, measuredAt: 't' } })
    const c = await computeAgentContext(base)
    expect(row(c, 'system', 'sys-plugins')).toMatchObject({ detail: 'could not be read', tokens: null })
    expect(c.errors).toEqual(['Could not read the plugins list.'])
    expect(c.remainderTokens).toBe(100)
  })
  it.each([
    ['1 enabled', [{ enabled: true }, { enabled: false }]],
    ['none enabled', [{ enabled: false }]],
    ['none enabled', []],
  ])('counts only enabled plugins: %s', async (detail, plugins) => {
    install({ plugins })
    const c = await computeAgentContext(base)
    expect(row(c, 'system', 'sys-plugins').detail).toBe(detail)
    expect(c.errors).toEqual([])
  })
  it.each([
    ['system', 'sys-mcp', '/h/.claude.json'],
    ['project', 'proj-mcp', '/p/.mcp.json'],
  ])('says the %s MCP file could not be read when it is malformed', async (layer, key, path) => {
    install({ badJson: [path] })
    const c = await computeAgentContext(base)
    expect(row(c, layer, key).detail).toBe('could not be read')
    expect(c.errors).toEqual([`Could not read ${path}.`])
  })
  it('says hooks could not be read for a malformed project settings.json; a missing one has none', async () => {
    install({ files: { '/p/.claude/settings.json': '{ "hooks": ' } })
    const bad = await computeAgentContext(base)
    expect(row(bad, 'project', 'proj-hooks').detail).toBe('could not be read')
    expect(bad.errors).toEqual(['Could not read /p/.claude/settings.json.'])
    install()
    const missing = await computeAgentContext(base)
    expect(row(missing, 'project', 'proj-hooks').detail).toBe('none configured')
    expect(missing.errors).toEqual([])
    for (const [text, detail] of [
      ['{"hooks":{"Stop":[{"hooks":[{}]}]}}', '1 hook'],
      ['{"hooks":{"PreToolUse":[{"hooks":[{},{}]},{"hooks":[{}]}],"Stop":[{"hooks":[{},{}]}]}}', '5 hooks'],
      ['{"hooks":{"Stop":[{}]}}', 'none configured'],
      ['{"other":[{"hooks":[{}]}]}', 'none configured'],
    ]) {
      install({ files: { '/p/.claude/settings.json': text } })
      expect(row(await computeAgentContext(base), 'project', 'proj-hooks').detail).toBe(detail)
    }
  })
  it('names what the leftover token count contains', async () => {
    install()
    expect(row(await computeAgentContext(base), 'anthropic', 'anthropic-claude-code').detail)
      .toBe('its own instructions, built-in tools, tool, server and skill descriptions, and your message')
  })
  // The three prefixes put the 25 KB edge at each position inside a 3-byte character.
  it.each(['', 'a', 'ab'])('cuts a memory index at 25 KB of UTF-8 without splitting a character (prefix %j)', async (prefix) => {
    const text = prefix + '€'.repeat(9000)
    expect(text.length).toBeLessThan(25 * 1024)
    install({ mem: { on: true, text } })
    const r = row(await computeAgentContext(base), 'project', 'proj-memory')
    expect(r.detail).toBe('first 200 lines or 25 KB loaded; file is larger')
    expect(r.tokens).toBe(Math.round((prefix.length + Math.floor((25 * 1024 - prefix.length) / 3)) / 4))
  })
  it.each([
    ['a', '1 line'],
    ['a\n', '1 line'],
    ['a\nb\n', '2 lines'],
  ])('counts lines without the final newline: %j', async (text, detail) => {
    install({ files: { '/p/CLAUDE.md': text }, mem: { on: true, text } })
    const c = await computeAgentContext(base)
    expect(row(c, 'project', 'proj-claude-md').detail).toBe(detail)
    expect(row(c, 'project', 'proj-memory').detail).toBe(detail)
  })
  it('loads a memory index of exactly 200 lines whole, and cuts at 201', async () => {
    install({ mem: { on: true, text: 'x\n'.repeat(200) } })
    expect(row(await computeAgentContext(base), 'project', 'proj-memory').detail).toBe('200 lines')
    install({ mem: { on: true, text: 'x\n'.repeat(201) } })
    expect(row(await computeAgentContext(base), 'project', 'proj-memory').detail).toContain('larger')
  })
})
