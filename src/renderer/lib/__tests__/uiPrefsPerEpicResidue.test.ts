import { describe, it, expect, afterEach, vi } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { readUiPrefs, writeUiPrefsPatch } from '../uiPrefs'

const GONE = ['chatVerbosity', 'PerEpic'].join('')

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules') continue
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else out.push(p)
  }
}

describe('removed per-Epic verbosity key residue', () => {
  it('no file under src/ mentions the removed key', () => {
    const files: string[] = []
    walk(resolve(__dirname, '../../..'), files)
    expect(files.length).toBeGreaterThan(10)
    const hits = files.filter((f) => readFileSync(f, 'utf8').includes(GONE))
    expect(hits).toEqual([])
  })
})

describe('uiPrefs keeps unknown keys', () => {
  afterEach(() => { vi.unstubAllGlobals() })
  it('read returns legacy keys as-is and a write patch preserves them', async () => {
    const legacy = { [GONE]: { e1: 'raw' }, epicPins: { e1: true } }
    const writes: unknown[] = []
    vi.stubGlobal('window', {
      api: { config: {
        readJson: vi.fn(async () => ({ exists: true, data: legacy })),
        writeJson: vi.fn(async (_p: string, d: unknown) => { writes.push(d) }),
      } },
    })
    expect(await readUiPrefs('/p')).toEqual(legacy)
    expect(writes).toEqual([])
    await writeUiPrefsPatch('/p', { chatVerbosity: 'raw' })
    expect(writes).toEqual([{ ...legacy, chatVerbosity: 'raw' }])
  })
})
