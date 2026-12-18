import { describe, it, expect } from 'vitest'
import { summarizeSignal } from '../chatSignals'

describe('summarizeSignal toolUseId', () => {
  it('tool_use carries the block id', () => {
    expect(summarizeSignal('tool_use', { id: 'tu_1', name: 'Bash' }, {})?.toolUseId).toBe('tu_1')
  })
  it('tool_result carries data.toolUseId', () => {
    expect(summarizeSignal('tool_result', { toolUseId: 'tu_2' }, {})?.toolUseId).toBe('tu_2')
  })
  it('tool_result falls back to the first tool_result block id in raw', () => {
    const raw = { message: { content: [{ type: 'text', text: 'x' }, { type: 'tool_result', tool_use_id: 'tu_3', content: 'ok' }, { type: 'tool_result', tool_use_id: 'tu_4' }] } }
    expect(summarizeSignal('tool_result', {}, raw)?.toolUseId).toBe('tu_3')
  })
  it('absent ids stay undefined', () => {
    expect(summarizeSignal('tool_use', { name: 'Bash' }, {})?.toolUseId).toBeUndefined()
    expect(summarizeSignal('tool_result', null, null)?.toolUseId).toBeUndefined()
  })
})
