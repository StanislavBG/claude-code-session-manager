/**
 * Real (never fabricated) context inventory for the New Epic "advanced"
 * grounding board — every row is backed by an actual file/dir read or a
 * value already tracked by an existing store, grouped the same way Claude
 * Code itself layers config: System (`~/.claude/`) < Project (`<cwd>/`,
 * checked in) < Local (`<cwd>/`, gitignored/per-machine). Read-only: the app
 * has no mechanism to make the `claude` CLI skip a file it would otherwise
 * discover, so this board is an inspector, not a control — see
 * NewEpicCard.tsx's grounding board for the UI that renders it.
 */

import { CLAUDE_MD_SCOPES, SETTINGS_SCOPES } from './scopes'
import { listSkillEntries } from './listSkills'
import type { DelegationReadiness } from '../../preload/api'

export interface GroundingItem {
  name: string
  detail: string
  /** Rough token estimate (chars/4), in thousands, 1 decimal. 0 when absent. */
  tokK: number
  present: boolean
  locked?: boolean
  /** How many entries this row stands for, when the summary names a count (Context packs). */
  count?: number
}

export interface GroundingGroup {
  key: 'system' | 'project' | 'local'
  label: string
  path: string
  items: GroundingItem[]
}

function estTokK(text: string): number {
  return Math.round((text.length / 4 / 1000) * 10) / 10
}

async function fileItem(path: string, name: string, presentDetail: (lines: number) => string): Promise<GroundingItem> {
  const res = await window.api.config.readText(path)
  if (!res.exists) return { name, detail: 'not present', tokK: 0, present: false }
  const lines = res.text ? res.text.split('\n').length : 0
  return { name, detail: presentDetail(lines), tokK: estTokK(res.text), present: true }
}

async function skillCountItem(base: string, name: string): Promise<GroundingItem> {
  // A folder that does not exist lists as empty with no error, so it stays 'no skills installed'.
  const { entries, errors } = await listSkillEntries(base)
  const count = entries.length
  if (count === 0) return { name, detail: errors.length > 0 ? 'could not be read' : 'no skills installed', tokK: 0, present: false }
  const failed = errors.length > 0 ? `, ${errors.length} could not be read` : ''
  return { name, detail: `${count} installed${failed}`, tokK: estTokK(entries.map((e) => e.name).join(' ')) + 0.1 * count, present: true }
}

function mcpItem(servers: Record<string, unknown>): GroundingItem {
  const count = Object.keys(servers).length
  return count > 0
    ? { name: `mcp servers · ${count}`, detail: Object.keys(servers).slice(0, 3).join(', '), tokK: 0.2 * count, present: true }
    : { name: 'mcp servers', detail: 'none configured', tokK: 0, present: false }
}

export function countHookRules(rawText: string): number {
  try {
    const parsed = JSON.parse(rawText) as { hooks?: Record<string, unknown> }
    const hooks = parsed.hooks ?? {}
    return Object.values(hooks).reduce((n: number, arr) => n + (Array.isArray(arr) ? arr.length : 0), 0)
  } catch {
    return 0
  }
}

export interface GroundingBoardInput {
  home: string
  cwd: string
  /** Absolute path to the selected Agent Library persona's .md file, if any. */
  agentPersonaPath: string | null
  agentPersonaName: string | null
  /** Real counts already available client-side — no extra IPC needed. */
  openTerminalTabsInProject: number
  otherEpicsInProject: number
  /**
   * Context packs selected for this Epic. Display only — the board is an
   * inspector, not a control; listing a pack here never loads it.
   */
  packs?: Array<{ id: string; label: string }>
}

const CONTEXT_PACKS_ITEM = 'Context packs'

export async function computeGroundingBoard(input: GroundingBoardInput): Promise<GroundingGroup[]> {
  const { home, cwd, agentPersonaPath, agentPersonaName, openTerminalTabsInProject, otherEpicsInProject, packs } = input
  const userClaudeMdPath = CLAUDE_MD_SCOPES.resolve('user', home, null)!
  const userSettingsPath = SETTINGS_SCOPES.resolve('user', home, null)!
  const projectClaudeMdPath = CLAUDE_MD_SCOPES.resolve('project', home, cwd)!
  const localClaudeMdPath = CLAUDE_MD_SCOPES.resolve('local', home, cwd)!
  const projectSettingsPath = SETTINGS_SCOPES.resolve('project', home, cwd)!

  const [
    userClaudeMd,
    userSettingsText,
    userSkills,
    personaFile,
    projectClaudeMd,
    projectSkills,
    userClaudeJson,
    projectMcpJson,
    projectSettingsText,
    briefPresent,
    localClaudeMd,
    branch,
    worktreeIsolationDisabled,
  ] = await Promise.all([
    fileItem(userClaudeMdPath, 'CLAUDE.md', (n) => `global preferences · ${n} lines`),
    window.api.config.readText(userSettingsPath),
    skillCountItem(`${home}/.claude/skills`, 'skills/'),
    agentPersonaPath ? window.api.config.readText(agentPersonaPath) : Promise.resolve(null),
    fileItem(projectClaudeMdPath, 'CLAUDE.md', (n) => `${n} lines`),
    skillCountItem(`${cwd}/.claude/skills`, '.claude/skills/'),
    window.api.config.readJson(`${home}/.claude.json`),
    window.api.config.readJson(`${cwd}/.mcp.json`),
    window.api.config.readText(projectSettingsPath),
    window.api.config.exists(`${cwd}/session-manager-operations/project-brief/brief.json`),
    fileItem(localClaudeMdPath, 'CLAUDE.local.md', (n) => `personal notes · ${n} lines`),
    window.api.app.gitBranch(cwd),
    // Isolation not yet created for THIS Epic (it doesn't exist yet at
    // grounding-board render time — see the header comment) — this only
    // reports whether the capability is available/enabled for the project.
    // Optional-chained + caught: older test/mock harnesses stub only the
    // `config`/`app` slices of window.api, and a missing IPC surface here
    // must degrade to "enabled" (this item's real fallback below), never
    // throw and take the whole board down with it.
    Promise.resolve(window.api.promptSessions?.getWorktreeDisabled?.({ cwd })).then(
      (r) => r?.disabled ?? false,
      () => false,
    ),
  ])

  const userMcpServers = (userClaudeJson.data as { mcpServers?: Record<string, unknown> } | null)?.mcpServers ?? {}
  const projectMcpServers = (projectMcpJson.data as { mcpServers?: Record<string, unknown> } | null)?.mcpServers ?? {}
  const hookCount = countHookRules(projectSettingsText.text)

  const system: GroundingGroup = {
    key: 'system',
    label: 'System',
    path: '~/.claude/',
    items: [
      userClaudeMd,
      { name: 'settings.json', detail: userSettingsText.exists ? 'model, permissions, output style' : 'not present', tokK: userSettingsText.exists ? estTokK(userSettingsText.text) : 0, present: userSettingsText.exists },
      userSkills,
      mcpItem(userMcpServers),
      personaFile
        ? { name: `agents/${agentPersonaName}.md`, detail: 'role prompt for the selected agent · required', tokK: estTokK(personaFile.text), present: personaFile.exists, locked: true }
        : { name: 'agents/*.md', detail: 'no agent selected — no persona', tokK: 0, present: false },
    ],
  }

  const project: GroundingGroup = {
    key: 'project',
    label: 'Project',
    path: `${cwd}/`,
    items: [
      projectClaudeMd,
      projectSkills,
      mcpItem(projectMcpServers),
      hookCount > 0
        ? { name: `hooks · ${hookCount}`, detail: 'from .claude/settings.json', tokK: 0.1 * hookCount, present: true }
        : { name: 'hooks', detail: 'none configured', tokK: 0, present: false },
      { name: 'Project brief', detail: briefPresent ? 'LLM-maintained scope + conventions' : 'not generated yet', tokK: briefPresent ? 2.0 : 0, present: briefPresent },
    ],
  }

  const local: GroundingGroup = {
    key: 'local',
    label: 'Local',
    path: `${cwd}/ · this machine only`,
    items: [
      localClaudeMd,
      { name: 'working tree', detail: branch ? `⎇ ${branch}` : 'not a git repo', tokK: 0, present: Boolean(branch) },
      openTerminalTabsInProject > 0
        ? { name: `open Terminal tabs · ${openTerminalTabsInProject}`, detail: 'other tabs on this project', tokK: 0, present: true }
        : { name: 'open Terminal tabs', detail: 'none open right now', tokK: 0, present: false },
      otherEpicsInProject > 0
        ? { name: `other Epics · ${otherEpicsInProject}`, detail: 'proposed/active in this project', tokK: 0, present: true }
        : { name: 'other Epics', detail: 'none yet in this project', tokK: 0, present: false },
      // Real project-level state (branch presence + the per-project toggle),
      // never this-specific-Epic's own worktree — that doesn't exist yet at
      // New Epic time (see gitWorktree.cjs's createEpicWorktree, called only
      // at the proposed->active transition).
      worktreeIsolationDisabled
        ? { name: 'Epic isolation', detail: 'disabled for this project', tokK: 0, present: false }
        : branch
          ? { name: 'Epic isolation', detail: 'git worktree per session (sm-epic/<id>)', tokK: 0, present: true }
          : { name: 'Epic isolation', detail: 'not available — not a git repo', tokK: 0, present: false },
      ...(packs && packs.length > 0
        ? [{ name: CONTEXT_PACKS_ITEM, detail: packs.map((p) => p.label).join(', '), tokK: 0, present: true, count: packs.length }]
        : []),
    ],
  }

  return [system, project, local]
}

/**
 * Compact one-line Input summary for the Epic's openingPrompt — the AIM
 * framework's "Input" axis stated explicitly, alongside Actor (agent framing
 * line) and Mission (tag template), instead of left to the `claude` CLI's own
 * silent file-discovery. Pure derivation over an already-computed board — no
 * extra fs/IPC reads beyond what the grounding board UI already performs.
 */
export function summarizeGroundingBoard(groups: GroundingGroup[], readiness?: DelegationReadiness | null): string {
  const parts = groups
    .map((g) => {
      const present = g.items
        .filter((i) => i.present)
        .map((i) => (g.key === 'local' && i.name === CONTEXT_PACKS_ITEM ? `packs · ${i.count ?? 0}` : i.name))
      return present.length ? `${g.label} (${present.join(', ')})` : null
    })
    .filter((s): s is string => s !== null)
  const base = parts.length ? `Grounding: ${parts.join(' · ')}` : 'Grounding: none detected'

  // Absence of a registered tool is otherwise invisible to the agent (it's
  // just missing from its tool list, with no error to catch) — state it as
  // an inventory fact here so the opening prompt names the gap instead of
  // silently omitting it. Unchanged when readiness is absent or all-green.
  const failing = readiness?.ok === false ? readiness.checks.filter((c) => !c.ok).map((c) => c.label) : []
  return failing.length ? `${base} · NOT delegation-ready: ${failing.join(', ')}` : base
}
