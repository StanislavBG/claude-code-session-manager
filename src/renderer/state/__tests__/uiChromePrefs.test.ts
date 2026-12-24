import { describe, it, expect, afterEach, vi } from 'vitest'
import { useUiChromePrefs } from '../uiChromePrefs'

function installApi(overrides: { readJson: any; writeJson: any }) {
  if (!(globalThis as any).window) (globalThis as any).window = {}
  ;(globalThis as any).window.api = { config: overrides }
}

const DEFAULTS = {
  sidebarWidth: 252,
  sidebarCollapsed: false,
  collapsedGroups: [],
  learningPanelCollapsed: false,
  tourCompletedAt: null,
  density: 'roomy',
  collapsedColumns: [],
  rightPanelWidth: 560,
}

afterEach(() => {
  delete (globalThis as any).window?.api
  useUiChromePrefs.setState({ ...DEFAULTS, hydrated: false } as any)
})

describe('uiChromePrefs', () => {
  it('starts with the default values before hydration', () => {
    const s = useUiChromePrefs.getState()
    expect(s.hydrated).toBe(false)
    expect(s.sidebarWidth).toBe(252)
    expect(s.sidebarCollapsed).toBe(false)
    expect(s.collapsedGroups).toEqual([])
    expect(s.learningPanelCollapsed).toBe(false)
    expect(s.tourCompletedAt).toBeNull()
    expect(s.density).toBe('roomy')
  })

  it('hydrate() populates from disk when the file exists', async () => {
    const readJson = vi.fn().mockResolvedValue({
      exists: true,
      data: {
        sidebarWidth: 300,
        sidebarCollapsed: true,
        collapsedGroups: ['Tools'],
        learningPanelCollapsed: true,
        tourCompletedAt: 12345,
        density: 'compact',
      },
    })
    installApi({ readJson, writeJson: vi.fn() })
    await useUiChromePrefs.getState().hydrate()
    expect(readJson).toHaveBeenCalledWith('~/.claude/session-manager/ui-chrome-prefs.json')
    const s = useUiChromePrefs.getState()
    expect(s.hydrated).toBe(true)
    expect(s.sidebarWidth).toBe(300)
    expect(s.sidebarCollapsed).toBe(true)
    expect(s.collapsedGroups).toEqual(['Tools'])
    expect(s.learningPanelCollapsed).toBe(true)
    expect(s.tourCompletedAt).toBe(12345)
    expect(s.density).toBe('compact')
  })

  it('hydrate() falls back to defaults when the file does not exist', async () => {
    installApi({ readJson: vi.fn().mockResolvedValue({ exists: false }), writeJson: vi.fn() })
    await useUiChromePrefs.getState().hydrate()
    expect(useUiChromePrefs.getState().hydrated).toBe(true)
    expect(useUiChromePrefs.getState().sidebarWidth).toBe(252)
  })

  it('hydrate() marks hydrated even when the read throws', async () => {
    installApi({ readJson: vi.fn().mockRejectedValue(new Error('boom')), writeJson: vi.fn() })
    await useUiChromePrefs.getState().hydrate()
    expect(useUiChromePrefs.getState().hydrated).toBe(true)
  })

  it('setSidebarWidth clamps to [180, 480] and persists via writeJson', async () => {
    const writeJson = vi.fn().mockResolvedValue(undefined)
    installApi({ readJson: vi.fn(), writeJson })
    useUiChromePrefs.getState().setSidebarWidth(999)
    expect(useUiChromePrefs.getState().sidebarWidth).toBe(480)
    await vi.waitFor(() => expect(writeJson).toHaveBeenCalledWith(
      '~/.claude/session-manager/ui-chrome-prefs.json',
      expect.objectContaining({ sidebarWidth: 480 }),
    ))
  })

  it('setDensity updates state and persists', async () => {
    const writeJson = vi.fn().mockResolvedValue(undefined)
    installApi({ readJson: vi.fn(), writeJson })
    useUiChromePrefs.getState().setDensity('compact')
    expect(useUiChromePrefs.getState().density).toBe('compact')
    await vi.waitFor(() => expect(writeJson).toHaveBeenCalledWith(
      '~/.claude/session-manager/ui-chrome-prefs.json',
      expect.objectContaining({ density: 'compact' }),
    ))
  })

  it('setTourCompletedAt persists a timestamp or null', () => {
    const writeJson = vi.fn().mockResolvedValue(undefined)
    installApi({ readJson: vi.fn(), writeJson })
    useUiChromePrefs.getState().setTourCompletedAt(555)
    expect(useUiChromePrefs.getState().tourCompletedAt).toBe(555)
    useUiChromePrefs.getState().setTourCompletedAt(null)
    expect(useUiChromePrefs.getState().tourCompletedAt).toBeNull()
  })

  it('dedupes concurrent hydrate() calls into a single readJson() round trip', async () => {
    let resolveRead: (v: unknown) => void = () => {}
    const readJson = vi.fn().mockReturnValue(new Promise((r) => { resolveRead = r }))
    installApi({ readJson, writeJson: vi.fn() })

    const p1 = useUiChromePrefs.getState().hydrate()
    const p2 = useUiChromePrefs.getState().hydrate()
    expect(readJson).toHaveBeenCalledTimes(1)

    resolveRead({ exists: true, data: { sidebarWidth: 300 } })
    await Promise.all([p1, p2])
    expect(useUiChromePrefs.getState().sidebarWidth).toBe(300)
  })

  it('defers a setter fired before hydration resolves, persisting the merged (not default) state', async () => {
    let resolveRead: (v: unknown) => void = () => {}
    const readJson = vi.fn().mockReturnValue(new Promise((r) => { resolveRead = r }))
    const writeJson = vi.fn().mockResolvedValue(undefined)
    installApi({ readJson, writeJson })

    const hydrating = useUiChromePrefs.getState().hydrate()
    // Fires while the read is still in flight — must not persist defaults
    // for the other, not-yet-loaded fields.
    useUiChromePrefs.getState().setDensity('compact')
    expect(writeJson).not.toHaveBeenCalled()

    resolveRead({ exists: true, data: { collapsedGroups: ['Tools'] } })
    await hydrating

    await vi.waitFor(() => expect(writeJson).toHaveBeenCalledTimes(1))
    expect(writeJson).toHaveBeenCalledWith(
      '~/.claude/session-manager/ui-chrome-prefs.json',
      expect.objectContaining({ collapsedGroups: ['Tools'], density: 'compact' }),
    )
  })

  describe('rightPanelWidth', () => {
    it.each([
      [{}, 560], [{ rightPanelWidth: 700 }, 700], [{ rightPanelWidth: 50 }, 320],
      [{ rightPanelWidth: 5000 }, 960], [{ rightPanelWidth: 'wide' }, 560],
    ])('hydrates %j as %i', async (extra, want) => {
      installApi({ readJson: vi.fn().mockResolvedValue({ exists: true, data: { density: 'compact', ...extra } }), writeJson: vi.fn() })
      await useUiChromePrefs.getState().hydrate()
      expect(useUiChromePrefs.getState().rightPanelWidth).toBe(want)
    })

    it('setRightPanelWidth clamps and persists', async () => {
      const writeJson = vi.fn().mockResolvedValue(undefined)
      installApi({ readJson: vi.fn(), writeJson })
      useUiChromePrefs.getState().setRightPanelWidth(2000)
      expect(useUiChromePrefs.getState().rightPanelWidth).toBe(960)
      await vi.waitFor(() => expect(writeJson).toHaveBeenCalledWith(
        '~/.claude/session-manager/ui-chrome-prefs.json',
        expect.objectContaining({ rightPanelWidth: 960 }),
      ))
    })

    it('a change made before hydration wins over disk', async () => {
      let resolveRead: (v: unknown) => void = () => {}
      installApi({ readJson: vi.fn().mockReturnValue(new Promise((r) => { resolveRead = r })), writeJson: vi.fn().mockResolvedValue(undefined) })
      const h = useUiChromePrefs.getState().hydrate()
      useUiChromePrefs.getState().setRightPanelWidth(800)
      resolveRead({ exists: true, data: { rightPanelWidth: 400 } })
      await h
      expect(useUiChromePrefs.getState().rightPanelWidth).toBe(800)
    })
  })

  describe('collapsedColumns', () => {
    it('setColumnCollapsed adds, is idempotent, and removes', () => {
      installApi({ readJson: vi.fn(), writeJson: vi.fn().mockResolvedValue(undefined) })
      const s = () => useUiChromePrefs.getState()
      s().setColumnCollapsed('x', true)
      s().setColumnCollapsed('x', true)
      expect(s().collapsedColumns).toEqual(['x'])
      s().setColumnCollapsed('y', true)
      s().setColumnCollapsed('x', false)
      s().setColumnCollapsed('x', false)
      expect(s().collapsedColumns).toEqual(['y'])
    })

    it('hydrate tolerates a missing field', async () => {
      installApi({ readJson: vi.fn().mockResolvedValue({ exists: true, data: { density: 'compact' } }), writeJson: vi.fn() })
      await useUiChromePrefs.getState().hydrate()
      expect(useUiChromePrefs.getState().collapsedColumns).toEqual([])
    })

    it('hydrate tolerates a non-array value and filters non-strings', async () => {
      installApi({ readJson: vi.fn().mockResolvedValue({ exists: true, data: { collapsedColumns: 'nope' } }), writeJson: vi.fn() })
      await useUiChromePrefs.getState().hydrate()
      expect(useUiChromePrefs.getState().collapsedColumns).toEqual([])
      useUiChromePrefs.setState({ hydrated: false } as any)
      installApi({ readJson: vi.fn().mockResolvedValue({ exists: true, data: { collapsedColumns: ['a', 3] } }), writeJson: vi.fn() })
      await useUiChromePrefs.getState().hydrate()
      expect(useUiChromePrefs.getState().collapsedColumns).toEqual(['a'])
    })

    it('a failed read leaves columns expanded', async () => {
      installApi({ readJson: vi.fn().mockRejectedValue(new Error('x')), writeJson: vi.fn() })
      await useUiChromePrefs.getState().hydrate()
      expect(useUiChromePrefs.getState().collapsedColumns).toEqual([])
    })

    it('merges pre-hydration per-id changes on top of the disk list', async () => {
      let resolveRead: (v: unknown) => void = () => {}
      const writeJson = vi.fn().mockResolvedValue(undefined)
      installApi({ readJson: vi.fn().mockReturnValue(new Promise((r) => { resolveRead = r })), writeJson })
      const h = useUiChromePrefs.getState().hydrate()
      useUiChromePrefs.getState().setColumnCollapsed('sessions-rail', true)
      resolveRead({ exists: true, data: { collapsedColumns: ['config-rail'] } })
      await h
      expect([...useUiChromePrefs.getState().collapsedColumns].sort()).toEqual(['config-rail', 'sessions-rail'])
      await vi.waitFor(() => expect(writeJson).toHaveBeenCalledWith(
        '~/.claude/session-manager/ui-chrome-prefs.json',
        expect.objectContaining({ collapsedColumns: expect.arrayContaining(['config-rail', 'sessions-rail']) }),
      ))
    })

    it('a rejecting writeJson still applies the collapse', async () => {
      const writeJson = vi.fn().mockRejectedValue(new Error('disk'))
      installApi({ readJson: vi.fn(), writeJson })
      useUiChromePrefs.getState().setColumnCollapsed('z', true)
      expect(useUiChromePrefs.getState().collapsedColumns).toEqual(['z'])
      await vi.waitFor(() => expect(writeJson).toHaveBeenCalled())
      expect(useUiChromePrefs.getState().collapsedColumns).toEqual(['z'])
    })
  })
})
