import { describe, it, expect } from 'vitest'
import { chatStatusLabel } from '../chatStatus'

describe('chatStatusLabel', () => {
  it('streaming text → Thinking', () => {
    expect(chatStatusLabel({ running: true, stream: 'hello' }).label).toBe('Thinking')
  })
  it('running tool → Working: <tool>', () => {
    expect(chatStatusLabel({ running: true, stream: '', liveToolUses: [{ label: 'Bash' }] }).label).toBe('Working: Bash')
  })
  it('needs-input → Waiting for you', () => {
    expect(chatStatusLabel({ running: false, ticketHistory: [{ status: 'needs-input' }] }).label).toBe('Waiting for you')
  })
  it('idle → Idle', () => {
    expect(chatStatusLabel({ running: false }).label).toBe('Idle')
    expect(chatStatusLabel(undefined).label).toBe('Idle')
  })
  it('truncates tool names over 40 chars with an ellipsis', () => {
    const long = 'mcp__some_server__an_extremely_long_tool_name_here'
    const { label } = chatStatusLabel({ running: true, liveToolUses: [{ label: long }] })
    const name = label.slice('Working: '.length)
    expect(name.length).toBe(40)
    expect(name.endsWith('…')).toBe(true)
  })
})
