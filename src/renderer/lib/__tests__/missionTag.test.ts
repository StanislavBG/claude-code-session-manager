import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { isAgentName, missionTagFor, ownerMission } from '../missionTag'
import { TAG_LIBRARY, missionLabel } from '../tagLibrary'
import { ticketTagTone } from '../ticketDisplay'

const NEUTRAL = { bg: 'bg-bg-elev', text: 'text-fg-dim' }
const NONE = { id: 'none', label: 'No mission', tone: NEUTRAL }

// Read as text: a static import of the untyped tailwind config fails typecheck (TS7016).
const TAILWIND = readFileSync(path.resolve(process.cwd(), 'tailwind.config.js'), 'utf8')

function hexOf(token: string): string {
  const hex = TAILWIND.match(new RegExp(`^\\s*'?${token}'?:\\s*(?:\\{\\s*DEFAULT:\\s*)?'(#[0-9a-fA-F]{6})'`, 'm'))?.[1]
  if (!hex) throw new Error(`colour token "${token}" not found in tailwind.config.js`)
  return hex
}

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))

function luminance(channels: number[]): number {
  const [r, g, b] = channels.map((c) => {
    const v = c / 255
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrast(a: number[], b: number[]): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

describe('missionTagFor', () => {
  it('uses the library label and ticket tone for every known tag', () => {
    for (const { tag } of TAG_LIBRARY) {
      const { bg, text } = ticketTagTone(tag)
      expect(missionTagFor(tag)).toEqual({ id: tag, label: missionLabel(tag), tone: { bg, text } })
    }
    expect(missionTagFor('portfolio').label).toBe('Portfolio Optimization')
  })

  it.each([
    ['dev-lead', 'Dev lead'],
    ['plan-reviewer', 'Plan reviewer'],
    ['validator', 'Validator'],
    ['kiln-evaluator', 'Kiln evaluator'],
    ['some_new_mission', 'Some new mission'],
  ])('humanises %s', (id, label) => {
    expect(missionTagFor(id)).toMatchObject({ id, label })
  })

  it.each([null, undefined, '', '   '])('gives No mission for %j', (id) => {
    expect(missionTagFor(id)).toEqual(NONE)
  })

  it('gives the three job missions different tones', () => {
    const tones = ['dev-lead', 'validator', 'plan-reviewer'].map((id) => JSON.stringify(missionTagFor(id).tone))
    expect(new Set(tones).size).toBe(3)
  })

  it('gives unseen ids a stable, non-neutral tone and spreads them over the list', () => {
    expect(missionTagFor('kiln-evaluator')).toEqual(missionTagFor('kiln-evaluator'))
    const tones = new Set<string>()
    for (let i = 0; i < 100; i++) {
      const { tone } = missionTagFor(`mission-${i}`)
      expect(tone.bg).toMatch(/^bg-/)
      expect(tone.text).toMatch(/^text-/)
      expect(tone).not.toEqual(NEUTRAL)
      tones.add(JSON.stringify(tone))
    }
    expect(tones.size).toBeGreaterThan(1)
  })

  it('gives background roles their fixed filled tones', () => {
    expect(missionTagFor('dev-lead').tone).toEqual({ bg: 'bg-hive-teal-dark', text: 'text-white' })
    expect(missionTagFor('validator').tone).toEqual({ bg: 'bg-sage-dark', text: 'text-white' })
    expect(missionTagFor('plan-reviewer').tone).toEqual({ bg: 'bg-honey-dark', text: 'text-white' })
  })

  it('never gives a background role or unseen id the tone of a session mission', () => {
    const sessionTones = TAG_LIBRARY.map(({ tag }) => missionTagFor(tag).tone)
    const ids = ['dev-lead', 'validator', 'plan-reviewer', ...Array.from({ length: 50 }, (_, i) => `unseen-${i}`)]
    const filled = new Set<string>()
    for (const id of ids) {
      const { tone } = missionTagFor(id)
      expect(tone.text).toBe('text-white')
      expect(sessionTones).not.toContainEqual(tone)
      filled.add(tone.bg)
    }
    expect([...filled].sort()).toEqual(['bg-accent-dark', 'bg-hive-teal-dark', 'bg-honey-dark', 'bg-sage-dark'])
    for (const bg of filled) {
      expect(contrast(rgb('#ffffff'), rgb(hexOf(bg.slice('bg-'.length)))), bg).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('fails on a colour token that is not in the config', () => {
    expect(() => hexOf('no-such-colour')).toThrow('not found')
  })

  it.each(['constructor', 'toString', '__proto__'])('treats the prototype name %s as an unseen id', (id) => {
    const tag = missionTagFor(id)
    expect(tag.id).toBe(id)
    expect(tag.label).toEqual(expect.any(String))
    expect(tag.tone).toEqual({ bg: expect.stringMatching(/^bg-/), text: expect.stringMatching(/^text-/) })
  })
})

describe('isAgentName', () => {
  it.each([
    ['sm', true],
    ['claude', true],
    ['architect', true],
    ['dev-lead', false],
    ['validator', false],
    ['unknown', false],
    ['constructor', false],
    ['', false],
  ])('%j -> %s', (id, expected) => {
    expect(isAgentName(id)).toBe(expected)
  })
})

describe('ownerMission', () => {
  const src = {
    jobs: [
      { slug: 'plain' },
      { slug: 'empty', agentType: '' },
      { slug: 'check', agentType: 'validator' },
      { slug: 'home', agentType: 'project-home-builder' },
      { slug: 'sm-tagged', agentType: 'sm', sourcePromptId: 'e-bug', epic: 'e-feature' },
      { slug: 'sm-epic', agentType: 'sm', sourcePromptId: null, epic: 'e-feature' },
      { slug: 'sm-untagged', agentType: 'sm', sourcePromptId: 'e-none' },
      { slug: 'sm-gone', agentType: 'sm', sourcePromptId: 'e-gone' },
      { slug: 'sm-bare', agentType: 'sm' },
      { slug: 'claude', agentType: 'claude', epic: 'e-bug' },
      { slug: 'architect', agentType: 'architect', epic: 'e-bug' },
    ],
    epics: {
      'e-bug': { tag: 'bug', claudeSessionId: 's-bug' },
      'e-feature': { tag: 'feature' },
      'e-none': { claudeSessionId: 's-none' },
    },
    liveTabs: [
      { tabId: 't-bug', sessionUuid: 's-bug' },
      { tabId: 't-none', sessionUuid: 's-none' },
      { tabId: 't-loose', sessionUuid: 's-loose' },
    ],
  }

  it.each([
    ['scheduler:plain', 'Dev lead'],
    ['scheduler:empty', 'Dev lead'],
    ['scheduler:check', 'Validator'],
    ['scheduler:home', 'Project Home Builder'],
    ['scheduler:sm-tagged', 'Bug'],
    ['scheduler:sm-epic', 'Feature'],
    ['scheduler:sm-untagged', 'No mission'],
    ['scheduler:sm-gone', 'No mission'],
    ['scheduler:sm-bare', 'No mission'],
    ['scheduler:claude', 'Bug'],
    ['scheduler:architect', 'Bug'],
    ['chat:e-bug', 'Bug'],
    ['chat:e-none', 'No mission'],
    ['live:t-bug', 'Bug'],
    ['live:t-none', 'No mission'],
    ['live:t-loose', 'No mission'],
  ])('%s is on %s', (owner, label) => {
    expect(ownerMission(owner, src)?.label).toBe(label)
  })

  it.each(['scheduler:gone', 'chat:gone', 'chat:constructor', 'live:gone', 'task:plain', 'plain', ''])(
    'gives null for %j',
    (owner) => {
      expect(ownerMission(owner, src)).toBeNull()
    },
  )
})
