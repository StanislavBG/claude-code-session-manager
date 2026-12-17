import { describe, it, expect } from 'vitest'
import { matchDesktopCommand } from '../voiceCommands'

describe('matchDesktopCommand', () => {
  it('matches the wake word with a comma', () => {
    expect(matchDesktopCommand('computer, open gedit')).toEqual({ task: 'open gedit' })
  })
  it('matches case-insensitively without a comma', () => {
    expect(matchDesktopCommand('Computer open gedit')).toEqual({ task: 'open gedit' })
  })
  it('rejects a word that merely starts with computer', () => {
    expect(matchDesktopCommand('computers are nice')).toBeNull()
  })
  it('rejects the wake word alone and empty text', () => {
    expect(matchDesktopCommand('computer')).toBeNull()
    expect(matchDesktopCommand('Computer, ')).toBeNull()
    expect(matchDesktopCommand('')).toBeNull()
  })
})

describe('matchVoiceCommand stop utterances', () => {
  it('maps stop words to the cancel command', async () => {
    const { matchVoiceCommand } = await import('../voiceCommands')
    for (const t of ['stop', 'Never mind.', 'nevermind', 'cancel']) expect(matchVoiceCommand(t)?.label).toBe('cancel')
    expect(matchVoiceCommand('stop the timer')).toBeNull()
  })
})
