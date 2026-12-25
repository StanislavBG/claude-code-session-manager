import { describe, expect, it } from 'vitest'
import { toolUsers } from './toolUsers'
import type { Armory, AgentMission, AgentPersona } from '../../preload/api'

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
})
