import { beforeEach, describe, expect, it } from 'vitest'
import { useSessionSelection } from '../sessionSelection'

const st = () => useSessionSelection.getState()

describe('useSessionSelection', () => {
  beforeEach(() => {
    useSessionSelection.setState({ selectedByCwd: {}, newOpenByCwd: {} })
  })

  it('select stores the id and closes the card', () => {
    st().openNew('/a')
    st().select('/a', 's1')
    expect(st().selectedByCwd['/a']).toBe('s1')
    expect(st().newOpenByCwd['/a']).toBe(false)
  })

  it('openNew clears the selection', () => {
    st().select('/a', 's1')
    st().openNew('/a')
    expect(st().selectedByCwd['/a']).toBeNull()
    expect(st().newOpenByCwd['/a']).toBe(true)
  })

  it('closeNew keeps the selection', () => {
    st().select('/a', 's1')
    st().closeNew('/a')
    expect(st().selectedByCwd['/a']).toBe('s1')
    expect(st().newOpenByCwd['/a']).toBe(false)
  })

  it('keeps two cwds independent', () => {
    st().select('/a', 's1')
    st().openNew('/b')
    expect(st().selectedByCwd['/a']).toBe('s1')
    expect(st().newOpenByCwd['/a']).toBeFalsy()
    expect(st().newOpenByCwd['/b']).toBe(true)
    expect(st().selectedByCwd['/b']).toBeNull()
  })

  it('keeps object identity when nothing changes', () => {
    st().select('/a', 's1')
    const before = useSessionSelection.getState()
    st().select('/a', 's1')
    st().closeNew('/a')
    st().select('/z', null)
    expect(useSessionSelection.getState()).toBe(before)
    st().openNew('/b')
    const open = useSessionSelection.getState()
    st().openNew('/b')
    expect(useSessionSelection.getState()).toBe(open)
  })
})
