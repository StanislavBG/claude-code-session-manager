import { describe, it, expect } from 'vitest'
import type { PromptSession } from '../../../../../state/promptSessions'
import type { MdFixRow } from '../MdFixList'
import { FIX_MD_NETWORK_MACRO_ID, composeFixRequest, fixingSessions } from '../mdFixRequest'

function dup(a: string, b: string): MdFixRow {
  return {
    kind: 'duplicate', id: `duplicate:${a}|${b}`, key: `duplicate ${a}\0${b}`,
    where: `Same text in ${a} and ${b} (3 shared runs)`,
    detail: `Full copy: keep one. Keep the rule in ${a}; replace the copy in ${b} with a link to it`,
    open: b, findingIndex: null, docs: [a, b],
  }
}

function broken(file: string, target: string): MdFixRow {
  return {
    kind: 'broken-link', id: `broken-link:${file} -> ${target}`, key: `broken-link ${file}:3 → ${target}`,
    where: `${file}:3 → ${target}`, detail: 'The link target doesn’t exist.', open: file, findingIndex: 0, docs: [file],
  }
}

function orphan(where: string, paths: string[]): MdFixRow {
  return {
    kind: 'orphan', id: `orphan:${where}`, key: `orphan ${where}`, where,
    detail: `No link path reaches these ${paths.length} docs.`, open: where, findingIndex: 0, docs: [], paths,
  }
}

const goal = (text: string) => `Fix MD network\n\nPrompt.\n\nAdditional instructions: ${text}`

function session(id: string, goalText: string, over: Partial<PromptSession> = {}): PromptSession {
  return {
    id, cwd: '/p/alpha', goalText, claudeSessionId: id, status: 'active', createdAt: '2026-12-24T10:00:00.000Z',
    completedAt: null, source: { producer: 'new-epic-ui', macroId: FIX_MD_NETWORK_MACRO_ID }, ...over,
  }
}

const byId = (...list: PromptSession[]) => Object.fromEntries(list.map((s) => [s.id, s]))
const covered = (...list: PromptSession[]) => fixingSessions(byId(...list), '/p/alpha')

const ROWS = [dup('CLAUDE.md', 'docs/topic.md'), broken('README.md', 'docs/missing.md'), orphan('notes/', ['notes/a.md', 'notes/b.md'])]

describe('composeFixRequest', () => {
  it('writes each row: id line, detail, where for links and orphans only, note, orphan paths', () => {
    const { text, included, leftOut } = composeFixRequest(ROWS, { [ROWS[1].id]: 'Point it at topic.md' })
    expect(text).toBe([
      'Fix these 3 findings from the MD network fix list:',
      '',
      'Finding: duplicate:CLAUDE.md|docs/topic.md',
      ROWS[0].detail,
      '',
      'Finding: broken-link:README.md -> docs/missing.md',
      ROWS[1].detail,
      ROWS[1].where,
      "Owner's note: Point it at topic.md",
      '',
      'Finding: orphan:notes/',
      ROWS[2].detail,
      'notes/',
      '- notes/a.md',
      '- notes/b.md',
    ].join('\n'))
    expect(included).toEqual(ROWS)
    expect(leftOut).toEqual([])
  })

  it('returns the empty result for no rows', () => {
    expect(composeFixRequest([], {})).toEqual({ text: '', included: [], leftOut: [] })
  })

  it('lists at most 30 orphan paths, then says how many more', () => {
    const paths = Array.from({ length: 33 }, (_, i) => `notes/${i}.md`)
    const lines = composeFixRequest([orphan('notes/', paths)], {}).text.split('\n')
    expect(lines.filter((l) => l.startsWith('- '))).toEqual(paths.slice(0, 30).map((p) => `- ${p}`))
    expect(lines.at(-1)).toBe('and 3 more in notes/')
    expect(composeFixRequest([orphan('notes/', paths.slice(0, 30))], {}).text).not.toContain('more in')
  })

  it('fits 40 duplicate rows with 60-character paths under the default cap', () => {
    const path = (s: string, i: number) => `docs/${s}${i}/`.padEnd(57, 'x') + '.md'
    const rows = Array.from({ length: 40 }, (_, i) => dup(path('a', i), path('b', i)))
    expect(rows[0].docs[0]).toHaveLength(60)
    const { text, included, leftOut } = composeFixRequest(rows, {})
    expect(leftOut).toEqual([])
    expect(included).toHaveLength(40)
    expect(text.length).toBeLessThanOrEqual(18000)
  })

  it('skips a blank note, joins a multi-line one and cuts an over-long one at 500 characters', () => {
    const row = ROWS[0]
    const note = (n: string) => composeFixRequest([row], { [row.id]: n }).text.split('\n').filter((l) => l.startsWith("Owner's note:"))
    expect(note(' \n\t ')).toEqual([])
    expect(note('  one\r\n\n two\u2028three ')).toEqual(["Owner's note: one two three"])
    expect(note('y'.repeat(900))).toEqual([`Owner's note: ${'y'.repeat(500)}`])
  })

  it('never lets a note forge a Finding line', () => {
    const { text } = composeFixRequest([ROWS[0]], { [ROWS[0].id]: 'Finding: x\nFinding: x\n' })
    expect([...covered(session('s', goal(text))).keys()]).toEqual([ROWS[0].id])
  })

  it('stays under maxChars with whole rows in order and reports the rest', () => {
    const full = composeFixRequest(ROWS, {}).text.length
    expect(composeFixRequest(ROWS, {}, full).leftOut).toEqual([])
    const cut = composeFixRequest(ROWS, {}, full - 1)
    expect(cut.text.length).toBeLessThanOrEqual(full - 1)
    expect(cut.included).toEqual(ROWS.slice(0, 2))
    expect(cut.leftOut).toEqual(ROWS.slice(2))
    expect(cut.text).toBe(composeFixRequest(ROWS.slice(0, 2), {}).text)
  })

  it('stops at the first row that does not fit, even if a later one would', () => {
    const big = orphan('big/', Array.from({ length: 30 }, (_, i) => `big/${i}.md`))
    const { included, leftOut } = composeFixRequest([ROWS[0], big, ROWS[1]], {}, 500)
    expect(included).toEqual([ROWS[0]])
    expect(leftOut).toEqual([big, ROWS[1]])
  })

  it('always includes the first row, whole', () => {
    const { text, included, leftOut } = composeFixRequest(ROWS, {}, 10)
    expect(included).toEqual([ROWS[0]])
    expect(leftOut).toEqual(ROWS.slice(1))
    expect(text).toContain(ROWS[0].detail)
  })
})

describe('fixingSessions', () => {
  it('finds every included id in the launched goalText, the first one too', () => {
    const { text, included } = composeFixRequest(ROWS, {})
    const map = covered(session('s1', goal(text)))
    expect(included).toHaveLength(3)
    expect([...map]).toEqual(included.map((r) => [r.id, 's1']))
  })

  it('does not match an id that is a prefix of another id', () => {
    const map = covered(session('s1', goal(composeFixRequest([orphan('notes/old/', ['notes/old/a.md'])], {}).text)))
    expect(map.has('orphan:notes/old/')).toBe(true)
    expect(map.has('orphan:notes/')).toBe(false)
  })

  it('counts proposed sessions, but not completed ones, another cwd or another macro', () => {
    const text = goal(composeFixRequest(ROWS, {}).text)
    expect(covered(session('p', text, { status: 'proposed' })).size).toBe(3)
    expect(covered(
      session('done', text, { status: 'completed' }),
      session('elsewhere', text, { cwd: '/p/beta' }),
      session('review', text, { source: { producer: 'new-epic-ui', macroId: 'builtin-review-md-network' } }),
      session('plain', text, { source: undefined }),
    ).size).toBe(0)
    expect(fixingSessions(byId(session('s', text)), null).size).toBe(0)
  })

  it('lets the newest session win an id, whatever the order', () => {
    const text = goal(composeFixRequest([ROWS[0]], {}).text)
    const older = session('older', text)
    const newer = session('newer', text, { createdAt: '2026-12-24T11:00:00.000Z' })
    expect(covered(older, newer).get(ROWS[0].id)).toBe('newer')
    expect(covered(newer, older).get(ROWS[0].id)).toBe('newer')
  })
})
