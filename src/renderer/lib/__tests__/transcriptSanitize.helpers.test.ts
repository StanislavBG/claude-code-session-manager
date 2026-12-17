import { describe, it, expect } from 'vitest'
import { heardSpeech, cleanTranscript, finalizeTranscript, isStopUtterance } from '../transcriptSanitize'

describe('heardSpeech', () => {
  it('is false for an empty buffer', () => expect(heardSpeech(new Float32Array(0))).toBe(false))
  it('is false when every window is below -45 dBFS', () => {
    expect(heardSpeech(new Float32Array(16000).fill(0.001))).toBe(false)
  })
  it('is true when one 20 ms window is loud', () => {
    const a = new Float32Array(16000).fill(0.0001)
    a.fill(0.1, 8000, 8320)
    expect(heardSpeech(a)).toBe(true)
  })
  it('judges a buffer shorter than 20 ms as one window', () => {
    expect(heardSpeech(new Float32Array(100).fill(0.1))).toBe(true)
    expect(heardSpeech(new Float32Array(100).fill(0.001))).toBe(false)
  })
  it('honours a custom threshold', () => {
    expect(heardSpeech(new Float32Array(320).fill(0.001), -70)).toBe(true)
  })
})

describe('cleanTranscript', () => {
  it('removes every known tag in [] or (), any case', () => {
    for (const t of ['blank_audio', 'silence', 'music', 'noise', 'applause', 'laughter', 'laughs', 'coughing', 'cough',
      'sneezing', 'breathing', 'sighs', 'gunshot', 'gunshots', 'background noise', 'inaudible']) {
      expect(cleanTranscript(`hi [${t.toUpperCase()}] there`)).toBe('hi there')
      expect(cleanTranscript(`hi (${t}) there`)).toBe('hi there')
    }
  })
  it('handles the documented cases', () => {
    expect(cleanTranscript('[BLANK_AUDIO]')).toBe('')
    expect(cleanTranscript('♪ la ♪')).toBe('la')
    expect(cleanTranscript('I (think) so')).toBe('I (think) so')
    expect(cleanTranscript('  a   b ')).toBe('a b')
  })
  it('finalizeTranscript collapses repetition then cleans', () => {
    expect(finalizeTranscript('go go go go go [silence]')).toBe('go')
    expect(finalizeTranscript('[BLANK_AUDIO]')).toBe('')
  })
})

describe('isStopUtterance', () => {
  it('matches whole stop utterances', () => {
    for (const t of ['stop', 'Stop.', ' cancel! ', 'Never mind.', 'nevermind']) expect(isStopUtterance(t)).toBe(true)
  })
  it('rejects longer utterances', () => {
    expect(isStopUtterance('stop the timer')).toBe(false)
    expect(isStopUtterance('')).toBe(false)
  })
})
