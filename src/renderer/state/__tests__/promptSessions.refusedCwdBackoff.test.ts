import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const FENCE = "Error invoking remote method 'promptSessions:load-active-index': Error: cwd is not a registered project root"

function install() {
  const api = {
    promptSessions: {
      onEventAppended: vi.fn(),
      loadActiveIndex: vi.fn().mockRejectedValue(new Error(FENCE)),
      listArchived: vi.fn().mockResolvedValue({ ok: true, ids: [] }),
      readArchived: vi.fn().mockResolvedValue({ exists: false, data: null }),
    },
    logs: { write: vi.fn() },
  }
  vi.stubGlobal('window', { api })
  return api
}

const REFUSED = { refused: true, reason: 'ephemeral' }
const START = Date.parse('2026-01-01T00:00:00Z')
const at = (seconds: number) => vi.setSystemTime(new Date(START + seconds * 1000))

async function load() {
  const mod = await import('../promptSessions')
  mod._resetForTests()
  return mod.usePromptSessions.getState()
}

describe('promptSessions refused-cwd backoff', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.unstubAllGlobals()
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('skips the second hydrate inside the window', async () => {
    const api = install()
    const s = await load()
    await s.hydrate('/tmp/x')
    await s.hydrate('/tmp/x')
    expect(api.promptSessions.loadActiveIndex).toHaveBeenCalledTimes(1)
  })

  it('retries after 30 s, 5 min, 30 min, then every 60 min', async () => {
    const api = install()
    const s = await load()
    await s.hydrate('/tmp/x')
    let now = 0
    let calls = 1
    for (const delay of [30, 300, 1800, 3600, 3600]) {
      at(now + delay - 1)
      await s.hydrate('/tmp/x')
      expect(api.promptSessions.loadActiveIndex).toHaveBeenCalledTimes(calls)
      now += delay
      calls += 1
      at(now)
      await s.hydrate('/tmp/x')
      expect(api.promptSessions.loadActiveIndex).toHaveBeenCalledTimes(calls)
    }
    expect(api.logs.write).toHaveBeenCalledTimes(1)
  })

  it('treats the ephemeral-cwd rejection as a refusal', async () => {
    const api = install()
    api.promptSessions.loadActiveIndex.mockRejectedValue(new Error('resolveProjectRoot: refusing ephemeral cwd: /tmp/x'))
    const s = await load()
    await s.hydrate('/tmp/x')
    await s.hydrate('/tmp/x')
    expect(api.promptSessions.loadActiveIndex).toHaveBeenCalledTimes(1)
    expect(api.logs.write.mock.calls[0][2]).toContain('refusing ephemeral cwd')
  })

  it.each([
    ['refused results', () => Promise.resolve(REFUSED)],
    ['rejections', () => Promise.reject(new Error(FENCE))],
  ])('60 minutes of one-minute polls: one log line, at most 5 calls (%s)', async (_name, refuse) => {
    const api = install()
    api.promptSessions.loadActiveIndex.mockImplementation(refuse)
    api.promptSessions.listArchived.mockImplementation(refuse)
    const s = await load()
    for (let minute = 0; minute <= 60; minute++) {
      at(minute * 60)
      await Promise.all([s.hydrate('/tmp/x'), s.hydrateArchived('/tmp/x')])
    }
    expect(api.logs.write).toHaveBeenCalledTimes(1)
    expect(api.promptSessions.loadActiveIndex.mock.calls.length).toBeGreaterThan(1)
    expect(api.promptSessions.loadActiveIndex.mock.calls.length).toBeLessThanOrEqual(5)
  })

  it('a refused result leaves the existing sessions of that cwd in place', async () => {
    const api = install()
    api.promptSessions.loadActiveIndex.mockResolvedValue({ ...REFUSED, exists: false, data: null })
    // ids would be read if the refusal were not checked first
    api.promptSessions.listArchived.mockResolvedValue({ ...REFUSED, ok: true, ids: ['a'] })
    await load()
    const { usePromptSessions } = await import('../promptSessions')
    const sessions = { a: { id: 'a', cwd: '/tmp/x', status: 'active' } } as unknown as ReturnType<typeof usePromptSessions.getState>['sessions']
    usePromptSessions.setState({ sessions })
    const s = usePromptSessions.getState()
    await Promise.all([s.hydrate('/tmp/x'), s.hydrateArchived('/tmp/x')])
    expect(usePromptSessions.getState().sessions).toBe(sessions)
    expect(api.promptSessions.readArchived).not.toHaveBeenCalled()
    const line = api.logs.write.mock.calls[0][2]
    expect(line).toContain('ephemeral')
    expect(line).not.toContain('not a registered project')
    expect(line).not.toContain('5 min')
  })

  it('a concurrent refused pair counts as one refusal', async () => {
    const api = install()
    api.promptSessions.loadActiveIndex.mockResolvedValue(REFUSED)
    api.promptSessions.listArchived.mockResolvedValue(REFUSED)
    const s = await load()
    await Promise.all([s.hydrate('/tmp/x'), s.hydrateArchived('/tmp/x')])
    expect(api.promptSessions.listArchived).toHaveBeenCalledTimes(1)
    at(31)
    await s.hydrate('/tmp/x')
    expect(api.promptSessions.loadActiveIndex).toHaveBeenCalledTimes(2)
  })

  it('a refused listArchived result alone marks the cwd', async () => {
    const api = install()
    api.promptSessions.listArchived.mockResolvedValue(REFUSED)
    const s = await load()
    await s.hydrateArchived('/tmp/y')
    await s.hydrate('/tmp/y')
    expect(api.promptSessions.loadActiveIndex).not.toHaveBeenCalled()
    expect(api.logs.write).toHaveBeenCalledTimes(1)
  })

  it('writes exactly one warn for two refused polls, naming the cwd', async () => {
    const api = install()
    const s = await load()
    await s.hydrate('/tmp/x')
    await s.hydrate('/tmp/x')
    expect(api.logs.write).toHaveBeenCalledTimes(1)
    expect(api.logs.write.mock.calls[0][2]).toContain('/tmp/x')
  })

  it('does not mark on a non-refusal error', async () => {
    const api = install()
    api.promptSessions.loadActiveIndex.mockRejectedValue(new Error('EACCES: permission denied'))
    const s = await load()
    await s.hydrate('/p')
    await s.hydrate('/p')
    expect(api.promptSessions.loadActiveIndex).toHaveBeenCalledTimes(2)
    expect(api.logs.write).toHaveBeenCalledTimes(2)
  })

  it('hydrateArchived skips a cwd refused by hydrate', async () => {
    const api = install()
    const s = await load()
    await s.hydrate('/tmp/x')
    await s.hydrateArchived('/tmp/x')
    expect(api.promptSessions.listArchived).not.toHaveBeenCalled()
  })

  it('a path_fenced listArchived rejection marks the cwd so hydrate is skipped', async () => {
    const api = install()
    api.promptSessions.listArchived.mockRejectedValue(new Error('path_fenced'))
    const s = await load()
    await s.hydrateArchived('/tmp/y')
    await s.hydrate('/tmp/y')
    expect(api.promptSessions.loadActiveIndex).not.toHaveBeenCalled()
    expect(api.logs.write).toHaveBeenCalledTimes(1)
  })

  it.each(['hydrate', 'hydrateArchived'] as const)('a successful %s clears the strikes but not the warned mark', async (read) => {
    const api = install()
    const s = await load()
    await s.hydrate('/tmp/x')
    at(30)
    await s.hydrate('/tmp/x') // second strike: 5 min
    at(330)
    api.promptSessions.loadActiveIndex.mockResolvedValue({ exists: false, data: null })
    await s[read]('/tmp/x')
    api.promptSessions.loadActiveIndex.mockClear()
    api.promptSessions.loadActiveIndex.mockRejectedValue(new Error(FENCE))
    await s.hydrate('/tmp/x') // first strike again: 30 s
    at(361)
    await s.hydrate('/tmp/x')
    expect(api.promptSessions.loadActiveIndex).toHaveBeenCalledTimes(2)
    expect(api.logs.write).toHaveBeenCalledTimes(1)
  })
})
