import { describe, it, expect } from 'vitest'
import {
  budgetReading,
  coerceScript,
  deleteLine,
  insertLine,
  lineFlags,
  moveLine,
  parseMaterialScript,
  retimeLine,
  serializeScript,
  wordBudget,
  type VideoScript,
} from '../videoScript'

const SCRIPT: VideoScript = {
  contract: 'video-script/v1',
  claims: [{ id: 'c1', text: 'It runs sessions', source: 'README.md', ref: '' }],
  lines: [
    { id: 'l1', text: 'One window.', claimId: 'c1', keystone: 'Hook', seconds: 1 },
    { id: 'l2', text: 'Every session in it, one click away from you.', claimId: null, keystone: 'Reveal', seconds: 4 },
  ],
}

describe('video-script/v1 contract', () => {
  it('parses a structured draft exactly, raw or fenced', () => {
    expect(parseMaterialScript(JSON.stringify(SCRIPT))).toEqual({ script: SCRIPT, legacy: false })
    expect(parseMaterialScript('Here you go:\n```json\n' + JSON.stringify(SCRIPT) + '\n```')?.legacy).toBe(false)
  })

  it('turns older free-text material into one unsourced line per paragraph', () => {
    const r = parseMaterialScript('Hook: one window.\n\n- Every session\n- One click')!
    expect(r.legacy).toBe(true)
    expect(r.script.lines.map((l) => [l.text, l.claimId])).toEqual([
      ['Hook: one window.', null],
      ['Every session', null],
      ['One click', null],
    ])
    expect(parseMaterialScript('  ')).toBeNull()
  })

  it('refuses objects that are not the contract', () => {
    expect(coerceScript({ lines: [] })).toBeNull()
    expect(coerceScript({ contract: 'video-script/v2', lines: [] })).toBeNull()
  })

  it('meters words against ~2.5 words per second; over budget warns', () => {
    expect(wordBudget(30)).toBe(75)
    expect(budgetReading(SCRIPT, 30)).toMatchObject({ words: 11, budget: 75, level: 'under' })
    expect(budgetReading(SCRIPT, 2).level).toBe('over')
  })

  it('flags unsourced, unknown-claim, empty lines and a slow hook', () => {
    expect(lineFlags(SCRIPT, SCRIPT.lines[0], 0)).toEqual([])
    expect(lineFlags(SCRIPT, SCRIPT.lines[1], 1).map((f) => f.kind)).toEqual(['unsourced'])
    const odd = { id: 'x', text: '', claimId: 'c9', keystone: 'K', seconds: 1 }
    expect(lineFlags(SCRIPT, odd, 1).map((f) => f.kind)).toEqual(['empty', 'unknown-claim'])
    const slow = { ...SCRIPT.lines[1], claimId: 'c1', text: 'Every single session you run, in one window, one click away from you.' }
    expect(lineFlags(SCRIPT, slow, 0).map((f) => f.kind)).toEqual(['slow-hook'])
  })

  it('edits are pure: insert after, move, delete, retime', () => {
    const a = insertLine(SCRIPT, 'l1')
    expect(a.lines.map((l) => l.id)).toEqual(['l1', 'h1', 'l2'])
    expect(a.lines[1]).toMatchObject({ text: '', claimId: null, keystone: 'Hook' })
    expect(moveLine(a, 'l2', -1).lines.map((l) => l.id)).toEqual(['l1', 'l2', 'h1'])
    expect(moveLine(a, 'l1', -1)).toBe(a)
    expect(deleteLine(a, 'h1').lines.map((l) => l.id)).toEqual(['l1', 'l2'])
    expect(retimeLine(SCRIPT, 'l1', 'one two three four five').lines[0].seconds).toBe(2)
    expect(SCRIPT.lines).toHaveLength(2)
  })

  it('serializes the approved script without blank lines', () => {
    const out = JSON.parse(serializeScript(insertLine(SCRIPT, null)))
    expect(out.contract).toBe('video-script/v1')
    expect(out.lines.map((l: { id: string }) => l.id)).toEqual(['l1', 'l2'])
  })
})
