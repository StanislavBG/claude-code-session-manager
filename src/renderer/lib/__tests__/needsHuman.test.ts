import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { epicHasOpenQuestion, hasOpenFeedQuestion, parkedJobLine } from '../needsHuman'

const BASE = 'PRD 3589-x is parked and the scheduler is fixing it — nothing is needed from you.'

describe('epicHasOpenQuestion', () => {
  it('is true when the Epic chat has a needs-input ticket', () => {
    const chats = { e1: { ticketHistory: [{ status: 'answered' }, { status: 'needs-input' }] } }
    expect(epicHasOpenQuestion('e1', chats)).toBe(true)
  })

  it('is false when every ticket is answered', () => {
    const chats = { e1: { ticketHistory: [{ status: 'answered' }, { status: 'answered' }] } }
    expect(epicHasOpenQuestion('e1', chats)).toBe(false)
  })

  it('is false when the Epic has no chat or no ticket history', () => {
    expect(epicHasOpenQuestion('missing', {})).toBe(false)
    expect(epicHasOpenQuestion('e1', { e1: {} })).toBe(false)
  })

  it('only looks at the named Epic', () => {
    const chats = { other: { ticketHistory: [{ status: 'needs-input' }] } }
    expect(epicHasOpenQuestion('e1', chats)).toBe(false)
  })
})

describe('parkedJobLine', () => {
  const line = (error?: string | null) => parkedJobLine({ slug: '3589-x', error })

  it('has no cause sentence for a null or missing error', () => {
    expect(line(null)).toBe(BASE)
    expect(line(undefined)).toBe(BASE)
  })

  it('has no cause sentence for an unmapped error', () => {
    expect(line('something else broke')).toBe(BASE)
  })

  it.each([
    ['worktree_integration_failed: conflict', 'Its commit could not be merged yet.'],
    ['Refusing to integrate: dirty tree', 'Its commit could not be merged yet.'],
    ['SENTINEL_FAIL in gate', 'Its checks did not pass.'],
    ['no_verdict', 'It ended without a verdict.'],
    ['Run ended with No Verdict line', 'It ended without a verdict.'],
  ])('maps %s to a cause sentence', (error, cause) => {
    expect(line(error)).toBe(`${BASE} ${cause}`)
  })
})

const q = (id: string) => ({ id, role: 'question', text: 'which?', at: 1 }) as any
const u = (id: string, text = 'answer') => ({ id, role: 'user', text, at: 2 }) as any

describe('hasOpenFeedQuestion', () => {
  it('is true for an unanswered question turn', () => {
    expect(hasOpenFeedQuestion([u('u0', 'go'), q('q1')])).toBe(true)
  })
  it('is false once a human replied after the question', () => {
    expect(hasOpenFeedQuestion([q('q1'), u('u1')])).toBe(false)
  })
  it('is true for the newest question when an older one was superseded', () => {
    expect(hasOpenFeedQuestion([q('q1'), q('q2')])).toBe(true)
  })
  it('is false with no turns or no question', () => {
    expect(hasOpenFeedQuestion([])).toBe(false)
    expect(hasOpenFeedQuestion(null)).toBe(false)
    expect(hasOpenFeedQuestion([u('u1')])).toBe(false)
  })
})

describe('other needs-you consumers stay on ticket history', () => {
  it('epicHasOpenQuestion ignores an open feed question', () => {
    const chats = { e1: { ticketHistory: [], turns: [q('q1')] } as any }
    expect(epicHasOpenQuestion('e1', chats)).toBe(false)
  })
  it('only EpicDetail imports hasOpenFeedQuestion', () => {
    const root = join(__dirname, '..', '..')
    const hits: string[] = []
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name)
        if (statSync(p).isDirectory()) { if (name !== '__tests__' && name !== 'node_modules') walk(p); continue }
        if (!/\.tsx?$/.test(name) || p.endsWith(join('lib', 'needsHuman.ts'))) continue
        if (readFileSync(p, 'utf8').includes('hasOpenFeedQuestion')) hits.push(p.slice(root.length + 1))
      }
    }
    walk(root)
    expect(hits).toEqual([join('components', 'epics', 'EpicDetail.tsx')])
  })
})
