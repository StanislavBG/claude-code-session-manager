/**
 * The four layers of an agent's context (Anthropic, Your system, Project,
 * This session) from real files plus the measured start. Never rejects: a
 * failed read becomes a line in `errors` and a "could not be read" row.
 */
import { CLAUDE_MD_SCOPES } from './scopes'
import { listSkillEntries } from './listSkills'
import { countHooks } from './pluginContents'

export interface AgentContextInput {
  home: string
  cwd: string | null
  agent: { name: string; path: string } | null
  failingUserServers: number
}
export interface AgentContextRow {
  key: string
  name: string
  detail: string
  tokens: number | null
  warning: string | null
  open: { face: 'home' | 'project'; tab: string } | null
}
export interface AgentContextLayer {
  key: 'anthropic' | 'system' | 'project' | 'session'
  label: string
  note: string
  rows: AgentContextRow[]
}
export interface AgentContext {
  totalTokens: number | null
  measuredAt: string | null
  remainderTokens: number | null
  layers: AgentContextLayer[]
  errors: string[]
}

const MEMORY_MAX_LINES = 200
const MEMORY_MAX_BYTES = 25 * 1024
const COULD_NOT = 'could not be read'
const tok = (text: string) => Math.round(text.length / 4)

/** The lines of a file; one final newline ends the last line, it does not start another. */
function linesOf(text: string): string[] {
  return text ? text.replace(/\n$/, '').split('\n') : []
}
const lineCount = (n: number) => `${n} line${n === 1 ? '' : 's'}`

/** The longest start of `text` that fits in `max` UTF-8 bytes, ending on a whole character. */
function cutToBytes(text: string, max: number): string {
  const bytes = new TextEncoder().encode(text)
  if (bytes.length <= max) return text
  let end = max
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end-- // 10xxxxxx = inside a character
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes.subarray(0, end))
}

export async function computeAgentContext(input: AgentContextInput): Promise<AgentContext> {
  const { home, cwd, agent, failingUserServers } = input
  const errors: string[] = []
  let tokenFailed = false
  let known = 0

  const fail = (what: string, carriesTokens: boolean) => {
    errors.push(`Could not read ${what}.`)
    if (carriesTokens) tokenFailed = true
  }
  const unreadable = (key: string, name: string, open: AgentContextRow['open']): AgentContextRow =>
    ({ key, name, detail: COULD_NOT, tokens: null, warning: null, open })
  const absent = (key: string, name: string, open: AgentContextRow['open']): AgentContextRow =>
    ({ key, name, detail: 'not present', tokens: null, warning: null, open })

  async function textFileRow(key: string, name: string, path: string, open: AgentContextRow['open'], withImports: boolean): Promise<AgentContextRow | null> {
    try {
      const res = await window.api.config.readText(path)
      if (res.error) throw new Error(res.error)
      if (!res.exists) return null
      let tokens = tok(res.text)
      let detail = lineCount(linesOf(res.text).length)
      if (withImports) {
        const imp = await window.api.config.parseImports(path)
        if (!imp.ok) throw new Error(imp.error)
        const found = imp.imports.filter((i) => i.exists)
        for (const i of found) {
          const r = await window.api.config.readText(i.path)
          if (r.error) throw new Error(r.error)
          tokens += tok(r.text)
        }
        if (found.length > 0) detail += ` · ${found.length} imported file${found.length === 1 ? '' : 's'}`
      }
      known += tokens
      return { key, name, detail, tokens, warning: null, open }
    } catch {
      fail(path, true)
      return unreadable(key, name, open)
    }
  }

  async function mcpRow(key: string, path: string, open: AgentContextRow['open'], failing: number): Promise<AgentContextRow> {
    try {
      const r = await window.api.config.readJson(path)
      if (r.error || r.parseError) throw new Error(r.error ?? r.parseError ?? '')
      const servers = (r.data as { mcpServers?: Record<string, unknown> } | null)?.mcpServers ?? {}
      const n = Object.keys(servers).length
      return {
        key, name: 'MCP servers', detail: n > 0 ? `${n} configured` : 'none configured', tokens: null,
        warning: failing > 0 ? `${failing} not connecting` : null, open,
      }
    } catch {
      fail(path, false)
      return unreadable(key, 'MCP servers', open)
    }
  }

  async function skillsRow(key: string, base: string, open: AgentContextRow['open']): Promise<AgentContextRow> {
    try {
      const { entries, errors: failed } = await listSkillEntries(base)
      if (failed.length > 0) throw new Error(failed[0].error)
      return { key, name: 'Skills', detail: entries.length > 0 ? `${entries.length} installed` : 'none installed', tokens: null, warning: null, open }
    } catch {
      fail(base, false)
      return unreadable(key, 'Skills', open)
    }
  }

  async function pluginsRow(key: string, open: AgentContextRow['open']): Promise<AgentContextRow> {
    try {
      const n = (await window.api.plugins.list()).filter((p) => p.enabled === true).length
      return { key, name: 'Plugins', detail: n > 0 ? `${n} enabled` : 'none enabled', tokens: null, warning: null, open }
    } catch {
      fail('the plugins list', false)
      return unreadable(key, 'Plugins', open)
    }
  }

  const homeOpen = (tab: string) => ({ face: 'home' as const, tab })
  const projOpen = (tab: string) => ({ face: 'project' as const, tab })

  // ── system
  const sysRows: AgentContextRow[] = []
  const userMd = await textFileRow('sys-claude-md', 'CLAUDE.md', CLAUDE_MD_SCOPES.resolve('user', home, null)!, homeOpen('claude-md'), true)
  sysRows.push(userMd ?? absent('sys-claude-md', 'CLAUDE.md', homeOpen('claude-md')))
  try {
    const r = await window.api.config.readText(`${home}/.claude/settings.json`)
    if (r.error) throw new Error(r.error)
    sysRows.push(r.exists
      ? { key: 'sys-settings', name: 'Settings', detail: 'model, permissions, output style', tokens: null, warning: null, open: homeOpen('settings') }
      : absent('sys-settings', 'Settings', homeOpen('settings')))
  } catch {
    fail(`${home}/.claude/settings.json`, false)
    sysRows.push(unreadable('sys-settings', 'Settings', homeOpen('settings')))
  }
  sysRows.push(await mcpRow('sys-mcp', `${home}/.claude.json`, homeOpen('mcp'), failingUserServers))
  sysRows.push(await skillsRow('sys-skills', `${home}/.claude/skills`, homeOpen('skills')))
  sysRows.push(await pluginsRow('sys-plugins', homeOpen('plugins')))
  if (agent) {
    const a = await textFileRow('sys-agent', `${agent.name}.md`, agent.path, homeOpen('agents'), false)
    sysRows.push(a ?? absent('sys-agent', `${agent.name}.md`, homeOpen('agents')))
  }

  // ── project
  const projRows: AgentContextRow[] = []
  if (cwd) {
    const pMd = await textFileRow('proj-claude-md', 'CLAUDE.md', CLAUDE_MD_SCOPES.resolve('project', home, cwd)!, projOpen('claude-md'), true)
    projRows.push(pMd ?? absent('proj-claude-md', 'CLAUDE.md', projOpen('claude-md')))
    const lMd = await textFileRow('proj-claude-local', 'CLAUDE.local.md', CLAUDE_MD_SCOPES.resolve('local', home, cwd)!, projOpen('claude-md'), true)
    if (lMd) projRows.push(lMd)
    try {
      const list = await window.api.memory.list({ cwd })
      if (list.error) throw new Error(list.error)
      if (!list.autoMemoryEnabled) {
        projRows.push({ key: 'proj-memory', name: 'Memory index', detail: 'off', tokens: null, warning: null, open: projOpen('memory') })
      } else {
        const m = await window.api.memory.read('MEMORY.md', { cwd })
        if (m.error) throw new Error(m.error)
        if (!m.exists) projRows.push(absent('proj-memory', 'Memory index', projOpen('memory')))
        else {
          const lines = linesOf(m.content)
          const text = cutToBytes(
            lines.length > MEMORY_MAX_LINES ? lines.slice(0, MEMORY_MAX_LINES).join('\n') : m.content,
            MEMORY_MAX_BYTES,
          )
          const cut = text.length < m.content.length
          const tokens = tok(text)
          known += tokens
          projRows.push({
            key: 'proj-memory', name: 'Memory index', tokens, warning: null, open: projOpen('memory'),
            detail: cut ? `first ${MEMORY_MAX_LINES} lines or 25 KB loaded; file is larger` : lineCount(lines.length),
          })
        }
      }
    } catch {
      fail('the memory index', true)
      projRows.push(unreadable('proj-memory', 'Memory index', projOpen('memory')))
    }
    projRows.push(await mcpRow('proj-mcp', `${cwd}/.mcp.json`, projOpen('mcp'), 0))
    projRows.push(await skillsRow('proj-skills', `${cwd}/.claude/skills`, projOpen('skills')))
    try {
      const r = await window.api.config.readText(`${cwd}/.claude/settings.json`)
      if (r.error) throw new Error(r.error)
      // Bad JSON throws here, so the row says it could not be read.
      const n = r.exists ? countHooks((JSON.parse(r.text) as { hooks?: unknown } | null)?.hooks) : 0
      projRows.push({ key: 'proj-hooks', name: 'Hooks', detail: n > 0 ? `${n} hook${n === 1 ? '' : 's'}` : 'none configured', tokens: null, warning: null, open: projOpen('settings') })
    } catch {
      fail(`${cwd}/.claude/settings.json`, false)
      projRows.push(unreadable('proj-hooks', 'Hooks', projOpen('settings')))
    }
  }

  // ── measured start
  let totalTokens: number | null = null
  let measuredAt: string | null = null
  if (cwd) {
    try {
      const s = await window.api.agents.contextStart({ cwd, agentType: agent ? agent.name : undefined })
      if (s) { totalTokens = s.tokens; measuredAt = s.measuredAt }
    } catch {
      errors.push('Could not read the measured context start.')
      tokenFailed = true
    }
  }
  const remainderTokens = totalTokens === null || tokenFailed || known > totalTokens ? null : totalTokens - known

  const layers: AgentContextLayer[] = [
    { key: 'anthropic', label: 'Anthropic', note: 'Built into Claude Code', rows: [
      { key: 'anthropic-claude-code', name: 'Claude Code', detail: 'its own instructions, built-in tools, tool, server and skill descriptions, and your message', tokens: remainderTokens, warning: null, open: null },
    ] },
    { key: 'system', label: 'Your system', note: 'Applies to every project', rows: sysRows },
  ]
  if (cwd) layers.push({ key: 'project', label: 'Project', note: 'Applies in this project', rows: projRows })
  layers.push({ key: 'session', label: 'This session', note: 'Set when the session starts', rows: [
    { key: 'session-goal', name: 'Mission and goal', detail: 'the opening prompt', tokens: null, warning: null, open: null },
  ] })

  return { totalTokens: cwd ? totalTokens : null, measuredAt: cwd ? measuredAt : null, remainderTokens: cwd ? remainderTokens : null, layers, errors }
}
