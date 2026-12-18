import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'
import { traceFromToolUseBlock } from '../chat'

// The renderer mirrors main's tool classifier (CJS can't be imported in
// production renderer code). This guard fails when the two drift apart.
const nodeRequire = createRequire(import.meta.url)
const { classifyToolUse, describeToolUseInput } = nodeRequire('../../../main/lib/toolUseClassify.cjs') as {
  classifyToolUse: (b: { name: string; input?: Record<string, unknown> }) => Record<string, unknown>
  describeToolUseInput: (b: { name: string; input?: Record<string, unknown> }) => string
}

const blocks: Array<{ name: string; input: Record<string, unknown> }> = [
  { name: 'Read', input: { file_path: '/a/b.ts' } },
  { name: 'Edit', input: { file_path: '/a/b.ts', old_string: 'x', new_string: 'y'.repeat(5000) } },
  { name: 'Bash', input: { command: 'ls -la', description: 'list' } },
  { name: 'Grep', input: { pattern: 'foo', path: '/a' } },
  { name: 'mcp__server__do_thing', input: { q: 1 } },
  { name: 'SomethingUnknown', input: { weird: true } },
]

describe('tool trace parity', () => {
  for (const b of blocks) {
    it(`renderer trace equals main classify + describe: ${b.name}`, () => {
      const got = traceFromToolUseBlock({ id: 'id1', ...b }, undefined)
      expect(got).toEqual({ id: 'id1', ...classifyToolUse(b), detail: describeToolUseInput(b) })
    })
  }
})
