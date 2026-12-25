import type { Armory, ArmoryItem, AgentMission, AgentPersona } from '../../preload/api'

export type ToolUser = { kind: 'agent' | 'mission'; name: string; builtin?: true }
export type ToolUserRow = {
  id: string
  label: string
  status: 'not-checked' | 'checked' | 'failing' | null
  risky: boolean
  users: ToolUser[]
}
export type ToolUsers = { servers: ToolUserRow[]; builtins: ToolUserRow[]; packs: ToolUserRow[] }

type Loadout = 'undecided' | 'bare' | 'equipped' | 'unbound'
type Actor = { kind: 'agent' | 'mission'; name: string; loadout: Loadout; tools: string[]; mcpServers: string[]; packs: string[] }

const MCP_RE = /^mcp__(.+?)__/

function serverNamed(tools: string[]): string[] {
  const out: string[] = []
  for (const t of tools) {
    const m = MCP_RE.exec(t)
    if (m) out.push(m[1])
  }
  return out
}

function loadoutOf(v: string | undefined): Loadout {
  return v === 'bare' || v === 'equipped' || v === 'unbound' ? v : 'undecided'
}

const isFloor = (i: ArmoryItem | undefined) => !!i && i.badges.includes('floor')

export function toolUsers({
  armory,
  personas,
  missions,
}: {
  armory: Armory | null | undefined
  personas: readonly AgentPersona[]
  missions: readonly AgentMission[]
}): ToolUsers {
  const actors: Actor[] = [
    ...personas.map((p): Actor => ({ kind: 'agent', name: p.name, loadout: loadoutOf(p.loadout), tools: p.tools ?? [], mcpServers: p.mcpServers ?? [], packs: p.packs ?? [] })),
    ...missions.map((m): Actor => ({ kind: 'mission', name: m.id, loadout: loadoutOf(m.loadout), tools: m.tools ?? [], mcpServers: m.mcpServers ?? [], packs: m.packs ?? [] })),
  ]
  const order = (a: ToolUser, b: ToolUser) => {
    if (a.builtin !== b.builtin) return a.builtin ? -1 : 1
    if (a.kind !== b.kind) return a.kind === 'agent' ? -1 : 1
    return a.name.localeCompare(b.name)
  }
  const usersOf = (uses: (a: Actor) => boolean): ToolUser[] => {
    const users: ToolUser[] = [{ kind: 'agent', name: 'claude', builtin: true }]
    for (const a of actors) {
      if (a.loadout === 'undecided' || a.loadout === 'unbound' || uses(a)) users.push({ kind: a.kind, name: a.name })
    }
    return users.sort(order)
  }
  const rows = (list: ToolUserRow[]) => list.sort((a, b) => a.label.localeCompare(b.label))

  const builtinItems = armory?.builtins ?? []
  const floorSet = new Set(builtinItems.filter(isFloor).map((i) => i.id))
  const builtins = rows(
    builtinItems.map((i) => ({
      id: i.id,
      label: i.label,
      status: null,
      risky: i.badges.includes('risky'),
      users: usersOf((a) => floorSet.has(i.id) || (a.loadout === 'equipped' && a.tools.includes(i.id))),
    })),
  )

  const serverMap = new Map<string, ToolUserRow>()
  const addServer = (id: string, label: string, status: ToolUserRow['status'], risky: boolean) => {
    serverMap.set(id, {
      id,
      label,
      status,
      risky,
      users: usersOf((a) => a.mcpServers.includes(id) || (a.loadout === 'equipped' && serverNamed(a.tools).includes(id))),
    })
  }
  for (const s of armory?.mcpServers ?? []) addServer(s.id, s.label, s.status, s.tools.some((t) => t.badges.includes('risky')))
  for (const a of actors) {
    for (const id of [...a.mcpServers, ...(a.loadout === 'equipped' ? serverNamed(a.tools) : [])]) {
      if (!serverMap.has(id)) addServer(id, id, null, false)
    }
  }

  const packMap = new Map<string, ToolUserRow>()
  const addPack = (id: string, label: string, risky: boolean) => {
    packMap.set(id, { id, label, status: null, risky, users: usersOf((a) => a.loadout === 'equipped' && a.packs.includes(id)) })
  }
  for (const p of armory?.packs ?? []) addPack(p.id, p.label, p.badges.includes('risky'))
  for (const a of actors) {
    if (a.loadout !== 'equipped') continue
    for (const id of a.packs) if (!packMap.has(id)) addPack(id, id, false)
  }

  return { servers: rows([...serverMap.values()]), builtins, packs: rows([...packMap.values()]) }
}
