import { describe, it, expect, afterEach, vi } from 'vitest'
import { DEFAULT_ACTOR, NO_AGENT, OPERATOR_ACTOR, pickDefaultEpicAgent, readLastEpicAgent, rememberEpicAgent } from '../epicAgentDefault'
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
  it('exports DEFAULT_ACTOR = sm', () => {
    expect(DEFAULT_ACTOR).toBe('sm')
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

describe('readLastEpicAgent', () => {
  it('returns the stored name', async () => {
    const readJson = vi.fn().mockResolvedValue({ exists: true, data: { lastEpicAgent: 'claude' } })
    installApi({ readJson, writeJson: vi.fn() })
    expect(await readLastEpicAgent('/p')).toBe('claude')
    expect(readJson).toHaveBeenCalledWith(uiPrefsPath('/p'))
  })
  it('returns null on missing file, number, empty string, empty cwd, and read failure', async () => {
    installApi({ readJson: vi.fn().mockResolvedValue({ exists: false }), writeJson: vi.fn() })
    expect(await readLastEpicAgent('/p')).toBeNull()
    installApi({ readJson: vi.fn().mockResolvedValue({ exists: true, data: { lastEpicAgent: 5 } }), writeJson: vi.fn() })
    expect(await readLastEpicAgent('/p')).toBeNull()
    installApi({ readJson: vi.fn().mockResolvedValue({ exists: true, data: { lastEpicAgent: '' } }), writeJson: vi.fn() })
    expect(await readLastEpicAgent('/p')).toBeNull()
    expect(await readLastEpicAgent('')).toBeNull()
    installApi({ readJson: vi.fn().mockRejectedValue(new Error('boom')), writeJson: vi.fn() })
    expect(await readLastEpicAgent('/p')).toBeNull()
  })
})

describe('rememberEpicAgent', () => {
  it('writes only lastEpicAgent and keeps other fields', async () => {
    const readJson = vi.fn().mockResolvedValue({ exists: true, data: { queueFilterStatus: 'done', lastEpicAgent: 'old' } })
    const writeJson = vi.fn().mockResolvedValue(undefined)
    installApi({ readJson, writeJson })
    await rememberEpicAgent('/p', 'claude')
    expect(writeJson).toHaveBeenCalledWith(uiPrefsPath('/p'), { queueFilterStatus: 'done', lastEpicAgent: 'claude' }, 'ui-prefs')
  })
  it('is a no-op for empty cwd or name', async () => {
    const writeJson = vi.fn()
    installApi({ readJson: vi.fn().mockResolvedValue({ exists: false }), writeJson })
    await rememberEpicAgent('', 'claude')
    await rememberEpicAgent('/p', '')
    expect(writeJson).not.toHaveBeenCalled()
  })
})
