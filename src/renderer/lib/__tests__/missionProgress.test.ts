import { describe, it, expect } from 'vitest'
import { missionLine, missionRounds, missionScoreText } from '../missionProgress'
import type { ScheduleMissionBrief, ScheduleMissionProgress } from '../../../preload/api'

const BRIEF: ScheduleMissionBrief = {
  outcome: 'A clear page',
  qualities: [
    { id: 'clear', name: 'Clear', guide: 'g', pass: 8 },
    { id: 'calm', name: 'Calm look', guide: 'g', pass: 7 },
  ],
}

const progress = (over: Partial<ScheduleMissionProgress> = {}): ScheduleMissionProgress => ({
  status: 'running', round: 2, maxRounds: 4, bestRound: 1, stopReason: null,
  rounds: [
    { n: 1, total: 15, passed: false, scores: { clear: 7.5, calm: 7.5 } },
    { n: 2 },
  ],
  ...over,
})

describe('missionLine', () => {
  it('waits for round 1 while there is no progress', () => {
    expect(missionLine(BRIEF, undefined)).toBe('Waiting for round 1')
    expect(missionLine(BRIEF, progress({ round: 0, bestRound: null, rounds: [] }))).toBe('Waiting for round 1')
  })

  it('running: names the round and the best score', () => {
    expect(missionLine(BRIEF, progress())).toBe('Round 2 of 4, best 15 of 20')
  })

  it('running: shows half points', () => {
    const rounds = [{ n: 1, total: 15.5, passed: false, scores: { clear: 8, calm: 7.5 } }]
    expect(missionLine(BRIEF, progress({ rounds }))).toBe('Round 2 of 4, best 15.5 of 20')
  })

  it('running: leaves the best score out while no round is scored', () => {
    expect(missionLine(BRIEF, progress({ bestRound: null, rounds: [{ n: 1 }] }))).toBe('Round 2 of 4')
  })

  it('waits for its child mission loops', () => {
    expect(missionLine(BRIEF, progress({ status: 'waiting' }))).toBe('Waiting for child mission loops')
    expect(missionRounds(BRIEF, progress({ status: 'waiting' }))[0].heading).toBe('Round 1, 15 of 20, best so far')
  })

  it('says how the mission ended', () => {
    expect(missionLine(BRIEF, progress({ status: 'passed', round: 3, bestRound: 3 }))).toBe('Passed in round 3')
    expect(missionLine(BRIEF, progress({ status: 'stopped', round: 4, bestRound: 2 }))).toBe('Stopped after round 4, kept round 2')
    expect(missionLine(BRIEF, progress({ status: 'failed', bestRound: null, rounds: [{ n: 1 }, { n: 2 }] })))
      .toBe('Mission loop failed after round 2, no scored round')
  })

  it('a failed mission never claims it kept its best round', () => {
    expect(missionLine(BRIEF, progress({ status: 'failed' }))).toBe('Mission loop failed after round 2, best was round 1')
    expect(missionRounds(BRIEF, progress({ status: 'failed' }))[0].heading).toBe('Round 1, 15 of 20, best, not kept')
  })

  it('survives a brief without a quality list', () => {
    expect(missionLine({} as ScheduleMissionBrief, progress())).toBe('Round 2 of 4, best 15 of 20')
    expect(missionRounds(null, progress())[0].scores[0]).toEqual({ id: 'clear', name: 'clear', score: 7.5, needs: null })
  })
})

describe('missionRounds', () => {
  it('is empty without progress', () => {
    expect(missionRounds(BRIEF, undefined)).toEqual([])
  })

  it('lists only scored rounds and words the best one by status', () => {
    const running = missionRounds(BRIEF, progress())
    expect(running.map((r) => r.heading)).toEqual(['Round 1, 15 of 20, best so far'])
    const stopped = missionRounds(BRIEF, progress({
      status: 'stopped', bestRound: 1,
      rounds: [...progress().rounds, { n: 3, total: 12, passed: false, scores: { clear: 6, calm: 6 } }],
    }))
    expect(stopped.map((r) => r.heading)).toEqual(['Round 1, 15 of 20, kept', 'Round 3, 12 of 20'])
    expect(stopped.map((r) => r.best)).toEqual([true, false])
  })

  it('puts each score beside its pass mark', () => {
    expect(missionRounds(BRIEF, progress())[0].scores.map(missionScoreText))
      .toEqual(['Clear: score 7.5, needs 8', 'Calm look: score 7.5, needs 7'])
  })
})
