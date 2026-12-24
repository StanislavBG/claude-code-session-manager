import { beforeEach, describe, expect, it } from 'vitest'
import { ACTIVITY_TAB, ARTIFACTS_TAB, EMPTY_PANEL_SCOPE, MAX_FILE_TABS, selectPanelScope, useChatPanelStore, type ChatPanelItem } from '../chatPanel'

const item = (id: string): ChatPanelItem => ({ id, label: id, kind: 'doc', path: `/p/${id}` })
const st = () => useChatPanelStore.getState()
const scope = (id: string) => selectPanelScope(id)(st())
const ids = (id: string) => scope(id).items.map((i) => i.id)

beforeEach(() => { useChatPanelStore.setState(useChatPanelStore.getInitialState(), true) })

describe('chatPanel store', () => {
  it('an unknown scope reads as one stable empty value', () => {
    expect(scope('a')).toBe(EMPTY_PANEL_SCOPE)
    expect(scope('b')).toBe(scope('a'))
  })

  it('keeps items, active tab and selected artifact per scope; open and expanded are shared', () => {
    st().openItem('a', item('1'))
    st().selectArtifact('a', 'e1/x.md')
    st().setExpanded(true)
    st().openTab('b', ACTIVITY_TAB)
    expect(scope('a')).toMatchObject({ activeId: '1', selectedArtifact: 'e1/x.md' })
    expect(ids('a')).toEqual(['1'])
    expect(scope('b')).toMatchObject({ items: [], activeId: ACTIVITY_TAB, selectedArtifact: null })
    expect(st()).toMatchObject({ open: true, expanded: true })
  })

  it('reopening an open item only activates it', () => {
    st().openItem('a', item('1')); st().openItem('a', item('2')); st().openItem('a', item('1'))
    expect(ids('a')).toEqual(['1', '2'])
    expect(scope('a').activeId).toBe('1')
  })

  it('caps file tabs, dropping the oldest', () => {
    for (let i = 1; i <= MAX_FILE_TABS + 1; i++) st().openItem('a', item(String(i)))
    expect(MAX_FILE_TABS).toBe(12)
    expect(ids('a')).toHaveLength(12)
    expect(ids('a')[0]).toBe('2')
    expect(scope('a').activeId).toBe('13')
  })

  it('the cap spares the tab that was active when it is the oldest', () => {
    for (let i = 1; i <= 12; i++) st().openItem('a', item(String(i)))
    st().openTab('a', '1')
    st().openItem('a', item('13'))
    expect(ids('a').slice(0, 2)).toEqual(['1', '3'])
    expect(ids('a')).toHaveLength(12)
  })

  it('closing the active tab moves to the one before it, then to the given fixed tab', () => {
    for (const i of ['1', '2', '3']) st().openItem('a', item(i))
    st().openTab('a', '2')
    st().closeItem('a', '2', ARTIFACTS_TAB)
    expect(scope('a').activeId).toBe('1')
    st().closeItem('a', '1', ARTIFACTS_TAB)
    expect(scope('a').activeId).toBe(ARTIFACTS_TAB)
    expect(ids('a')).toEqual(['3'])
  })

  it('closing another tab leaves the active one; an unknown id changes nothing', () => {
    st().openItem('a', item('1')); st().openItem('a', item('2'))
    st().closeItem('a', '1', ARTIFACTS_TAB)
    expect(scope('a').activeId).toBe('2')
    const before = st().scopes
    st().closeItem('a', 'nope', ARTIFACTS_TAB)
    expect(st().scopes).toBe(before)
  })

  it('close keeps the tabs and clears expanded', () => {
    st().openItem('a', item('1')); st().setExpanded(true)
    st().close()
    expect(st()).toMatchObject({ open: false, expanded: false })
    expect(ids('a')).toEqual(['1'])
  })
})
