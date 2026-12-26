// Pure view model for the redesigned Guild Hall board. Takes guildRooms()
// output plus slot holders / needs-you rows and returns room columns with one
// card per agent, idle projects, counts and the filter/search. No store
// imports, no IPC, no React.
import { holderCwd, type GuildRoom } from './guildRooms'
import { projectNameFromCwd } from './homeProjectRows'
import type { NeedsYouRow } from './homeNeedsYou'
import { ownerMission, type MissionTag, type OwnerMissionSource } from './missionTag'

export type BoardAgentStatus = 'working' | 'needs' | 'unassigned'

export interface BoardAgent {
  owner: string
  slot: number | null
  role: string
  /** What the agent is working on; null when the role is `unknown`. */
  mission: MissionTag | null
  status: BoardAgentStatus
  step: string
  roomColor: string
  /** Project name in the 'Other projects' room, which mixes projects; null in a project's own room or when not known. */
  project: string | null
}

export interface BoardRoom {
  key: string
  cwd: string | null
  label: string
  color: string
  agents: BoardAgent[]
}

export interface GuildBoard {
  rooms: BoardRoom[]
  idle: { cwd: string; label: string }[]
  agentCount: number
  needsCount: number
}

export interface GuildBoardInput {
  rooms: GuildRoom[]
  holders: { owner: string }[]
  needsRows: Pick<NeedsYouRow, 'epicId'>[]
  jobs: (OwnerMissionSource['jobs'][number] & { cwd?: string | null })[]
  epics: Record<string, OwnerMissionSource['epics'][string] & { cwd?: string }>
  liveTabs: OwnerMissionSource['liveTabs']
  steps?: Record<string, string>
}

export const ROOM_PALETTE = [
  '#B4532F',
  '#2D6CB0',
  '#2E7D4F',
  '#8A4FA3',
  '#B08A2D',
  '#2D8A8A',
  '#A33F5F',
] as const
export const OTHER_ROOM_COLOR = '#7C766C'
export const OTHER_ROOM_KEY = '__other__'
export const UNLINKED_STEP = 'Not linked to a known project'
export const STARTING_STEP = 'Starting…'

/** Deterministic colour per project cwd (FNV-1a hash); null cwd = Other room. */
export function roomColor(cwd: string | null): string {
  if (cwd == null) return OTHER_ROOM_COLOR
  const s = cwd.replace(/\/+$/, '') || cwd
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return ROOM_PALETTE[(h >>> 0) % ROOM_PALETTE.length]
}

function ownerEpicId(owner: string, jobs: GuildBoardInput['jobs']): string | null {
  if (owner.startsWith('chat:')) return owner.slice('chat:'.length)
  if (owner.startsWith('scheduler:')) {
    const slug = owner.slice('scheduler:'.length)
    const job = jobs.find((j) => j.slug === slug)
    return job?.sourcePromptId ?? job?.epic ?? null
  }
  return null
}

export function buildGuildBoard(input: GuildBoardInput): GuildBoard {
  const slotOf = new Map<string, number>()
  input.holders.forEach((h, i) => {
    if (!slotOf.has(h.owner)) slotOf.set(h.owner, i + 1)
  })
  const needsEpics = new Set<string>()
  for (const row of input.needsRows) if (row.epicId) needsEpics.add(row.epicId)

  const rooms: BoardRoom[] = []
  const idle: { cwd: string; label: string }[] = []
  let agentCount = 0
  let needsCount = 0
  for (const room of input.rooms) {
    const isOther = room.cwd == null
    const color = roomColor(room.cwd)
    const agents: BoardAgent[] = []
    for (const entry of room.roster) {
      for (const owner of entry.owners) {
        let status: BoardAgentStatus
        let step: string
        // This room also holds agents of known projects that have no open tab.
        const otherCwd = isOther ? holderCwd(owner, input) : null
        if (isOther && !otherCwd) {
          status = 'unassigned'
          step = UNLINKED_STEP
        } else {
          const epicId = ownerEpicId(owner, input.jobs)
          status = epicId != null && needsEpics.has(epicId) ? 'needs' : 'working'
          const known = input.steps?.[owner]?.trim()
          step = known ? known : STARTING_STEP
        }
        if (status === 'needs') needsCount += 1
        const role = entry.agentType
        const mission = role === 'unknown' ? null : ownerMission(owner, input)
        const project = otherCwd ? projectNameFromCwd(otherCwd) : null
        agents.push({ owner, slot: slotOf.get(owner) ?? null, role, mission, status, step, roomColor: color, project })
      }
    }
    if (agents.length === 0) {
      if (room.cwd != null) idle.push({ cwd: room.cwd, label: room.label })
      continue
    }
    agentCount += agents.length
    rooms.push({ key: room.cwd ?? OTHER_ROOM_KEY, cwd: room.cwd, label: room.label, color, agents })
  }
  return { rooms, idle, agentCount, needsCount }
}

export type GuildBoardFilter = 'all' | 'working' | 'needs'

export function filterGuildBoard(board: GuildBoard, opts: { filter: GuildBoardFilter; query: string }): GuildBoard {
  const q = opts.query.trim().toLowerCase()
  const statusOk = (a: BoardAgent): boolean =>
    opts.filter === 'all' || (opts.filter === 'needs' ? a.status === 'needs' : a.status === 'working')
  const rooms: BoardRoom[] = []
  for (const room of board.rooms) {
    const roomHit = !q || room.label.toLowerCase().includes(q)
    const agentHit = (a: BoardAgent): boolean =>
      a.role.toLowerCase().includes(q) || (a.mission?.label.toLowerCase().includes(q) ?? false) || (a.project?.toLowerCase().includes(q) ?? false)
    const agents = room.agents.filter((a) => statusOk(a) && (roomHit || agentHit(a)))
    if (agents.length > 0) rooms.push({ ...room, agents })
  }
  const idle = q ? board.idle.filter((p) => p.label.toLowerCase().includes(q)) : board.idle
  return { ...board, rooms, idle }
}
