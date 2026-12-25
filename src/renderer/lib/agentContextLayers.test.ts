// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest'
import { computeAgentContext } from './agentContextLayers'

interface Opts {
  files?: Record<string, string>
  imports?: Record<string, string[]>
  reject?: string[]
  mem?: { on: boolean; text?: string }
  start?: { tokens: number; measuredAt: string } | null
}
function install(o: Opts = {}) {
  const files = o.files ?? {}
  ;(window as unknown as { api: unknown }).api = {
    config: {
      readText: vi.fn(async (p: string) => {
        if (o.reject?.includes(p)) throw new Error('boom')
        return { exists: p in files, text: files[p] ?? '', mtimeMs: 0, error: null }
      }),
      readJson: vi.fn(async () => ({ exists: false, raw: '', data: null, parseError: null, mtimeMs: 0, error: null })),
      listDir: vi.fn(async () => ({ ok: true, entries: [], error: null })),
      exists: vi.fn(async () => false),
      parseImports: vi.fn(async (p: string) => ({ ok: true, imports: (o.imports?.[p] ?? []).map((i) => ({ path: i, exists: i in files, sizeBytes: 0, tokenEstimate: 0, ok: true })) })),
    },
    memory: {
      list: vi.fn(async () => ({ entries: [], workspace: '', dir: '/m', autoMemoryEnabled: o.mem?.on ?? true, error: null })),
      read: vi.fn(async () => ({ content: o.mem?.text ?? '', exists: Boolean(o.mem?.text), mtimeMs: 0, bytes: 0, error: null })),
    },
    agents: { contextStart: vi.fn(async () => (o.start === undefined ? null : o.start)) },
  }
}
const base = { home: '/h', cwd: '/p', agent: null, pluginCount: 2, failingUserServers: 0 }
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
})
