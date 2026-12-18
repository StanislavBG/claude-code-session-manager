import { describe, it, expect } from 'vitest'
import { attachToolResult, TOOL_RESULT_PREVIEW_MAX, type ToolUseTrace } from '../chat'

const ref = { filePath: '/tmp/x.jsonl', byteOffset: 10, byteLength: 5 }
const resultLine = (id: string | null, content: string) => ({
  message: { content: [{ type: 'tool_result', ...(id ? { tool_use_id: id } : {}), content }] },
})
const traces = (): ToolUseTrace[] => [
  { id: 'a', kind: 'tool', label: 'Read', startedAt: 1 },
  { id: 'b', kind: 'tool', label: 'Bash', startedAt: 2 },
]

describe('attachToolResult', () => {
  it('matches by tool_use id', () => {
    const next = attachToolResult(traces(), resultLine('b', 'ok\nmore'), ref)
    expect(next[0].result).toBeUndefined()
    expect(next[1]).toMatchObject({ result: 'ok\nmore', ref, startedAt: 2 })
  })
  it('falls back to the oldest trace without a result when no id', () => {
    const once = attachToolResult(traces(), resultLine(null, 'first'), ref)
    expect(once[0].result).toBe('first')
    const twice = attachToolResult(once, resultLine(null, 'second'), ref)
    expect(twice[1].result).toBe('second')
  })
  it('truncates the preview', () => {
    const next = attachToolResult(traces(), resultLine('a', 'x'.repeat(5000)), ref)
    expect(next[0].result).toHaveLength(TOOL_RESULT_PREVIEW_MAX)
  })
  it('ignores a result with no matching trace', () => {
    const t = traces()
    expect(() => attachToolResult(t, resultLine('zzz', 'r'), ref)).not.toThrow()
    expect(attachToolResult(t, resultLine('zzz', 'r'), ref)).toBe(t)
    expect(attachToolResult([], resultLine(null, 'r'), ref)).toEqual([])
    expect(() => attachToolResult(t, {}, null)).not.toThrow()
  })
})
