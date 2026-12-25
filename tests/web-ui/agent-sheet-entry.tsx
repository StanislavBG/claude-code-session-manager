// Bundle entry for the real-Chromium Agent character-sheet screenshot spec. Mounts the real Agents
// tab (AgentLibrary) over a stub window.api shaped like the design's sample data
// (session-manager-operations/design-mocks/agent-character-sheet/): 12 personas with loadout states
// (3 undecided, 7 equipped, 1 bare, 1 unbound) and an armory with built-ins, three MCP servers
// (one failing), two packs and risk marks. The claude page, Missions and Tools read the missions, hot
// keys and context files below (design-mocks/agents-missions-tools/). Nothing touches a real disk.
import { createRoot } from 'react-dom/client'
import { AgentLibrary } from '../../src/renderer/components/tabs/AgentLibrary'
import { useSessions, type SessionTab } from '../../src/renderer/state/sessions'
import { useLayout } from '../../src/renderer/state/layout'
import type { AgentContextStart, AgentMission, AgentPersona, DirEntry, ImportRef, InstalledPlugin, Macro, MemoryListResult, MemoryReadResult, ReadJsonResult, ReadTextResult } from '../../src/preload/api'

const HOME = '/home/user'
const CWD = `${HOME}/Projects/Self`
const now = Date.now()

type Loadout = 'undecided' | 'equipped' | 'bare' | 'unbound'
// [name, model, effort, loadout, tools, color, description]
const SPEC: Array<[string, string, string | null, Loadout, string[], string, string]> = [
  ['architect', 'opus', 'high', 'equipped', ['Read', 'Grep', 'Glob', 'Bash', 'Edit', 'Write'], '#8a5a1f', 'Designs the shape of a change before anyone builds it.'],
  ['bilko-ceo', 'opus', 'medium', 'unbound', ['*'], '#6b4e9b', "Sets the week's priorities for Bilko."],
  ['bilko-host-publisher', 'sonnet', 'low', 'equipped', ['Read', 'Bash', 'mcp__bilko-host__publish_static_project'], '#2f7d6b', 'Publishes finished pages and checks they load.'],
  ['blender-artist', 'sonnet', 'medium', 'equipped', ['Read', 'Bash', 'mcp__blender__execute_blender_code'], '#c2562b', 'Builds and renders 3D scenes from a brief.'],
  ['builder', 'sonnet', 'medium', 'equipped', ['Read', 'Grep', 'Glob', 'Bash', 'Edit', 'Write', 'mcp__blender__render_thumbnail_to_path'], '#3a6ea5', 'Implements a design end to end, with tests.'],
  ['competitive-analyst', 'sonnet', 'medium', 'undecided', [], '#a5493a', 'Compares a product with named rivals.'],
  ['competitive-researcher', 'haiku', 'low', 'bare', [], '#5b8a3a', 'Finds who else solves the problem.'],
  ['demo-video-builder', 'sonnet', 'medium', 'equipped', ['Read', 'Write', 'Bash'], '#b0407a', 'Turns a working feature into a short demo.'],
  ['dev-lead', 'opus', 'high', 'equipped', ['Read', 'Grep', 'Glob', 'Bash', 'Edit', 'Write'], '#2c5aa0', 'Executes one scoped PRD at a time, headless.'],
  ['validator', 'opus', 'high', 'equipped', ['Read', 'Grep', 'Glob', 'Bash'], '#7a7a2c', 'Validates a finished plan once, after its last PRD lands.'],
  ['page-history', 'sonnet', null, 'undecided', [], '#4a7f8c', 'Steward of the History page.'],
  ['kiln', 'opus', 'high', 'undecided', [], '#9a5b2e', 'Kiln idea sessions started by the Kiln runner.'],
]
const personas: AgentPersona[] = SPEC.map(([name, model, effort, loadout, tools, color, description], i): AgentPersona => ({
  name, description, model, tools, effort, loadout, agentCli: null, agentCliModel: null, color,
  tags: [], projects: [], action: null, actionLabel: null, title: null, seedVersion: null, executorOnly: false,
  path: `${HOME}/.claude/agents/${name}.md`, body: `You are ${name}. ${description}`,
  upgrade: name === 'architect'
    ? { installedVersion: 6, bundledVersion: 8, edited: true, bundledBody: `You are ${name}. Designs the shape of a change before it is built.\nAlways name the files a change will touch.` }
    : null,
  shadowedIn: i === 4 ? [{ project: 'Self', cwd: CWD }] : [],
}))

const item = (id: string, badges: Array<'risky' | 'banned' | 'floor'> = []) => ({ id, label: id, badges })
const armory = {
  builtins: [
    item('Agent', ['floor']), item('Skill', ['floor']), item('ToolSearch', ['floor']), item('TodoWrite', ['floor']),
    item('Read'), item('Grep'), item('Glob'), item('Bash', ['risky']),
    item('Edit'), item('Write'), item('WebFetch'), item('WebSearch'), item('Task', ['banned']),
  ],
  bundledSkills: [item('pdf'), item('docx')],
  mcpServers: [
    { ...item('session-manager-scheduler'), status: 'checked', scope: 'user', tools: ['project_home_write', 'project_page_write', 'scheduler_create_prd'].map((t) => item(`mcp__session-manager-scheduler__${t}`)) },
    { ...item('blender'), status: 'checked', scope: 'user', tools: ['execute_blender_code', 'get_objects_summary', 'render_thumbnail_to_path'].map((t) => item(`mcp__blender__${t}`, t === 'execute_blender_code' ? ['risky'] : [])) },
    { ...item('bilko-host'), status: 'not-checked', scope: 'user', tools: [] },
    { ...item('playwright'), status: 'failing', scope: 'user', tools: [] },
  ],
  packs: [
    { ...item('session-manager-dev'), skills: ['develop', 'builder', 'send-feedback'], source: 'plugin' },
    { ...item('apple-design'), skills: ['hig', 'sf-symbols'], source: 'plugin' },
  ],
  unpackedSkills: ['pdf', 'docx'],
  environments: [
    { name: 'headless-default', summary: 'OS sandbox · network: npm registry only · no web' },
    { name: 'validator-readonly', summary: 'OS sandbox · no network' },
    { name: 'open-web', summary: 'Open network · WebFetch + WebSearch on' },
  ],
  errors: [],
}

// [id, title, description, tools, mcpServers, packs] — the missions that ship with the app.
const SM_SERVER = 'session-manager-scheduler'
const READ_ONLY = ['Read', 'Grep', 'Glob', 'Bash']
const MISSION_SPEC: Array<[string, string, string, string[], string[], string[]]> = [
  ['dev-lead', 'Engineering — Software Engineer', 'Executes exactly one scoped PRD, start to finish.', [...READ_ONLY, 'Edit', 'Write'], [], ['session-manager-dev']],
  ['validator', 'Engineering — Plan Validator', 'Checks a finished plan and gives one verdict per PRD.', READ_ONLY, [], []],
  ['plan-reviewer', 'Engineering — Plan Reviewer', 'Reviews a queued plan before it starts.', READ_ONLY, [], []],
  ['demo-video-builder', 'Project Home — Demo Video', 'Makes a demo video for Project Home.',
    [...READ_ONLY, 'Edit', 'Write', ...['project_demo_video_write', 'project_video_write', 'project_character_write', 'project_video_read', 'project_voice_list'].map((t) => `mcp__${SM_SERVER}__${t}`)], [SM_SERVER], []],
]
const missions: AgentMission[] = MISSION_SPEC.map(([id, title, description, tools, mcpServers, packs]): AgentMission => ({
  id, title, description, tools, mcpServers, packs, loadout: 'equipped', source: 'mission',
  path: `/app/src/seed/missions/${id}.md`, body: `You are ${id}. ${description}`,
}))

const macro = (id: string, label: string, over: Partial<Macro>): Macro => ({
  id, label, agentName: 'sm', tag: 'feature', prompt: label, projects: ['*'], surface: 'sessions',
  createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', ...over,
})
const macros: Macro[] = [
  macro('demo-video', 'Demo Video', { tag: 'project-home-builder', surface: 'project-home', builtin: true, mission: 'demo-video-builder' }),
  macro('new-3d-asset', 'New 3D asset', { tag: 'art' }),
]

// What a session starts with: ~1k tokens of system files, ~9k of project files, 53k measured.
const filler = (chars: number, lines: number) => Array.from({ length: lines }, () => 'x'.repeat(Math.floor(chars / lines) - 1)).join('\n')
const MEMORY = filler(24_000, 143)
const SETTINGS = { model: 'opus[1m]', permissions: { allow: [], deny: [] } }
const TEXT: Record<string, string> = {
  [`${HOME}/.claude/CLAUDE.md`]: '@core.md',
  [`${HOME}/.claude/core.md`]: filler(4_000, 60),
  [`${HOME}/.claude/settings.json`]: JSON.stringify(SETTINGS),
  [`${HOME}/.claude/skills/pdf/SKILL.md`]: '---\nname: pdf\n---',
  [`${CWD}/CLAUDE.md`]: '@AGENTS.md',
  [`${CWD}/AGENTS.md`]: filler(12_000, 150),
  [`${CWD}/.claude/settings.json`]: JSON.stringify({ hooks: { PreToolUse: [{}, {}], Stop: [{}] } }),
  ...Object.fromEntries(personas.map((p) => [p.path, p.body])),
}
const JSON_FILES: Record<string, unknown> = {
  [`${HOME}/.claude/settings.json`]: SETTINGS,
  [`${HOME}/.claude.json`]: { mcpServers: Object.fromEntries([SM_SERVER, 'blender', 'bilko-host', 'playwright', 'gmail-bilko', 'n8n', 'sqlite'].map((n) => [n, {}])) },
}
const IMPORTS: Record<string, string> = {
  [`${HOME}/.claude/CLAUDE.md`]: `${HOME}/.claude/core.md`,
  [`${CWD}/CLAUDE.md`]: `${CWD}/AGENTS.md`,
}
const DIRS: Record<string, DirEntry[]> = {
  [`${HOME}/.claude/skills`]: [{ name: 'pdf', path: `${HOME}/.claude/skills/pdf`, isDirectory: true, isFile: false, mtimeMs: now, size: 0 }],
}
const readText = async (path: string): Promise<ReadTextResult> => ({ exists: path in TEXT, text: TEXT[path] ?? '', mtimeMs: 0, error: null, truncated: false })
const readJson = async (path: string): Promise<ReadJsonResult> => ({
  exists: path in JSON_FILES, raw: path in JSON_FILES ? JSON.stringify(JSON_FILES[path]) : '', data: JSON_FILES[path] ?? null, parseError: null, mtimeMs: 0, error: null,
})
const parseImports = async (path: string): Promise<{ ok: true; imports: ImportRef[] }> => {
  const target = IMPORTS[path]
  if (!target) return { ok: true, imports: [] }
  const size = TEXT[target].length
  return { ok: true, imports: [{ path: target, exists: true, sizeBytes: size, tokenEstimate: Math.round(size / 4), ok: true }] }
}
const contextStart = async (): Promise<AgentContextStart> => ({ tokens: 53_000, measuredAt: new Date(now).toISOString(), claudeSessionId: 'sample-session', model: 'claude-opus-4-5' })
const memoryList = async (): Promise<MemoryListResult> => ({
  entries: [{ name: 'MEMORY.md', path: `${HOME}/.claude/projects/self/memory/MEMORY.md`, mtimeMs: now, bytes: MEMORY.length }],
  workspace: 'self', dir: `${HOME}/.claude/projects/self/memory`, autoMemoryEnabled: true, error: null,
})
const memoryRead = async (): Promise<MemoryReadResult> => ({ content: MEMORY, exists: true, mtimeMs: now, bytes: MEMORY.length, error: null })
const plugins: InstalledPlugin[] = ['session-manager-dev', 'apple-design'].map((name): InstalledPlugin => ({
  key: `${name}@sample`, name, marketplace: 'sample', version: '1.0.0', scope: 'user', installPath: null, enabled: true,
}))

const ok = async () => ({ ok: true, error: null })
const api = {
  app: { homeDir: async () => HOME, cwd: async () => CWD, version: async () => '0.0.0', seedStatus: async () => null, gitBranch: async () => 'main' },
  localModels: { list: async () => ({ reachable: false, version: null, baseUrl: '', models: [], contextHint: null }) },
  agents: {
    listPersonas: async () => personas,
    armory: async () => armory,
    listMissions: async () => missions,
    contextStart,
    savePersona: async () => ({ ok: true, path: personas[0].path }),
    deletePersona: ok,
    takeBundledPersona: async () => ({ backupPath: `${HOME}/.claude/agents/architect.md.bak`, seedVersion: 8 }),
    dismissPersonaUpgrade: async () => ({ ok: true }),
    onChanged: () => () => {},
  },
  macros: { list: async () => macros, onChanged: () => () => {} },
  memory: { list: memoryList, read: memoryRead },
  plugins: { list: async () => plugins },
  toolRisk: { read: async () => ({ ok: true, marks: { 'Bash(git push:*)': 'public', 'Bash(rm:*)': 'irreversible', 'mcp__blender__execute_blender_code': 'confirm' } }) },
  claudeConfig: { read: async () => ({ ok: true, data: { permissions: { allow: [], deny: [] } } }) },
  environments: {
    list: async () => ({
      ok: true,
      environments: [
        { id: 'standard', label: 'Standard sandbox', default: true },
        { id: 'network-off', label: 'Network off', default: false },
        { id: 'open', label: 'Open', default: false },
      ],
    }),
  },
  models: {
    catalog: async () => ({
      aliases: ['haiku', 'sonnet', 'opus'], models: ['claude-haiku-4-5', 'claude-sonnet-4-5', 'claude-opus-4-5'],
      effortLevels: ['low', 'medium', 'high'], settingsEffortLevels: ['low', 'medium', 'high'], availableModels: null,
      claudeVersion: '2.0.0', probedAt: new Date(now).toISOString(),
      sources: { aliases: 'floor', models: 'floor', effortLevels: 'floor' }, degraded: false,
    }),
  },
  config: {
    listDir: async (path: string) => ({ ok: true, entries: DIRS[path] ?? [], error: null }),
    readText,
    readJson,
    parseImports,
    exists: async () => false,
    canWrite: async () => ({ ok: true }),
    writeJson: ok,
    watch: () => {}, unwatch: () => {}, onChanged: () => () => {},
  },
  agentCli: { detect: async () => [] },
  voice: { getTtsEnabled: async () => false },
  clipboard: { writeText: ok },
  shell: { open: ok },
}

// Unmodelled calls resolve harmlessly and are logged ('[stub-api]') so the spec can list them.
function fallback(target: any, path: string): any {
  return new Proxy(target, {
    get(t, k) {
      if (typeof k === 'symbol' || k in t) {
        const v = t[k as any]
        return v && typeof v === 'object' ? fallback(v, `${path}.${String(k)}`) : v
      }
      console.warn(`[stub-api] unmodelled window.api${path}.${String(k)}`)
      return fallback(async () => undefined, `${path}.${String(k)}`)
    },
  })
}
;(window as any).api = fallback(api, '')

const SELF_TAB: SessionTab = {
  id: 'tab-self', sessionId: 'tab-self', label: 'Self', cwd: CWD, pid: null, status: 'dormant',
  exitCode: null, startupCommand: null, presetId: null, generation: 0,
}
useLayout.setState({ navFace: 'home' })
useSessions.setState({ tabs: [SELF_TAB], activeTabId: SELF_TAB.id })

createRoot(document.getElementById('root')!).render(
  <div style={{ height: '100vh' }}>
    <AgentLibrary />
  </div>,
)
