import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
import { ALWAYS_ON_TOOLS, toolUsers } from './toolUsers'
import type { Armory, AgentMission, AgentPersona } from '../../preload/api'

const { HEADLESS_TOOL_FLOOR } = createRequire(import.meta.url)('../../main/lib/claude/personaToolScope.cjs') as { HEADLESS_TOOL_FLOOR: readonly string[] }

const armory = {
  builtins: [
    { id: 'Bash', label: 'Bash', badges: ['risky'] },
    { id: 'Read', label: 'Read', badges: [] },
    { id: 'Skill', label: 'Skill', badges: ['floor'] },
  ],
  mcpServers: [
    { id: 'zeta', label: 'zeta', badges: [], status: 'checked', scope: 'user', tools: [{ id: 'mcp__zeta__go', label: 'go', badges: ['risky'] }] },
    { id: 'alpha', label: 'alpha', badges: [], status: 'failing', scope: 'user', tools: [] },
  ],
  packs: [{ id: 'pk', label: 'pk', badges: [], skills: [] }],
} as unknown as Armory
const P = (o: Partial<AgentPersona>) => ({ tools: [], mcpServers: [], packs: [], ...o }) as AgentPersona
const M = (o: Partial<AgentMission>) => ({ tools: [], mcpServers: [], packs: [], ...o }) as AgentMission
const names = (r: { users: { name: string }[] }) => r.users.map((u) => u.name)

describe('toolUsers', () => {
  it('empty armory', () => {
    expect(toolUsers({ armory: null, personas: [], missions: [] })).toEqual({ servers: [], builtins: [], packs: [] })
  })
  it('claude first; undecided/unbound use everything; sorted rows', () => {
    const r = toolUsers({ armory, personas: [P({ name: 'u', loadout: 'undecided' }), P({ name: 'b', loadout: 'unbound' })], missions: [M({ id: 'm', loadout: 'unbound' })] })
    expect(r.servers.map((s) => s.label)).toEqual(['alpha', 'zeta'])
    expect(r.servers[0].users).toEqual([{ kind: 'agent', name: 'claude', builtin: true }, { kind: 'agent', name: 'b' }, { kind: 'agent', name: 'u' }, { kind: 'mission', name: 'm' }])
  })
  it('equipped rules', () => {
    const r = toolUsers({
      armory,
      personas: [P({ name: 'e', loadout: 'equipped', tools: ['Read', 'mcp__zeta__go'], packs: ['pk'], mcpServers: ['alpha'] })],
      missions: [M({ id: 'x', loadout: 'equipped', tools: ['Bash'] })],
    })
    const b = (id: string) => names(r.builtins.find((x) => x.id === id)!)
    expect(b('Read')).toEqual(['claude', 'e'])
    expect(b('Bash')).toEqual(['claude', 'x'])
    expect(b('Skill')).toEqual(['claude', 'e', 'x'])
    expect(names(r.servers.find((s) => s.id === 'zeta')!)).toEqual(['claude', 'e'])
    expect(names(r.servers.find((s) => s.id === 'alpha')!)).toEqual(['claude', 'e'])
    expect(names(r.packs[0])).toEqual(['claude', 'e'])
  })
  it('bare: floor + declared servers, no pack', () => {
    const r = toolUsers({ armory, personas: [P({ name: 'bare', loadout: 'bare', mcpServers: ['alpha'], packs: ['pk'], tools: ['Read'] })], missions: [] })
    expect(names(r.builtins.find((x) => x.id === 'Skill')!)).toContain('bare')
    expect(names(r.builtins.find((x) => x.id === 'Read')!)).not.toContain('bare')
    expect(names(r.servers.find((s) => s.id === 'alpha')!)).toContain('bare')
    expect(names(r.servers.find((s) => s.id === 'zeta')!)).not.toContain('bare')
    expect(names(r.packs[0])).not.toContain('bare')
  })
  it('risky, missing rows, persona named claude', () => {
    const r = toolUsers({ armory, personas: [P({ name: 'claude', loadout: 'equipped', mcpServers: ['ghost'], packs: ['gp'] })], missions: [] })
    expect(r.servers.find((s) => s.id === 'zeta')!.risky).toBe(true)
    expect(r.servers.find((s) => s.id === 'alpha')!.risky).toBe(false)
    expect(r.servers.find((s) => s.id === 'ghost')).toMatchObject({ status: null })
    expect(r.packs.find((p) => p.id === 'gp')).toMatchObject({ status: null })
    expect(r.servers.find((s) => s.id === 'ghost')!.users).toEqual([{ kind: 'agent', name: 'claude', builtin: true }, { kind: 'agent', name: 'claude' }])
  })

  describe('built-in rows the armory misses', () => {
    const run = (personas: AgentPersona[], missions: AgentMission[] = [], a: Armory | null | undefined = armory) => toolUsers({ armory: a, personas, missions }).builtins
    const row = (rows: ReturnType<typeof run>, id: string) => rows.find((r) => r.id === id)!
    const ids = (rows: ReturnType<typeof run>) => rows.map((r) => r.id)
    const BASE = ['Agent', 'Bash', 'Read', 'Skill', 'TodoWrite', 'ToolSearch']

    it('always-on names match the main-process floor', () => {
      expect([...ALWAYS_ON_TOOLS]).toEqual([...HEADLESS_TOOL_FLOOR])
    })
    it('adds a declared tool with its users, sorted, once', () => {
      const rows = run([P({ name: 'e', loadout: 'equipped', tools: ['Grep', 'Read', 'Agent'] }), P({ name: 'o', loadout: 'equipped', tools: ['Read'] })], [M({ id: 'x', loadout: 'equipped', tools: ['Grep', 'Grep(src)'] })])
      expect(ids(rows)).toEqual(['Agent', 'Bash', 'Grep', 'Read', 'Skill', 'TodoWrite', 'ToolSearch'])
      expect(row(rows, 'Grep')).toMatchObject({ label: 'Grep', status: null, risky: false })
      expect(names(row(rows, 'Grep'))).toEqual(['claude', 'e', 'x'])
      expect(row(rows, 'Bash').risky).toBe(true)
    })
    it('always-on tools list everyone, reported or not, floor badge or not', () => {
      const a = { ...armory, builtins: [{ id: 'Skill', label: 'Skill', badges: [] }] } as unknown as Armory
      const rows = run([P({ name: 'e', loadout: 'equipped', tools: ['Read'] }), P({ name: 'n', loadout: 'bare' })], [M({ id: 'x', loadout: 'equipped', tools: ['Read'] })], a)
      for (const id of ALWAYS_ON_TOOLS) expect(names(row(rows, id))).toEqual(['claude', 'e', 'n', 'x'])
    })
    it('the parenthesis form counts as the tool', () => {
      const rows = run([P({ name: 'e', loadout: 'equipped', tools: ['Bash(git:*)', 'WebFetch(domain:x.y)'] })])
      expect(ids(rows)).toEqual([...BASE, 'WebFetch'])
      expect(names(row(rows, 'Bash'))).toEqual(['claude', 'e'])
      expect(names(row(rows, 'WebFetch'))).toEqual(['claude', 'e'])
    })
    it("'*' and an empty list use every row; neither '*' nor mcp__ names make one", () => {
      const rows = run([
        P({ name: 'all', loadout: 'equipped', tools: ['*'] }),
        P({ name: 'empty', loadout: 'equipped', tools: [] }),
        P({ name: 'one', loadout: 'equipped', tools: ['Glob', 'mcp__zeta__go', 'mcp__zeta'] }),
      ])
      expect(ids(rows)).toEqual(['Agent', 'Bash', 'Glob', 'Read', 'Skill', 'TodoWrite', 'ToolSearch'])
      for (const r of rows) expect(names(r)).toEqual(expect.arrayContaining(['all', 'empty']))
      expect(names(row(rows, 'Bash'))).not.toContain('one')
    })
    it('a tool only a bare or unbound actor declares makes no row', () => {
      expect(ids(run([P({ name: 'n', loadout: 'bare', tools: ['Grep'] }), P({ name: 'u', loadout: 'unbound', tools: ['Glob'] })]))).toEqual(BASE)
    })
    describe('Task is the older name of Agent', () => {
      const withTools = (...builtins: [string, string[]][]) => ({ ...armory, builtins: builtins.map(([id, badges]) => ({ id, label: id, badges })) }) as unknown as Armory
      const personas = [P({ name: 'e', loadout: 'equipped', tools: ['Read'] }), P({ name: 'n', loadout: 'bare' })]
      const missions = [M({ id: 'x', loadout: 'equipped', tools: ['Read'] })]
      const agentRows = (rows: ReturnType<typeof run>) => rows.filter((r) => [r.id, r.label].some((v) => v === 'Task' || v === 'Agent'))

      it('Task only: one Agent row with every user', () => {
        const found = agentRows(run(personas, missions, withTools(['Task', []])))
        expect(found).toHaveLength(1)
        expect(found[0]).toMatchObject({ id: 'Agent', label: 'Agent', risky: false })
        expect(names(found[0])).toEqual(['claude', 'e', 'n', 'x'])
      })
      it('both names: one row, risky when either is, in any order', () => {
        const cases: [[string, string[]], [string, string[]], boolean][] = [
          [['Task', []], ['Agent', []], false],
          [['Task', []], ['Agent', ['risky']], true],
          [['Agent', []], ['Task', ['risky']], true],
          [['Task', ['risky']], ['Agent', []], true],
          [['Agent', ['risky']], ['Task', []], true],
        ]
        for (const [first, second, risky] of cases) {
          const found = agentRows(run(personas, missions, withTools(first, second)))
          expect(found).toHaveLength(1)
          expect(found[0]).toMatchObject({ id: 'Agent', label: 'Agent', risky })
          expect(names(found[0])).toEqual(['claude', 'e', 'n', 'x'])
        }
      })
      it("a declared 'Task' or 'Task(x)' makes no row of its own", () => {
        for (const tool of ['Task', 'Task(x)']) {
          expect(ids(run([P({ name: 'e', loadout: 'equipped', tools: [tool] })]))).toEqual(BASE)
        }
      })
      it('TaskStop keeps its own row, reported or declared', () => {
        const user = [P({ name: 'e', loadout: 'equipped', tools: ['TaskStop'] }), P({ name: 'o', loadout: 'equipped', tools: ['Task'] })]
        for (const a of [armory, withTools(['Task', []], ['TaskStop', []])]) {
          const rows = run(user, [], a)
          expect(row(rows, 'TaskStop').label).toBe('TaskStop')
          expect(names(row(rows, 'TaskStop'))).toEqual(['claude', 'e'])
          expect(agentRows(rows)).toHaveLength(1)
        }
      })
    })
    it('no armory keeps the list empty', () => {
      const personas = [P({ name: 'e', loadout: 'equipped', tools: ['Grep'] })]
      for (const a of [null, undefined]) expect(toolUsers({ armory: a, personas, missions: [] }).builtins).toEqual([])
    })
  })
})
