// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'

vi.mock('../../../lib/useKnownProjects', () => ({
  useKnownProjects: () => ({ projects: [], rows: [], enriched: {}, loading: false, resolving: false }),
}))
const syncSpy = vi.fn()
const listSpy = vi.fn()
let epicsData: Array<{ id: string }> = []
vi.mock('../../../lib/useEpicList', () => ({
  useEpicSync: (c: string) => syncSpy(c),
  useEpicListData: (c: string) => {
    listSpy(c)
    return { epics: epicsData, snapshots: {}, events: {} }
  },
}))
let barProps: { onNew: () => void; onSelect: (id: string) => void } | null = null
vi.mock('../../epics/SessionActionsBar', () => ({
  SessionActionsBar: (p: { onNew: () => void; onSelect: (id: string) => void }) => {
    barProps = p
    return <button data-testid="epic-queue-new" onClick={p.onNew}>new</button>
  },
}))
let ctlProps: { selectedId: string | null; keyboardActive?: boolean; onSelect: (id: string) => void; onOpen?: () => void; epics: Array<{ id: string }> } | null = null
vi.mock('../../epics/EpicQueueControls', () => ({
  EpicQueueControls: (p: NonNullable<typeof ctlProps>) => {
    ctlProps = p
    return (
      <div>
        <button data-testid="epic-queue-heading" onClick={() => p.onOpen?.()}>Sessions</button>
        {p.epics.map((e) => (
          <button key={e.id} data-testid={`row-${e.id}`} data-selected={p.selectedId === e.id} onClick={() => p.onSelect(e.id)} />
        ))}
        {p.epics.length === 0 && <span data-testid="empty">none</span>}
      </div>
    )
  },
}))

import { SidebarSessions } from '../SidebarSessions'
import { useSessionSelection } from '../../../state/sessionSelection'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const CWD = '/proj'
let container: HTMLDivElement
let root: Root
const open = vi.fn()
const render = (active = true) =>
  act(() => root.render(<SidebarSessions cwd={CWD} active={active} onOpenSessions={open} />))
const q = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement

beforeEach(() => {
  open.mockClear(); syncSpy.mockClear(); listSpy.mockClear()
  epicsData = [{ id: 'a' }, { id: 'b' }]
  useSessionSelection.setState({ selectedByCwd: {}, newOpenByCwd: {} })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('SidebarSessions', () => {
  it('wires sync + list data and the tour wrapper', () => {
    render()
    expect(syncSpy).toHaveBeenCalledWith(CWD)
    expect(listSpy).toHaveBeenCalledWith(CWD)
    expect(q('tour-sessions')).toBeTruthy()
  })
  it('row click selects then opens', () => {
    render()
    act(() => q('row-b').click())
    expect(useSessionSelection.getState().selectedByCwd[CWD]).toBe('b')
    expect(open).toHaveBeenCalledTimes(1)
  })
  it('+ New Session opens the card then navigates', () => {
    render()
    act(() => q('epic-queue-new').click())
    expect(useSessionSelection.getState().newOpenByCwd[CWD]).toBe(true)
    expect(open).toHaveBeenCalledTimes(1)
  })
  it('heading only navigates', () => {
    useSessionSelection.setState({ selectedByCwd: { [CWD]: 'a' } })
    render()
    act(() => q('epic-queue-heading').click())
    expect(open).toHaveBeenCalledTimes(1)
    expect(useSessionSelection.getState().selectedByCwd[CWD]).toBe('a')
  })
  it('a hot key that creates a session selects it and navigates', () => {
    render()
    act(() => barProps!.onSelect('new-1'))
    expect(useSessionSelection.getState().selectedByCwd[CWD]).toBe('new-1')
    expect(open).toHaveBeenCalledTimes(1)
  })
  it('keyboard gate follows active', () => {
    render(true)
    expect(ctlProps!.keyboardActive).toBe(true)
    render(false)
    expect(ctlProps!.keyboardActive).toBe(false)
  })
  it('highlights the selected row only while active', () => {
    useSessionSelection.setState({ selectedByCwd: { [CWD]: 'a' } })
    render(true)
    expect(q('row-a').dataset.selected).toBe('true')
    render(false)
    expect(q('row-a').dataset.selected).toBe('false')
  })
  it('renders an empty project', () => {
    epicsData = []
    render()
    expect(q('empty')).toBeTruthy()
  })
})
