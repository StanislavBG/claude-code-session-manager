import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { isDiscussionTag, mergeTicketsForDisplay, ticketDisplayStatus, ticketTagTone } from '../ticketDisplay'
import type { PromptTicket } from '../../state/chat'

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

function ticket(overrides: Partial<PromptTicket>): PromptTicket {
  return {
    id: 'id',
    tabId: 't1',
    sessionId: 's1',
    cwd: '/proj',
    text: 'text',
    status: 'queued',
    createdAt: 0,
    ...overrides,
  }
}

describe('ticketDisplayStatus', () => {
  it('maps every PromptTicket status onto its Almanac PRD status-pill tone', () => {
    expect(ticketDisplayStatus('queued')).toBe('queued')
    expect(ticketDisplayStatus('running')).toBe('running')
    expect(ticketDisplayStatus('dispatched-to-prd')).toBe('dispatched')
    expect(ticketDisplayStatus('done')).toBe('completed')
    expect(ticketDisplayStatus('failed')).toBe('failed')
  })
})

describe('mergeTicketsForDisplay', () => {
  it('orders history first, then the active ticket, then the waiting queue', () => {
    const history = [ticket({ id: 'h1', status: 'done' }), ticket({ id: 'h2', status: 'failed' })]
    const active = ticket({ id: 'a1', status: 'running' })
    const queue = [ticket({ id: 'q1', status: 'queued' }), ticket({ id: 'q2', status: 'queued' })]

    expect(mergeTicketsForDisplay(history, active, queue).map((t) => t.id)).toEqual([
      'h1', 'h2', 'a1', 'q1', 'q2',
    ])
  })

  it('omits the active slot entirely when there is no in-flight ticket', () => {
    const queue = [ticket({ id: 'q1' })]
    expect(mergeTicketsForDisplay([], null, queue).map((t) => t.id)).toEqual(['q1'])
    expect(mergeTicketsForDisplay([], undefined, queue).map((t) => t.id)).toEqual(['q1'])
  })

  it('returns an empty list when there is nothing queued, active, or historical', () => {
    expect(mergeTicketsForDisplay([], null, [])).toEqual([])
  })
})

describe('isDiscussionTag', () => {
  it('is true for discussion and portfolio, false for other tags', () => {
    expect(isDiscussionTag('discussion')).toBe(true)
    expect(isDiscussionTag('portfolio')).toBe(true)
    expect(isDiscussionTag('art')).toBe(false)
    expect(isDiscussionTag('feature')).toBe(false)
    expect(isDiscussionTag(undefined)).toBe(false)
  })
})

describe('ticketTagTone', () => {
  it.each([
    ['feature', 'bg-sage/20', 'text-sage-dark'],
    ['bug', 'bg-accent/15', 'text-accent-dark'],
    ['build', 'bg-hive-teal/20', 'text-hive-teal-dark'],
  ] as const)('%s text is readable on its own tint over white', (tag, bg, text) => {
    const tone = ticketTagTone(tag)
    expect(tone).toMatchObject({ bg, text })
    const [token, percent] = tone.bg.slice('bg-'.length).split('/')
    const alpha = Number(percent) / 100
    const tint = rgb(hexOf(token)).map((c) => c * alpha + 255 * (1 - alpha))
    expect(contrast(rgb(hexOf(tone.text.slice('text-'.length))), tint)).toBeGreaterThanOrEqual(4.5)
  })

  it('fails on a colour token that is not in the config', () => {
    expect(() => hexOf('no-such-colour')).toThrow('not found')
  })
})
