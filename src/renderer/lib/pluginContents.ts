/**
 * What an installed plugin contains, read from its own install dir (the `installPath` recorded in
 * `installed_plugins.json`): manifest, commands, agents, hooks, MCP servers and skills. The one reader
 * behind the Plugins tab and every other surface that lists a plugin's contents, so no two of them
 * count differently. Every read goes through `window.api.config`.
 */
import type { DirEntry } from '../../preload/api'
import { parseSkillMeta } from './skillFrontmatter'
import { resolveInstalledPluginSkillsDir, listPluginSkills, skillErrorsText } from './pluginSkills'
import type { SkillListError } from './listSkills'

export interface PluginManifest {
  name?: string
  version?: string
  description?: string
  author?: { name?: string } | string
  homepage?: string
  repository?: string
  license?: string
  /** Component declarations: a relative path, an array of paths, or (hooks/mcpServers) an inline object. */
  commands?: unknown
  agents?: unknown
  hooks?: unknown
  mcpServers?: unknown
}

export interface PluginRow {
  name: string
  path: string
  mtimeMs: number
  /** Manifest path is `.claude-plugin/plugin.json` per docs; legacy installs use `plugin.json`. */
  hasManifest: boolean
  manifest: PluginManifest | null
  hasLsp: boolean
  monitors: number
  hooks: number
  agents: number
  commands: number
  skills: number
  binCount: number
  hasMcp: boolean
  /** Number of MCP servers the plugin adds; `hasMcp` is `mcpServers > 0`. */
  mcpServers: number
  /** Part of the `installed_plugins.json` key after `@`; the marketplace the plugin came from. */
  marketplace?: string
  /** `scope` of this install in `installed_plugins.json` (user / project / local). */
  scope?: string
  /** `name@marketplace` key shared with `plugins.list` / settings.json `enabledPlugins`. */
  key?: string
  /** User-scope enabled flag from `window.api.plugins.list`. */
  enabled?: boolean
  /** Set when inspecting this plugin's directory threw; the row is listed with this marker instead of failing the list. */
  error?: string
}

export interface AgentEntry {
  id: string
  name: string | null
  description: string | null
}

export interface McpEntry {
  id: string
  name: string
  description: string | null
}

/** Per-kind counts of what a plugin contains. */
export interface PluginContentsSummary {
  skills: number
  commands: number
  agents: number
  hooks: number
  mcpServers: number
}

/** The row listed in place of a plugin whose inspectPluginDir threw: zero counts plus the `error` marker. */
export function failedPluginRow(e: DirEntry, error: string): PluginRow {
  return {
    name: e.name, path: e.path, mtimeMs: e.mtimeMs, hasManifest: false, manifest: null, hasLsp: false,
    monitors: 0, hooks: 0, agents: 0, commands: 0, skills: 0, binCount: 0, hasMcp: false, mcpServers: 0, error,
  }
}

/** One Plugins-table row for a plugin install dir: its manifest plus a count of each component kind. */
export async function inspectPluginDir(e: DirEntry): Promise<PluginRow> {
  const { hasManifest, manifest } = await readPluginManifest(e.path)

  const [hasLsp, hasMonitorsFile] = await Promise.all([
    window.api.config.exists(`${e.path}/.lsp.json`),
    window.api.config.exists(`${e.path}/monitors/monitors.json`),
  ])

  let monitors = 0
  if (hasMonitorsFile) {
    const r = await window.api.config.readJson(`${e.path}/monitors/monitors.json`)
    if (Array.isArray(r.data)) monitors = r.data.length
    else if (r.data && typeof r.data === 'object' && Array.isArray((r.data as Record<string, unknown>).monitors)) {
      monitors = ((r.data as Record<string, unknown>).monitors as unknown[]).length
    }
  }

  const [comps, binList, skillsDir] = await Promise.all([
    resolvePluginComponents(e.path, manifest),
    listNames(`${e.path}/bin`, { filesOnly: true }),
    resolveInstalledPluginSkillsDir(e.path),
  ])
  const binCount = binList.names.length
  // Counts the readable skills only; the plugin's detail and the Skills tab report the unreadable ones.
  const skills = skillsDir ? (await listPluginSkills(skillsDir)).entries.length : 0

  return {
    name: e.name,
    path: e.path,
    mtimeMs: e.mtimeMs,
    hasManifest,
    manifest,
    hasLsp,
    monitors,
    hooks: comps.hooks,
    agents: comps.agentFiles.length,
    commands: comps.commandFiles.length,
    skills,
    binCount,
    hasMcp: comps.mcpServers.length > 0,
    mcpServers: comps.mcpServers.length,
  }
}

/**
 * The counts the Plugins table's contents column shows for an inspectPluginDir row (`mcpServers` counts the
 * servers behind its `mcp` flag) — the one place every plugin-contents surface takes its numbers from.
 */
export function summarizePluginContents(
  row: Pick<PluginRow, 'skills' | 'commands' | 'agents' | 'hooks' | 'mcpServers'>,
): PluginContentsSummary {
  return { skills: row.skills, commands: row.commands, agents: row.agents, hooks: row.hooks, mcpServers: row.mcpServers }
}

export interface JsonFileRead {
  /** False only when there is no such file; a file that is there but cannot be read has `error`. */
  exists: boolean
  data: unknown
  error: SkillListError | null
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** One JSON file. A missing file is no error; a rejected read, a read error or a body that does not parse is. */
export async function readJsonFile(path: string): Promise<JsonFileRead> {
  const failed = (error: string): JsonFileRead => ({ exists: true, data: null, error: { path, error } })
  try {
    const r = await window.api.config.readJson(path)
    if (r.error) return failed(r.error)
    if (!r.exists) return { exists: false, data: null, error: null }
    return r.parseError ? failed(String(r.parseError)) : { exists: true, data: r.data, error: null }
  } catch (e) {
    return failed(errorText(e))
  }
}

const readErrors = (reads: Array<{ error: SkillListError | null }>): SkillListError[] =>
  reads.flatMap((r) => (r.error ? [r.error] : []))

export interface ManifestResult {
  hasManifest: boolean
  manifest: PluginManifest | null
  /** Why a manifest that is there could not be read. */
  errors: SkillListError[]
}

/** Docs locate the manifest under `.claude-plugin/plugin.json`; some installs still use root-level `plugin.json`. */
export async function readPluginManifest(root: string): Promise<ManifestResult> {
  let r = await readJsonFile(`${root}/.claude-plugin/plugin.json`)
  if (!r.exists) r = await readJsonFile(`${root}/plugin.json`)
  return { hasManifest: r.exists, manifest: isRecord(r.data) ? (r.data as PluginManifest) : null, errors: readErrors([r]) }
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/**
 * Resolve a manifest-declared relative path against the plugin root. Returns null (one console.warn) when it
 * escapes the root; absolute paths are accepted only inside the root.
 */
function resolveInRoot(root: string, declared: string): string | null {
  const rel = declared.startsWith('/') ? (declared.startsWith(`${root}/`) ? declared.slice(root.length + 1) : null) : declared
  if (rel === null) return warnEscape(declared)
  const parts: string[] = []
  for (const seg of rel.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg !== '..') parts.push(seg)
    else if (parts.pop() === undefined) return warnEscape(declared)
  }
  return parts.length > 0 ? `${root}/${parts.join('/')}` : root
}

function warnEscape(declared: string): null {
  console.warn(`[plugins] ignoring manifest path outside the plugin root: ${declared}`)
  return null
}

/** A manifest component value as a list of path strings; wrong-typed values (and non-string items) yield none. */
function declaredPaths(v: unknown): string[] {
  if (typeof v === 'string') return [v]
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
}

/** Server map from `{ mcpServers: {...} }` or a bare map whose every value has a `command` or `url`. */
function parseMcpServers(data: unknown): Record<string, unknown> | null {
  if (!isRecord(data)) return null
  if (isRecord(data.mcpServers)) return data.mcpServers
  const values = Object.values(data)
  const bare = values.length > 0 && values.every((d) => isRecord(d) && (typeof d.command === 'string' || typeof d.url === 'string'))
  return bare ? data : null
}

/**
 * Individual hooks in a `hooks.json` body, with or without a wrapping `hooks` key. For a settings file pass its
 * `hooks` value, not the whole file: a body without that key is read as a bare event map.
 */
export function countHooks(data: unknown): number {
  if (!isRecord(data)) return 0
  const events = isRecord(data.hooks) ? data.hooks : data
  return Object.values(events).reduce<number>((acc, ev) => {
    if (!Array.isArray(ev)) return acc
    return acc + ev.reduce<number>((a, g) => a + (isRecord(g) && Array.isArray(g.hooks) ? g.hooks.length : 0), 0)
  }, 0)
}

/** One component kind's locations: the manifest's declared paths (resolved inside the root), then the default; deduped. */
function componentLocations(root: string, declared: unknown, fallback: string): string[] {
  const out = new Set<string>()
  for (const d of declaredPaths(declared)) {
    const p = resolveInRoot(root, d)
    if (p) out.add(p)
  }
  out.add(`${root}/${fallback}`)
  return [...out]
}

/** `.mcp.json` locations: the manifest's declared path(s) (an inline server object declares none), then the default. */
function mcpServerPaths(root: string, mcpDecl: unknown): string[] {
  return componentLocations(root, typeof mcpDecl === 'string' || Array.isArray(mcpDecl) ? mcpDecl : undefined, '.mcp.json')
}

/** Servers from an inline manifest object first, then each file in `mcpPaths` order; a name's first definition wins. */
async function readMcpServers(mcpDecl: unknown, mcpPaths: string[]): Promise<{ servers: McpEntry[]; errors: SkillListError[] }> {
  const reads = await Promise.all(mcpPaths.map(readJsonFile))
  const servers = new Map<string, McpEntry>()
  for (const body of [...(isRecord(mcpDecl) ? [mcpDecl] : []), ...reads.map((x) => x.data)]) {
    for (const [name, def] of Object.entries(parseMcpServers(body) ?? {})) {
      if (servers.has(name)) continue
      const command = isRecord(def) ? def.command : undefined
      const url = isRecord(def) ? def.url : undefined
      servers.set(name, {
        id: name,
        name,
        description: typeof command === 'string' ? command : typeof url === 'string' ? url : null,
      })
    }
  }
  return { servers: [...servers.values()], errors: readErrors(reads) }
}

export interface ResolvedComponents {
  commandFiles: string[]
  agentFiles: string[]
  hooks: number
  mcpServers: McpEntry[]
  /** The hooks files consulted: declared ones first, then the default. */
  hookPaths: string[]
  /** Every location consulted, for the live-reload watch. */
  sourcePaths: string[]
  /** What could not be read, by kind: component folders and JSON files (`.md` files are read by readMdEntries). */
  errors: Record<'commands' | 'agents' | 'hooks' | 'mcpServers', SkillListError[]>
}

/**
 * Components from the manifest's own declarations first, then the default locations, deduped by resolved path.
 * Parses defensively: a malformed manifest value is ignored, never thrown.
 */
export async function resolvePluginComponents(root: string, manifest: PluginManifest | null): Promise<ResolvedComponents> {
  const mdFiles = async (paths: string[]): Promise<{ files: string[]; errors: SkillListError[] }> => {
    const files = new Set<string>()
    const errors: SkillListError[] = []
    for (const p of paths) {
      if (p.endsWith('.md')) {
        files.add(p)
        continue
      }
      const { names, error } = await listNames(p, { filesOnly: true })
      if (error) errors.push(error)
      for (const n of names) if (n.endsWith('.md')) files.add(`${p}/${n}`)
    }
    return { files: [...files], errors }
  }

  const commandPaths = componentLocations(root, manifest?.commands, 'commands')
  const agentPaths = componentLocations(root, manifest?.agents, 'agents')
  const hookDecl = manifest?.hooks
  const hookPaths = componentLocations(root, typeof hookDecl === 'string' || Array.isArray(hookDecl) ? hookDecl : undefined, 'hooks/hooks.json')
  const mcpDecl = manifest?.mcpServers
  const mcpPaths = mcpServerPaths(root, mcpDecl)

  const [commands, agents, hookReads, mcp] = await Promise.all([
    mdFiles(commandPaths),
    mdFiles(agentPaths),
    Promise.all(hookPaths.map(readJsonFile)),
    readMcpServers(mcpDecl, mcpPaths),
  ])

  const hooks = [...(isRecord(hookDecl) ? [hookDecl] : []), ...hookReads.map((r) => r.data)].reduce<number>((n, b) => n + countHooks(b), 0)

  return {
    commandFiles: commands.files,
    agentFiles: agents.files,
    hooks,
    mcpServers: mcp.servers,
    hookPaths,
    sourcePaths: [...commandPaths, ...agentPaths, ...hookPaths, ...mcpPaths],
    errors: { commands: commands.errors, agents: agents.errors, hooks: readErrors(hookReads), mcpServers: mcp.errors },
  }
}

/**
 * The MCP servers a plugin adds, read from its install dir exactly as resolvePluginComponents reads them —
 * without listing its command/agent dirs or reading its hooks — and the manifest and MCP files that could
 * not be read.
 */
export async function listPluginMcpServers(installPath: string): Promise<{ servers: McpEntry[]; errors: SkillListError[] }> {
  const { manifest, errors: manifestErrors } = await readPluginManifest(installPath)
  const mcpDecl = manifest?.mcpServers
  const { servers, errors } = await readMcpServers(mcpDecl, mcpServerPaths(installPath, mcpDecl))
  return { servers, errors: [...manifestErrors, ...errors] }
}

/** Name + description of each `.md` component file (name defaults to the file's basename), and the files that could not be read. */
export async function readMdEntries(files: string[]): Promise<{ entries: AgentEntry[]; errors: SkillListError[] }> {
  const entries: AgentEntry[] = []
  const errors: SkillListError[] = []
  const reads = await Promise.all(
    files.map(async (path) => {
      try {
        return await window.api.config.readText(path)
      } catch (e) {
        return { exists: false, text: '', error: errorText(e) }
      }
    }),
  )
  files.forEach((path, i) => {
    const r = reads[i]
    if (r.error) errors.push({ path, error: r.error })
    else if (r.exists) {
      const meta = parseSkillMeta(r.text)
      const base = path.slice(path.lastIndexOf('/') + 1)
      entries.push({ id: path, name: meta.name ?? base.replace(/\.md$/, ''), description: meta.description })
    }
  })
  return { entries, errors }
}

/** The names in a folder. A missing folder is empty; one that could not be listed is empty with its `error`. */
async function listNames(
  path: string,
  opts: { filesOnly?: boolean; dirsOnly?: boolean },
): Promise<{ names: string[]; error: SkillListError | null }> {
  try {
    const r = await window.api.config.listDir(path, opts)
    if (!r.ok) return { names: [], error: { path, error: r.error ?? 'failed to list directory' } }
    return { names: r.entries.map((x) => x.name), error: null }
  } catch (e) {
    return { names: [], error: { path, error: errorText(e) } }
  }
}

/** The read failures of one plugin, by kind; leave out the kinds a screen does not show. */
export interface PluginReadErrors {
  manifest?: SkillListError[]
  commands?: SkillListError[]
  skills?: SkillListError[]
  agents?: SkillListError[]
  hooks?: SkillListError[]
  mcpServers?: SkillListError[]
}

const uniqueByPath = (errors: SkillListError[]): SkillListError[] => [...new Map(errors.map((e) => [e.path, e])).values()]

/** `<n> commands could not be read`; no count when a folder could not be listed, so the number is unknown. */
function mdErrorsText(errors: SkillListError[], one: string): string | null {
  if (errors.length === 0) return null
  if (errors.some((e) => !e.path.endsWith('.md'))) return `${one}s could not be read`
  return `${errors.length} ${one}${errors.length === 1 ? '' : 's'} could not be read`
}

/**
 * The could-not-read text for a plugin, such as `2 commands could not be read · hooks could not be read`, and
 * one `path: error` line per failure; null when everything read. A path reported twice for a kind counts once.
 * Hooks and MCP servers get no count: one unreadable file can hold any number of them.
 */
export function pluginReadErrorsText(root: string, failures: PluginReadErrors): { text: string; detail: string } | null {
  const of = (kind: keyof PluginReadErrors) => uniqueByPath(failures[kind] ?? [])
  const texts = [
    of('manifest').length > 0 ? 'manifest could not be read' : null,
    mdErrorsText(of('commands'), 'command'),
    skillErrorsText(of('skills'), `${root}/skills`),
    mdErrorsText(of('agents'), 'agent'),
    of('hooks').length > 0 ? 'hooks could not be read' : null,
    of('mcpServers').length > 0 ? 'MCP servers could not be read' : null,
  ].filter((t): t is string => t !== null)
  if (texts.length === 0) return null
  const { manifest = [], commands = [], skills = [], agents = [], hooks = [], mcpServers = [] } = failures
  const all = uniqueByPath([...manifest, ...commands, ...skills, ...agents, ...hooks, ...mcpServers])
  return { text: texts.join(' · '), detail: all.map((e) => `${e.path}: ${e.error}`).join('\n') }
}
