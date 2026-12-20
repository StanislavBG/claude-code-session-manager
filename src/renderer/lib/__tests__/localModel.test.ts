import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
import { parseLocalModel, LOCAL_AUTH_PLACEHOLDER } from '../localModel'

const require = createRequire(import.meta.url)
const main = require('../../../main/lib/claude/localModel.cjs')

const FIXTURES: unknown[] = [
  'ollama:gemma4:26b-a4b', 'ollama:hf.co/x/y:Q4', 'ollama:llama3', 'ollama:qwen2.5-coder:7b',
  'gemma4:26b-a4b', 'hf.co/x/y:Q4', 'sonnet', 'opus', '', ':x', 'ollama:', 'ollama:-bad',
  'ollama:a b', 'ollama:x;rm', "ollama:x'y", 'ollama:a:b:c', `ollama:${'a'.repeat(129)}`,
  `ollama:${'a'.repeat(128)}`, 'lmstudio:x', 'constructor:x', null, undefined, 42,
]

describe('renderer parseLocalModel parity with main', () => {
  it('placeholder matches', () => expect(LOCAL_AUTH_PLACEHOLDER).toBe(main.LOCAL_AUTH_PLACEHOLDER))
  for (const f of FIXTURES) {
    it(`agrees on ${JSON.stringify(f)?.slice(0, 40)}`, () => {
      const m = main.parseLocalModel(f, {})
      const r = parseLocalModel(f)
      expect(r).toEqual(m ? { provider: m.provider, tag: m.tag } : null)
    })
  }
  it('parses the named examples', () => {
    expect(parseLocalModel('ollama:gemma4:26b-a4b')?.tag).toBe('gemma4:26b-a4b')
    expect(parseLocalModel('ollama:hf.co/x/y:Q4')?.tag).toBe('hf.co/x/y:Q4')
  })
})
