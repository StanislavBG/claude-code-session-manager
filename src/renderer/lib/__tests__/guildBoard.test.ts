import { describe, expect, it } from 'vitest'
import { buildGuildBoard, filterGuildBoard, roomColor, ROOM_PALETTE, OTHER_ROOM_COLOR } from '../guildBoard'
import type { GuildRoom } from '../guildRooms'

const rooms: GuildRoom[] = [
  { cwd: '/p/alpha', label: 'alpha', roster: [{ agentType: 'dev-lead', count: 2, owners: ['scheduler:j1', 'scheduler:j2'] }] },
  { cwd: '/p/beta', label: 'beta', roster: [{ agentType: 'architect', count: 1, owners: ['chat:e1'] }, { agentType: 'claude', count: 1, owners: ['live:t1'] }] },
  { cwd: '/p/gamma', label: 'gamma', roster: [] },
  { cwd: null, label: 'Other projects', roster: [{ agentType: 'unknown', count: 1, owners: ['scheduler:zz'] }] },
]
const input = {
  rooms,
  holders: [{ owner: 'chat:e1' }, { owner: 'scheduler:j1' }, { owner: 'scheduler:j2' }, { owner: 'scheduler:zz' }],
  needsRows: [{ epicId: 'e1' }, { epicId: 'e9' }, { epicId: null }],
  jobs: [{ slug: 'j1', sourcePromptId: 'e9' }, { slug: 'j2', sourcePromptId: 'e5', agentType: 'validator' }, { slug: 'zz' }],
  epics: { e1: { tag: 'bug' }, e7: { tag: 'feature', claudeSessionId: 's1' } },
  liveTabs: [{ tabId: 't1', sessionUuid: 's1' }],
  steps: { 'scheduler:j2': 'Running tests' },
}
const board = buildGuildBoard(input)
const agent = (o: string) => board.rooms.flatMap((r) => r.agents).find((a) => a.owner === o)!

describe('buildGuildBoard', () => {
  it('splits empty rooms into idle', () => {
    expect(board.rooms.map((r) => r.label)).toEqual(['alpha', 'beta', 'Other projects'])
    expect(board.idle).toEqual([{ cwd: '/p/gamma', label: 'gamma' }])
    expect(board.agentCount).toBe(5)
  })
  it('other room holds unassigned agents', () => {
    const other = board.rooms[2]
    expect(other.cwd).toBeNull()
    expect(other.color).toBe('#7C766C')
    expect(other.agents[0]).toMatchObject({ status: 'unassigned', step: 'Not linked to a known project', role: 'unknown' })
  })
  it('numbers slots by holder index, null for live-only', () => {
    expect(agent('chat:e1').slot).toBe(1)
    expect(agent('scheduler:j2').slot).toBe(3)
    expect(agent('live:t1').slot).toBeNull()
  })
  it('marks needs via chat epic id or job sourcePromptId', () => {
    expect(agent('chat:e1').status).toBe('needs')
    expect(agent('scheduler:j1').status).toBe('needs')
    expect(agent('scheduler:j2').status).toBe('working')
    expect(agent('live:t1').status).toBe('working')
    expect(board.needsCount).toBe(2)
  })
  it('fills the mission from ownerMission for job, chat and live owners', () => {
    expect(agent('scheduler:j1').mission?.label).toBe('Dev lead')
    expect(agent('scheduler:j2').mission?.label).toBe('Validator')
    expect(agent('chat:e1').mission).toMatchObject({ id: 'bug', label: 'Bug' })
    expect(agent('live:t1').mission?.label).toBe('Feature')
  })
  it('mission is null for the unknown role even when the owner has a job', () => {
    expect(agent('scheduler:zz').role).toBe('unknown')
    expect(agent('scheduler:zz').mission).toBeNull()
  })
  it('falls back to Starting… step', () => {
    expect(agent('scheduler:j2').step).toBe('Running tests')
    expect(agent('scheduler:j1').step).toBe('Starting…')
  })
  it('room colour is stable and from the palette', () => {
    expect(ROOM_PALETTE).toHaveLength(7)
    expect(ROOM_PALETTE).not.toContain(OTHER_ROOM_COLOR)
    expect(OTHER_ROOM_COLOR).toBe('#7C766C')
    expect(roomColor('/p/alpha')).toBe('#2D6CB0')
    expect(roomColor('/p/beta')).toBe('#A33F5F')
    expect(roomColor('/home/u/proj')).toBe('#8A4FA3')
    expect(roomColor('/p/alpha')).toBe(roomColor('/p/alpha'))
    expect(roomColor('/p/alpha')).toBe(roomColor('/p/alpha/'))
    expect(ROOM_PALETTE).toContain(roomColor('/p/alpha'))
    expect(roomColor(null)).toBe(OTHER_ROOM_COLOR)
    for (let i = 0; i < 200; i++) expect(roomColor(`/home/user/project-${i}`)).not.toBe('#7C766C')
    expect(agent('scheduler:j1').roomColor).toBe(roomColor('/p/alpha'))
  })
})

describe('Other projects room: cards whose project folder is known', () => {
  const other = buildGuildBoard({
    rooms: [
      { cwd: '/p/alpha', label: 'alpha', roster: [{ agentType: 'dev-lead', count: 1, owners: ['scheduler:a1'] }] },
      {
        cwd: null,
        label: 'Other projects',
        roster: [
          { agentType: 'dev-lead', count: 3, owners: ['scheduler:k1', 'scheduler:k2', 'scheduler:nocwd'] },
          { agentType: 'sm', count: 2, owners: ['chat:e1', 'chat:e2'] },
          { agentType: 'unknown', count: 2, owners: ['scheduler:gone', 'chat:gone'] },
        ],
      },
    ],
    holders: [],
    needsRows: [{ epicId: 'e1' }, { epicId: 'e9' }, { epicId: 'gone' }],
    jobs: [
      { slug: 'a1', cwd: '/p/alpha' },
      { slug: 'k1', cwd: '/p/closed/' },
      { slug: 'k2', cwd: '/p/closed', sourcePromptId: 'e9' },
      { slug: 'nocwd', cwd: null, sourcePromptId: 'e9' },
    ],
    epics: { e1: { cwd: '/p/shut' }, e2: { cwd: '/p/shut' } },
    liveTabs: [],
    steps: { 'scheduler:k1': 'Running tests', 'scheduler:nocwd': 'Hidden step' },
  })
  const card = (o: string) => other.rooms.flatMap((r) => r.agents).find((a) => a.owner === o)!
  const shown = (filter: 'working' | 'needs') =>
    filterGuildBoard(other, { filter, query: '' }).rooms.flatMap((r) => r.agents).map((a) => a.owner)

  it('carry their real status and step', () => {
    expect(card('scheduler:k1')).toMatchObject({ status: 'working', step: 'Running tests' })
    expect(card('scheduler:k2')).toMatchObject({ status: 'needs', step: 'Starting…' })
    expect(card('chat:e1')).toMatchObject({ status: 'needs', step: 'Starting…' })
    expect(card('chat:e2')).toMatchObject({ status: 'working', step: 'Starting…' })
  })
  it('carry their project name; cards in a project room do not', () => {
    expect(card('scheduler:k1').project).toBe('closed')
    expect(card('chat:e2').project).toBe('shut')
    expect(card('scheduler:a1').project).toBeNull()
  })
  it('stay in the grey Other projects room', () => {
    expect(other.rooms.map((r) => r.label)).toEqual(['alpha', 'Other projects'])
    expect(card('scheduler:k1').roomColor).toBe(OTHER_ROOM_COLOR)
  })
  it('cards with no known folder stay unassigned, even with a needs row or a step', () => {
    for (const o of ['scheduler:nocwd', 'scheduler:gone', 'chat:gone']) {
      expect(card(o)).toMatchObject({ status: 'unassigned', step: 'Not linked to a known project', project: null })
    }
  })
  it('count in needs and in the filters; unassigned cards do not', () => {
    expect(other.agentCount).toBe(8)
    expect(other.needsCount).toBe(2)
    expect(shown('needs')).toEqual(['scheduler:k2', 'chat:e1'])
    expect(shown('working')).toEqual(['scheduler:a1', 'scheduler:k1', 'chat:e2'])
  })
  it('search finds them by project name, case-insensitively', () => {
    const found = filterGuildBoard(other, { filter: 'all', query: 'SHUT' })
    expect(found.rooms.flatMap((r) => r.agents).map((a) => a.owner)).toEqual(['chat:e1', 'chat:e2'])
  })
})

describe('filterGuildBoard', () => {
  it('all keeps everything', () => {
    expect(filterGuildBoard(board, { filter: 'all', query: '' })).toEqual(board)
  })
  it('working hides needs/unassigned and empty rooms', () => {
    const f = filterGuildBoard(board, { filter: 'working', query: '' })
    expect(f.rooms.map((r) => r.label)).toEqual(['alpha', 'beta'])
    expect(f.rooms.flatMap((r) => r.agents).map((a) => a.owner)).toEqual(['scheduler:j2', 'live:t1'])
  })
  it('needs keeps only needs agents', () => {
    const f = filterGuildBoard(board, { filter: 'needs', query: '' })
    expect(f.rooms.flatMap((r) => r.agents).map((a) => a.owner)).toEqual(['scheduler:j1', 'chat:e1'])
  })
  it('query matches role or room label case-insensitively', () => {
    expect(filterGuildBoard(board, { filter: 'all', query: 'ARCHI' }).rooms.flatMap((r) => r.agents).map((a) => a.owner)).toEqual(['chat:e1'])
    expect(filterGuildBoard(board, { filter: 'all', query: 'Alpha' }).rooms.map((r) => r.label)).toEqual(['alpha'])
  })
  it('query matches the mission label case-insensitively', () => {
    const owners = (query: string) => filterGuildBoard(board, { filter: 'all', query }).rooms.flatMap((r) => r.agents).map((a) => a.owner)
    expect(owners('BUG')).toEqual(['chat:e1'])
    expect(owners('valid')).toEqual(['scheduler:j2'])
    expect(owners('feature')).toEqual(['live:t1'])
  })
  it('query filters idle', () => {
    expect(filterGuildBoard(board, { filter: 'all', query: 'gam' }).idle).toHaveLength(1)
    expect(filterGuildBoard(board, { filter: 'all', query: 'alpha' }).idle).toHaveLength(0)
  })
})
