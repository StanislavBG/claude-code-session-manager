import { describe, it, expect, afterEach, vi } from 'vitest'
import { NO_AGENT, OPERATOR_ACTOR, pickDefaultEpicAgent, readDefaultEpicAgent, saveDefaultEpicAgent } from '../epicAgentDefault'
import { uiPrefsPath } from '../uiPrefs'

function installApi(config: { readJson: any; writeJson: any }) {
  if (!(globalThis as any).window) (globalThis as any).window = {}
  ;(globalThis as any).window.api = { config }
}

afterEach(() => {
  delete (globalThis as any).window?.api
})

const personas = (...names: string[]) => names.map((name) => ({ name })) as any[]

describe('pickDefaultEpicAgent', () => {
  it('chooses the last agent when present', () => {
    expect(pickDefaultEpicAgent(personas('architect', 'claude'), 'claude')).toBe('claude')
  })
  it('exports OPERATOR_ACTOR = sm', () => {
    expect(OPERATOR_ACTOR).toBe('sm')
  })
  it('exports OPERATOR_ACTOR = sm and NO_AGENT = __none__', () => {
    expect(OPERATOR_ACTOR).toBe('sm')
    expect(NO_AGENT).toBe('__none__')
  })
  it('falls back to NO_AGENT (never sm) when the last agent was deleted or unset', () => {
    expect(pickDefaultEpicAgent(personas('claude', 'sm'), 'gone')).toBe('__none__')
    expect(pickDefaultEpicAgent(personas('claude', 'sm'), null)).toBe('__none__')
  })
  it('lastAgent wins over the default', () => {
    expect(pickDefaultEpicAgent(personas('sm', 'builder'), 'builder')).toBe('builder')
  })
  it('never falls back to the first persona', () => {
    expect(pickDefaultEpicAgent(personas('claude', 'builder'), 'gone')).toBe('__none__')
    expect(pickDefaultEpicAgent(personas('architect', 'claude'), null)).toBe('__none__')
  })
  it('returns NO_AGENT for null or empty agents', () => {
    expect(pickDefaultEpicAgent(null, 'architect')).toBe('__none__')
    expect(pickDefaultEpicAgent([], undefined)).toBe('__none__')
  })
})

describe('readDefaultEpicAgent', () => {
  it('returns the stored name', async () => {
    const readJson = vi.fn().mockResolvedValue({ exists: true, data: { defaultEpicAgent: 'claude' } })
    installApi({ readJson, writeJson: vi.fn() })
    expect(await readDefaultEpicAgent('/p')).toBe('claude')
    expect(readJson).toHaveBeenCalledWith(uiPrefsPath('/p'))
  })
  it('ignores the old lastEpicAgent key', async () => {
    installApi({ readJson: vi.fn().mockResolvedValue({ exists: true, data: { lastEpicAgent: 'sm' } }), writeJson: vi.fn() })
    expect(await readDefaultEpicAgent('/p')).toBeNull()
  })
  it('returns null on missing file, number, empty, null, NO_AGENT, empty cwd, and read failure', async () => {
    installApi({ readJson: vi.fn().mockResolvedValue({ exists: false }), writeJson: vi.fn() })
    expect(await readDefaultEpicAgent('/p')).toBeNull()
    for (const v of [5, '', null, NO_AGENT]) {
      installApi({ readJson: vi.fn().mockResolvedValue({ exists: true, data: { defaultEpicAgent: v } }), writeJson: vi.fn() })
      expect(await readDefaultEpicAgent('/p')).toBeNull()
    }
    expect(await readDefaultEpicAgent('')).toBeNull()
    installApi({ readJson: vi.fn().mockRejectedValue(new Error('boom')), writeJson: vi.fn() })
    expect(await readDefaultEpicAgent('/p')).toBeNull()
  })
})

describe('saveDefaultEpicAgent', () => {
  it('writes only defaultEpicAgent and keeps other fields', async () => {
    const readJson = vi.fn().mockResolvedValue({ exists: true, data: { queueFilterStatus: 'done', defaultEpicAgent: 'old' } })
    const writeJson = vi.fn().mockResolvedValue(undefined)
    installApi({ readJson, writeJson })
    await saveDefaultEpicAgent('/p', 'claude')
    expect(writeJson).toHaveBeenCalledWith(uiPrefsPath('/p'), { queueFilterStatus: 'done', defaultEpicAgent: 'claude' }, 'ui-prefs')
  })
  it('null or NO_AGENT clears it', async () => {
    const writeJson = vi.fn().mockResolvedValue(undefined)
    installApi({ readJson: vi.fn().mockResolvedValue({ exists: false }), writeJson })
    await saveDefaultEpicAgent('/p', null)
    await saveDefaultEpicAgent('/p', NO_AGENT)
    expect(writeJson).toHaveBeenNthCalledWith(1, uiPrefsPath('/p'), { defaultEpicAgent: null }, 'ui-prefs')
    expect(writeJson).toHaveBeenNthCalledWith(2, uiPrefsPath('/p'), { defaultEpicAgent: null }, 'ui-prefs')
  })
  it('is a no-op for empty cwd', async () => {
    const writeJson = vi.fn()
    installApi({ readJson: vi.fn().mockResolvedValue({ exists: false }), writeJson })
    await saveDefaultEpicAgent('', 'claude')
    expect(writeJson).not.toHaveBeenCalled()
  })
})
