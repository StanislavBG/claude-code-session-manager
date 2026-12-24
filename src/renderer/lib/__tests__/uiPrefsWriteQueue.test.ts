// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { uiPrefsPath, writeUiPrefsPatch } from '../uiPrefs'

const ROOT = '/repo'
const SUB = '/repo/packages/app'

/** Main maps a subfolder's prefs path to the project root's file, so both paths share one stored object. */
let stored: Record<string, unknown>
let writeJson: ReturnType<typeof vi.fn>
const delay = () => new Promise((r) => setTimeout(r, 5))

beforeEach(() => {
  stored = {}
  const known = [uiPrefsPath(ROOT), uiPrefsPath(SUB)]
  const readJson = vi.fn(async (path: string) => {
    expect(known).toContain(path)
    const data = { ...stored }
    await delay()
    return { exists: true, data }
  })
  writeJson = vi.fn(async (path: string, data: Record<string, unknown>) => {
    expect(known).toContain(path)
    await delay()
    stored = data
    return { ok: true }
  })
  ;(window as unknown as { api: unknown }).api = { config: { readJson, writeJson } }
})

afterEach(() => {
  delete (window as unknown as { api?: unknown }).api
})

describe('writeUiPrefsPatch queue', () => {
  it('keeps both fields when a repo root and its subfolder save at the same time', async () => {
    await Promise.all([
      writeUiPrefsPatch(ROOT, { chatVerbosity: 'raw' }),
      writeUiPrefsPatch(SUB, { queueFilterStatus: 'running' }),
    ])
    expect(stored).toEqual({ chatVerbosity: 'raw', queueFilterStatus: 'running' })
  })

  it('rejects a failed write for its own caller and still runs the next write', async () => {
    writeJson.mockImplementationOnce(async () => { throw new Error('disk full') })
    const failed = writeUiPrefsPatch(ROOT, { chatVerbosity: 'raw' })
    const next = writeUiPrefsPatch(SUB, { queueFilterStatus: 'running' })
    await expect(failed).rejects.toThrow('disk full')
    await expect(next).resolves.toBeUndefined()
    expect(stored).toEqual({ queueFilterStatus: 'running' })
  })
})
