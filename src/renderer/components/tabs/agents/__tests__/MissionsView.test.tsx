// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { MissionsView } from '../MissionsView'
import { TAG_LIBRARY } from '../../../../lib/tagLibrary'
import { AGENT_TAG_DEFS } from '../../../../lib/agentTagDefs'
import { __resetMacrosCacheForTests } from '../../../../lib/useMacros'
import { useToast } from '../../../../state/toast'
import type { AgentMission } from '../../../../../preload/api'

const mission = (over: Partial<AgentMission>): AgentMission => ({
  id: 'dev-lead', title: null, description: 'Executes one PRD.', tools: ['Read', 'Bash'], mcpServers: [],
  packs: ['session-manager-dev'], loadout: 'equipped', source: 'mission',
  path: '/app/seed/missions/dev-lead.md', body: 'Do <b>one</b> PRD.', ...over,
})
const DEV_LEAD = mission({})
const DEMO = mission({ id: 'demo-video-builder', description: 'Makes a video.', tools: ['*'], mcpServers: ['video-server'], packs: [] })
const OWN = mission({ id: 'own-job', description: 'Only here.', tools: ['WebFetch'], packs: [], source: 'project-mission', path: '/p/a/.claude/missions/own-job.md' })

const A = { cwd: '/p/a', name: 'alpha' }
const B = { cwd: '/p/b', name: 'beta' }

const macro = (over: object) => ({ id: 'm', label: 'M', agentName: 'sm', tag: 'feature', prompt: '', projects: ['*'], surface: 'sessions', createdAt: '', updatedAt: '', ...over })
const MACROS = [
  macro({ id: 'v', label: 'Demo Video', tag: 'project-home-builder', mission: 'demo-video-builder' }),
  macro({ id: 'c', label: 'CPU audit', tag: 'feature' }),
  macro({ id: 'o', label: 'Other project tool', tag: 'project-home-builder', mission: 'own-job', projects: ['/p/b'] }),
]
const PERSONAS = [{ name: 'painter', tags: ['art'], tools: [] }, { name: 'sm', tags: ['feature', 'bug'], tools: [] }]

let listMissions: ReturnType<typeof vi.fn>
let container: HTMLDivElement
let root: Root
const onOpenAgent = vi.fn()

const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve() }
async function render(filter = '', projects = [A, B], onJobCount?: (n: number | null) => void) {
  await act(async () => {
    root.render(<MissionsView projects={projects} filter={filter} onOpenAgent={onOpenAgent} onJobCount={onJobCount} />)
    await flush()
  })
}
const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)
const text = (id: string) => q(id)?.textContent ?? ''
const click = async (id: string) => { await act(async () => { q(id)!.click(); await flush() }) }

beforeEach(() => {
  __resetMacrosCacheForTests()
  useToast.setState({ toasts: [], history: [] })
  onOpenAgent.mockReset()
  listMissions = vi.fn(async ({ cwd }: { cwd?: string }) => [DEV_LEAD, DEMO, ...(cwd === A.cwd ? [OWN] : [])])
  ;(window as unknown as { api: unknown }).api = {
    agents: { listPersonas: vi.fn(async () => PERSONAS), onChanged: () => () => {}, listMissions },
    macros: { list: vi.fn(async () => MACROS), onChanged: () => () => {} },
    app: { homeDir: async () => '/home/u' },
    config: { watch: vi.fn(), unwatch: vi.fn(), onChanged: () => () => {} },
  }
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  delete (window as unknown as { api?: unknown }).api
})

describe('MissionsView', () => {
  it('lists every work type, the shipped missions and the project missions', async () => {
    await render()
    expect(text('missions-view')).toContain('You start')
    expect(text('missions-view')).toContain('Run as jobs')
    expect(text('missions-view')).toContain("This project's")
    for (const e of TAG_LIBRARY) {
      const card = text(`mission-card-start-${e.tag}`)
      expect(card).toContain(e.label)
      expect(card).toContain(AGENT_TAG_DEFS[e.tag].description)
      expect(card).toContain('/develop')
    }
    expect(q('missions-group-jobs')!.querySelectorAll('button')).toHaveLength(2)
    expect(text('missions-group-project')).toContain('own-job')
    expect(text('missions-group-jobs')).not.toContain('own-job')
    expect(text('mission-card-job-dev-lead')).toContain('Read')
    expect(text('mission-card-job-dev-lead')).toContain('session-manager-dev')
    expect(text('mission-card-job-demo-video-builder')).toContain('every tool')
    expect(text('mission-card-job-demo-video-builder')).toContain('video-server')
  })

  it('says what starts each mission', async () => {
    await render()
    const starts = (key: string) => q(`mission-card-${key}`)!.querySelector('[data-testid="mission-starts"]')!.textContent
    expect(starts('start-feature')).toBe('New Session, CPU audit')
    expect(starts('start-discussion')).toBe('New Session')
    expect(starts('start-art')).toBe('New Session') // only through a persona's tags
    expect(starts('start-project-home-builder')).toBe('Demo Video, Other project tool')
    expect(starts('start-build')).toBe('Nothing starts it yet')
    expect(starts('job-dev-lead')).toBe('Scheduler')
    expect(starts('job-demo-video-builder')).toBe('Demo Video')
    // A hot key of another project cannot start this project's mission.
    expect(starts('project-own-job')).toBe('Scheduler')
  })

  it('never claims Scheduler when the hot keys could not be read', async () => {
    ;(window.api.macros as unknown as { list: unknown }).list = vi.fn(async () => { throw new Error('nope') })
    await render()
    expect(text('mission-card-job-demo-video-builder')).not.toContain('Scheduler')
  })

  it('opens a job mission with its instructions as plain text and its path', async () => {
    await render()
    await click('mission-card-job-dev-lead')
    const body = q('mission-instructions')!
    expect(body.textContent).toBe('Do <b>one</b> PRD.')
    expect(body.querySelector('b')).toBeNull()
    expect(text('mission-detail')).toContain(DEV_LEAD.path)
    expect(q('mission-detail')!.querySelector('input, textarea, select')).toBeNull()
    await click('mission-detail-close')
    expect(q('mission-detail')).toBeNull()
  })

  it('opens a work type with its opening instruction and the agents that carry it', async () => {
    await render()
    await click('mission-card-start-art')
    expect(text('mission-instructions')).toBe(AGENT_TAG_DEFS.art.initialPromptTemplate)
    expect(q('mission-agent-sm')).toBeNull()
    await click('mission-agent-painter')
    expect(onOpenAgent).toHaveBeenCalledWith('painter')
  })

  it('filters by name, description and tools across the groups', async () => {
    const keys = () => [...container.querySelectorAll('[data-testid^="mission-card-"]')].map((e) => e.getAttribute('data-testid')!.slice(13))
    await render('WEBFETCH')
    expect(keys()).toEqual(['project-own-job'])
    await render('executes one')
    expect(keys()).toEqual(['job-dev-lead'])
    await render('3d art')
    expect(keys()).toContain('start-art')
    await render('zzz')
    expect(keys()).toEqual([])
    expect(text('missions-group-project')).not.toContain('No missions in this project yet.')
  })

  it('switches project with the picker and shows the empty state', async () => {
    await render()
    const pick = q('missions-project-picker') as HTMLSelectElement
    await act(async () => {
      pick.value = B.cwd
      pick.dispatchEvent(new Event('change', { bubbles: true }))
      await flush()
    })
    expect(listMissions).toHaveBeenLastCalledWith({ cwd: B.cwd })
    expect(text('missions-group-project')).toContain('No missions in this project yet.')
    expect(text('missions-group-project')).not.toContain('own-job')
  })

  it('asks for a project when none is open', async () => {
    await render('', [])
    expect(listMissions).toHaveBeenCalledWith({})
    expect(text('missions-group-project')).toContain('Open a project to see its missions.')
    expect(q('missions-project-picker')).toBeNull()
    expect(text('missions-group-jobs')).toContain('dev-lead')
  })

  it('toasts a failed read and keeps the You start group', async () => {
    listMissions.mockRejectedValue(new Error('disk gone'))
    await render()
    expect(useToast.getState().toasts.some((t) => t.kind === 'error' && t.message.includes('disk gone'))).toBe(true)
    expect(q('mission-card-start-feature')).not.toBeNull()
    expect(text('missions-group-project')).not.toContain('No missions in this project yet.')
  })

  it('reports how many shipped missions there are, whatever the filter; null until they are read', async () => {
    const onJobCount = vi.fn()
    await render('zzz', [A, B], onJobCount)
    expect(onJobCount.mock.calls).toEqual([[null], [2]])
  })

  it('reports no count when the read fails', async () => {
    listMissions.mockRejectedValue(new Error('disk gone'))
    const onJobCount = vi.fn()
    await render('', [A, B], onJobCount)
    expect(onJobCount.mock.calls).toEqual([[null]])
  })

  it("never says 'tag'", async () => {
    await render()
    expect(document.body.textContent).not.toMatch(/\btags?\b/i)
    for (const e of TAG_LIBRARY) {
      await click(`mission-card-start-${e.tag}`)
      expect(document.body.textContent).not.toMatch(/\btags?\b/i)
      await click('mission-detail-close')
    }
  })
})
