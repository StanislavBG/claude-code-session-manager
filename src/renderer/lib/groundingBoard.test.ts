// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { computeGroundingBoard, summarizeGroundingBoard, type GroundingGroup } from './groundingBoard'
import type { DelegationReadiness } from '../../preload/api'

function installApi(overrides: {
  readText?: Record<string, { exists: boolean; text: string; error?: string }>
  listDir?: Record<string, { ok: boolean; entries: Array<{ name: string; path?: string }> }>
  readJson?: Record<string, unknown>
  exists?: Record<string, boolean>
  branch?: string | null
  worktreeDisabled?: boolean
  omitPromptSessions?: boolean
} = {}) {
  const readText = vi.fn(async (path: string) => {
    const hit = overrides.readText?.[path]
    return { exists: Boolean(hit?.exists), text: hit?.text ?? '', mtimeMs: 0, error: hit?.error ?? null }
  })
  const listDir = vi.fn(async (path: string) => {
    const hit = overrides.listDir?.[path]
    return { ok: hit ? hit.ok : true, entries: (hit?.entries ?? []).map((e) => ({ ...e, path: e.path ?? `${path}/${e.name}` })), error: null }
  })
  const readJson = vi.fn(async (path: string) => ({
    exists: true, raw: '', data: overrides.readJson?.[path] ?? null, parseError: null, mtimeMs: 0, error: null,
  }))
  const exists = vi.fn(async (path: string) => overrides.exists?.[path] ?? false)
  ;(window as unknown as { api: unknown }).api = {
    config: { readText, listDir, readJson, exists },
    app: { gitBranch: vi.fn(async () => overrides.branch ?? null) },
    ...(overrides.omitPromptSessions
      ? {}
      : {
          promptSessions: {
            getWorktreeDisabled: vi.fn(async () => ({ disabled: overrides.worktreeDisabled ?? false })),
          },
        }),
  }
}

beforeEach(() => {
  installApi()
})

describe('computeGroundingBoard', () => {
  it('returns system/project/local groups in order', async () => {
    const groups = await computeGroundingBoard({
      home: '/home/bilko',
      cwd: '/home/bilko/Projects/alpha',
      agentPersonaPath: null,
      agentPersonaName: null,
      openTerminalTabsInProject: 0,
      otherEpicsInProject: 0,
    })
    expect(groups.map((g) => g.key)).toEqual(['system', 'project', 'local'])
  })

  it('marks a present CLAUDE.md with real line count and an absent one as not present', async () => {
    installApi({
      readText: {
        '/home/bilko/.claude/CLAUDE.md': { exists: true, text: `${'x'.repeat(2000)}\nline2\nline3` },
      },
    })
    const groups = await computeGroundingBoard({
      home: '/home/bilko',
      cwd: '/home/bilko/Projects/alpha',
      agentPersonaPath: null,
      agentPersonaName: null,
      openTerminalTabsInProject: 0,
      otherEpicsInProject: 0,
    })
    const system = groups.find((g) => g.key === 'system')!
    const claudeMd = system.items.find((i) => i.name === 'CLAUDE.md')!
    expect(claudeMd.present).toBe(true)
    expect(claudeMd.detail).toContain('3 lines')
    expect(claudeMd.tokK).toBeGreaterThan(0)

    const project = groups.find((g) => g.key === 'project')!
    const projClaudeMd = project.items.find((i) => i.name === 'CLAUDE.md')!
    expect(projClaudeMd.present).toBe(false)
  })

  it("says 'no persona' (not 'default persona') when no agent is chosen", async () => {
    const groups = await computeGroundingBoard({
      home: '/home/bilko',
      cwd: '/home/bilko/Projects/alpha',
      agentPersonaPath: null,
      agentPersonaName: null,
      openTerminalTabsInProject: 0,
      otherEpicsInProject: 0,
    })
    const row = groups.find((g) => g.key === 'system')!.items.find((i) => i.name === 'agents/*.md')!
    expect(row.detail).toContain('no persona')
    expect(row.detail).not.toContain('default persona')
  })

  it('marks the selected persona file as locked and required', async () => {
    installApi({
      readText: { '/home/bilko/.claude/agents/builder.md': { exists: true, text: 'You are the builder.' } },
    })
    const groups = await computeGroundingBoard({
      home: '/home/bilko',
      cwd: '/home/bilko/Projects/alpha',
      agentPersonaPath: '/home/bilko/.claude/agents/builder.md',
      agentPersonaName: 'builder',
      openTerminalTabsInProject: 0,
      otherEpicsInProject: 0,
    })
    const system = groups.find((g) => g.key === 'system')!
    const personaRow = system.items.find((i) => i.name === 'agents/builder.md')!
    expect(personaRow.locked).toBe(true)
    expect(personaRow.present).toBe(true)
  })

  it('reports real open-tab and other-epic counts passed in, never fabricated', async () => {
    const groups = await computeGroundingBoard({
      home: '/home/bilko',
      cwd: '/home/bilko/Projects/alpha',
      agentPersonaPath: null,
      agentPersonaName: null,
      openTerminalTabsInProject: 2,
      otherEpicsInProject: 3,
    })
    const local = groups.find((g) => g.key === 'local')!
    expect(local.items.find((i) => i.name.startsWith('open Terminal tabs'))?.name).toBe('open Terminal tabs · 2')
    expect(local.items.find((i) => i.name.startsWith('other Epics'))?.name).toBe('other Epics · 3')
  })

  it('reports Epic isolation as present when the project is a git repo and the toggle is off', async () => {
    installApi({ branch: 'main', worktreeDisabled: false })
    const groups = await computeGroundingBoard({
      home: '/home/bilko',
      cwd: '/home/bilko/Projects/alpha',
      agentPersonaPath: null,
      agentPersonaName: null,
      openTerminalTabsInProject: 0,
      otherEpicsInProject: 0,
    })
    const local = groups.find((g) => g.key === 'local')!
    const item = local.items.find((i) => i.name === 'Epic isolation')!
    expect(item.present).toBe(true)
    expect(item.detail).toContain('sm-epic')
  })

  it('reports Epic isolation as not present when the per-project toggle disables it', async () => {
    installApi({ branch: 'main', worktreeDisabled: true })
    const groups = await computeGroundingBoard({
      home: '/home/bilko',
      cwd: '/home/bilko/Projects/alpha',
      agentPersonaPath: null,
      agentPersonaName: null,
      openTerminalTabsInProject: 0,
      otherEpicsInProject: 0,
    })
    const local = groups.find((g) => g.key === 'local')!
    const item = local.items.find((i) => i.name === 'Epic isolation')!
    expect(item.present).toBe(false)
    expect(item.detail).toBe('disabled for this project')
  })

  it('reports Epic isolation as not present when the project is not a git repo', async () => {
    installApi({ branch: null })
    const groups = await computeGroundingBoard({
      home: '/home/bilko',
      cwd: '/home/bilko/Projects/alpha',
      agentPersonaPath: null,
      agentPersonaName: null,
      openTerminalTabsInProject: 0,
      otherEpicsInProject: 0,
    })
    const local = groups.find((g) => g.key === 'local')!
    const item = local.items.find((i) => i.name === 'Epic isolation')!
    expect(item.present).toBe(false)
    expect(item.detail).toContain('not a git repo')
  })

  it('degrades to "enabled" without throwing when window.api has no promptSessions surface at all', async () => {
    installApi({ branch: 'main', omitPromptSessions: true })
    const groups = await computeGroundingBoard({
      home: '/home/bilko',
      cwd: '/home/bilko/Projects/alpha',
      agentPersonaPath: null,
      agentPersonaName: null,
      openTerminalTabsInProject: 0,
      otherEpicsInProject: 0,
    })
    const local = groups.find((g) => g.key === 'local')!
    expect(local.items.find((i) => i.name === 'Epic isolation')?.present).toBe(true)
  })
})

describe('skills and MCP layers', () => {
  const input = {
    home: '/home/bilko', cwd: '/home/bilko/Projects/alpha', agentPersonaPath: null, agentPersonaName: null,
    openTerminalTabsInProject: 0, otherEpicsInProject: 0,
  }

  it('counts only folders containing SKILL.md', async () => {
    installApi({
      listDir: { '/home/bilko/.claude/skills': { ok: true, entries: [{ name: 'real' }, { name: 'empty' }] } },
      readText: { '/home/bilko/.claude/skills/real/SKILL.md': { exists: true, text: '# real' } },
    })
    const groups = await computeGroundingBoard(input)
    const item = groups.find((g) => g.key === 'system')!.items.find((i) => i.name === 'skills/')!
    expect(item.detail).toBe('1 installed')
  })

  it('reports no skills when no folder has SKILL.md', async () => {
    installApi({ listDir: { '/home/bilko/.claude/skills': { ok: true, entries: [{ name: 'empty' }] } } })
    const groups = await computeGroundingBoard(input)
    const item = groups.find((g) => g.key === 'system')!.items.find((i) => i.name === 'skills/')!
    expect(item.present).toBe(false)
  })

  const SKILLS = '/home/bilko/.claude/skills'
  const skillsItem = async () =>
    (await computeGroundingBoard(input)).find((g) => g.key === 'system')!.items.find((i) => i.name === 'skills/')!

  it("stays 'no skills installed' when the skills folder does not exist", async () => {
    // config.listDir answers ENOENT with ok: true and no entries.
    installApi()
    expect(await skillsItem()).toMatchObject({ detail: 'no skills installed', present: false })
  })

  it("says 'could not be read' when the skills folder cannot be listed", async () => {
    installApi({ listDir: { [SKILLS]: { ok: false, entries: [] } } })
    expect(await skillsItem()).toMatchObject({ detail: 'could not be read', present: false, tokK: 0 })
  })

  it('counts what was read and what was not', async () => {
    installApi({
      listDir: { [SKILLS]: { ok: true, entries: [{ name: 'good' }, { name: 'bad' }] } },
      readText: {
        [`${SKILLS}/good/SKILL.md`]: { exists: true, text: '# good' },
        [`${SKILLS}/bad/SKILL.md`]: { exists: false, text: '', error: 'EACCES' },
      },
    })
    expect(await skillsItem()).toMatchObject({ detail: '1 installed, 1 could not be read', present: true })
  })

  it('reports ~/.claude.json servers under System and .mcp.json servers under Project', async () => {
    installApi({
      readJson: {
        '/home/bilko/.claude.json': { mcpServers: { userSrv: {} } },
        '/home/bilko/Projects/alpha/.mcp.json': { mcpServers: { projA: {}, projB: {} } },
      },
    })
    const groups = await computeGroundingBoard(input)
    const sys = groups.find((g) => g.key === 'system')!.items.find((i) => i.name.startsWith('mcp servers'))!
    const proj = groups.find((g) => g.key === 'project')!.items.find((i) => i.name.startsWith('mcp servers'))!
    expect(sys.name).toBe('mcp servers · 1')
    expect(sys.detail).toBe('userSrv')
    expect(proj.name).toBe('mcp servers · 2')
    expect(proj.detail).toBe('projA, projB')
  })
})

describe('project hooks row', () => {
  const hooksRow = async (text?: string) => {
    installApi({ readText: text === undefined ? {} : { '/p/.claude/settings.json': { exists: true, text } } })
    const groups = await computeGroundingBoard({
      home: '/h', cwd: '/p', agentPersonaPath: null, agentPersonaName: null, openTerminalTabsInProject: 0, otherEpicsInProject: 0,
    })
    return groups.find((g) => g.key === 'project')!.items.find((i) => i.name.startsWith('hooks'))!
  }

  it('counts individual hooks, not matcher groups', async () => {
    const h = { type: 'command', command: 'x' }
    const text = JSON.stringify({
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [h, h] }, { matcher: 'Edit', hooks: [h] }], Stop: [{ hooks: [h, h] }] },
    })
    expect(await hooksRow(text)).toMatchObject({ name: 'hooks · 5', present: true })
  })

  it.each([
    ['a missing file', undefined],
    ['bad JSON', '{ "hooks": '],
    ['a null body', 'null'],
    ['a wrong-typed hooks value', '{"hooks":"x"}'],
    ['a file without hooks, even when another key looks like an event', '{"other":[{"hooks":[{},{}]}]}'],
  ])('counts 0 for %s', async (_, text) => {
    expect(await hooksRow(text)).toMatchObject({ name: 'hooks', detail: 'none configured', present: false })
  })
})

describe('summarizeGroundingBoard', () => {
  const groups: GroundingGroup[] = [
    { key: 'system', label: 'System', path: '~/.claude/', items: [{ name: 'CLAUDE.md', detail: '', tokK: 0, present: true }] },
  ]
  const passingReadiness: DelegationReadiness = { ok: true, checks: [{ id: 'scheduler-mcp', label: 'Scheduler MCP server registered', ok: true, detail: '', fix: null, fixAction: null }] }
  const failingReadiness: DelegationReadiness = {
    ok: false,
    checks: [
      { id: 'scheduler-mcp', label: 'Scheduler MCP server registered', ok: false, detail: '', fix: 'claude mcp add ...', fixAction: null },
      { id: 'dev-plugin', label: 'session-manager-dev plugin enabled', ok: true, detail: '', fix: null, fixAction: null },
    ],
  }

  it('is unchanged when readiness is omitted', () => {
    expect(summarizeGroundingBoard(groups)).toBe('Grounding: System (CLAUDE.md)')
  })

  it('is unchanged when every readiness check passes', () => {
    expect(summarizeGroundingBoard(groups, passingReadiness)).toBe('Grounding: System (CLAUDE.md)')
  })

  it('appends only the failing check labels, as one line, when a check fails', () => {
    const result = summarizeGroundingBoard(groups, failingReadiness)
    expect(result).toBe('Grounding: System (CLAUDE.md) · NOT delegation-ready: Scheduler MCP server registered')
    expect(result).not.toContain('\n')
    expect(result).not.toContain('session-manager-dev plugin enabled')
  })

  it('is unchanged when readiness is null (probe failed / unknown)', () => {
    expect(summarizeGroundingBoard(groups, null)).toBe('Grounding: System (CLAUDE.md)')
  })
})

describe('context packs + persona label', () => {
  const base = {
    home: '/home/bilko', cwd: '/home/bilko/Projects/alpha', agentPersonaPath: null, agentPersonaName: null,
    openTerminalTabsInProject: 0, otherEpicsInProject: 0,
  }

  it('lists selected packs as a Local item and counts them in the summary', async () => {
    const groups = await computeGroundingBoard({
      ...base,
      packs: [{ id: 'ios', label: 'iOS / SwiftUI' }, { id: 'a11y', label: 'Accessibility' }],
    })
    const item = groups.find((g) => g.key === 'local')!.items.find((i) => i.name === 'Context packs')!
    expect(item.detail).toBe('iOS / SwiftUI, Accessibility')
    expect(item.present).toBe(true)
    expect(item.tokK).toBe(0)
    const summary = summarizeGroundingBoard(groups)
    expect(summary).toMatch(/Local \([^)]*packs · 2[^)]*\)/)
  })

  it('adds nothing when packs are absent or empty', async () => {
    for (const packs of [undefined, []]) {
      const groups = await computeGroundingBoard({ ...base, packs })
      expect(groups.find((g) => g.key === 'local')!.items.some((i) => i.name === 'Context packs')).toBe(false)
      const withoutKey = await computeGroundingBoard(base)
      expect(summarizeGroundingBoard(groups)).toBe(summarizeGroundingBoard(withoutKey))
      expect(summarizeGroundingBoard(groups)).not.toContain('packs')
    }
  })

  it('labels the persona as the role prompt for the selected agent', async () => {
    installApi({ readText: { '/home/bilko/.claude/agents/builder.md': { exists: true, text: 'You are the builder.' } } })
    const groups = await computeGroundingBoard({
      ...base, agentPersonaPath: '/home/bilko/.claude/agents/builder.md', agentPersonaName: 'builder',
    })
    const row = groups.find((g) => g.key === 'system')!.items.find((i) => i.name === 'agents/builder.md')!
    expect(row.detail).toBe('role prompt for the selected agent · required')
    expect(row.detail).not.toContain('system prompt')
  })
})
