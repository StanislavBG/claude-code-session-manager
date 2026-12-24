// @vitest-environment jsdom
import { useState } from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { MdFixList, buildFixList, chooseKeeper, fixListCount, type MdFixActions, type MdFixRow } from '../MdFixList'
import { MdNetworkCards } from '../MdLinkMap'
import type { MdDoc, MdDocRole, MdDuplicatePair, MdNetwork, MdNetworkFinding, MdNetworkNode } from '../../../../../../preload/api'

function censusDoc(path: string, role: MdDocRole, linkedFrom: number): MdDoc {
  return { path, role, depth: 1, lines: 10, bytes: 100, lastCommitMs: null, commits: 1, linkedFrom, codeRefs: 0, codeRefFiles: [], deadRefs: [], ambiguousRefs: [], changedSince: [], collection: null }
}

function node(path: string, depth: number): MdNetworkNode {
  return { id: path, path, depth, type: depth === 0 ? 'hub' : 'doc', linksOut: 0, linkedFrom: 1 }
}

const BROKEN: MdNetworkFinding = {
  type: 'broken-link', file: 'README.md', line: 3, target: 'docs/missing.md', to: 'docs/missing.md',
  where: 'README.md:3 → docs/missing.md', detail: 'The link target doesn’t exist.',
}
const LOCAL: MdNetworkFinding = {
  type: 'broken-link', file: 'README.md', line: 7, target: 'notes/private.md', to: 'notes/private.md',
  where: 'README.md:7 → notes/private.md', detail: 'The link target is not tracked in git.', localOnly: true,
}
const ORPHAN: MdNetworkFinding = {
  type: 'orphan', where: 'notes/', count: 2, paths: ['notes/a.md', 'notes/b.md'], detail: 'No link path reaches these 2 docs.',
}

const DOCS = [
  censusDoc('CLAUDE.md', 'map', 0),
  censusDoc('README.md', 'map', 1),
  censusDoc('docs/topic.md', 'doc', 1),
  censusDoc('docs/other.md', 'doc', 4),
  censusDoc('src/CLAUDE.md', 'scoped', 2),
  censusDoc('.claude/agents/x.md', 'agent', 0),
]

function net(findings: MdNetworkFinding[], duplicates: MdDuplicatePair[]): MdNetwork {
  const nodes = [node('CLAUDE.md', 0), node('README.md', 1), node('docs/topic.md', 1), node('docs/other.md', 1), node('src/CLAUDE.md', 1)]
  return {
    ok: true, root: 'CLAUDE.md', nodes,
    edges: [
      { from: 'CLAUDE.md', to: 'README.md' }, { from: 'CLAUDE.md', to: 'docs/topic.md' },
      { from: 'CLAUDE.md', to: 'docs/other.md' }, { from: 'CLAUDE.md', to: 'src/CLAUDE.md' },
      { from: 'README.md', to: 'docs/missing.md', broken: true },
    ],
    findings, docs: nodes.length, links: 5, scopes: [],
    census: { docs: DOCS, collections: [], counts: { tracked: 6, network: 5, records: 0, unlinked: 1, byRole: { map: 2, scoped: 1, agent: 1, record: 0, doc: 2 } }, gitWindow: { commits: 0, oldestMs: null }, warnings: [] },
    duplicates,
  }
}

describe('chooseKeeper', () => {
  it('always keeps a map, whichever side it is on, even over a topic doc with more links', () => {
    expect(chooseKeeper({ a: 'CLAUDE.md', b: 'docs/topic.md', sharedRuns: 3, samples: [] }, DOCS)).toEqual({ keeper: 'CLAUDE.md', other: 'docs/topic.md' })
    expect(chooseKeeper({ a: 'docs/other.md', b: 'CLAUDE.md', sharedRuns: 3, samples: [] }, DOCS)).toEqual({ keeper: 'CLAUDE.md', other: 'docs/other.md' })
    expect(chooseKeeper({ a: 'src/CLAUDE.md', b: 'README.md', sharedRuns: 3, samples: [] }, DOCS).keeper).toBe('README.md')
  })

  it('keeps the topic doc over a scoped or agent doc, whichever side it is on', () => {
    expect(chooseKeeper({ a: 'docs/topic.md', b: 'src/CLAUDE.md', sharedRuns: 3, samples: [] }, DOCS)).toEqual({ keeper: 'docs/topic.md', other: 'src/CLAUDE.md' })
    expect(chooseKeeper({ a: '.claude/agents/x.md', b: 'docs/topic.md', sharedRuns: 3, samples: [] }, DOCS).keeper).toBe('docs/topic.md')
  })

  it('breaks a tie by the higher linkedFrom, then the first doc', () => {
    expect(chooseKeeper({ a: 'docs/topic.md', b: 'docs/other.md', sharedRuns: 3, samples: [] }, DOCS)).toEqual({ keeper: 'docs/other.md', other: 'docs/topic.md' })
    expect(chooseKeeper({ a: 'CLAUDE.md', b: 'README.md', sharedRuns: 3, samples: [] }, DOCS).keeper).toBe('README.md')
    expect(chooseKeeper({ a: '.claude/agents/x.md', b: 'src/CLAUDE.md', sharedRuns: 3, samples: [] }, DOCS).keeper).toBe('src/CLAUDE.md')
    expect(chooseKeeper({ a: 'x.md', b: 'y.md', sharedRuns: 3, samples: [] }, DOCS)).toEqual({ keeper: 'x.md', other: 'y.md' })
  })
})

describe('buildFixList', () => {
  const DUP: MdDuplicatePair = { a: 'CLAUDE.md', b: 'docs/topic.md', sharedRuns: 5, samples: ['x'] }
  const COPY: MdDuplicatePair = { a: 'docs/topic.md', b: 'docs/other.md', sharedRuns: 1, samples: ['y'], copy: true }

  it('ranks duplicates first, then broken links, then orphans', () => {
    const rows = buildFixList(net([ORPHAN, BROKEN, LOCAL], [DUP, COPY]))
    expect(rows.map((r) => r.kind)).toEqual(['duplicate', 'duplicate', 'broken-link', 'broken-link', 'orphan'])
    expect(rows.map((r) => r.findingIndex)).toEqual([null, null, 1, 2, 0])
    expect(fixListCount(net([ORPHAN, BROKEN, LOCAL], [DUP, COPY]))).toBe(5)
  })

  it('gives each row a stable id without a line number, and orphan rows their paths', () => {
    const rows = buildFixList(net([ORPHAN, BROKEN], [DUP]))
    expect(rows.map((r) => r.id)).toEqual(['duplicate:CLAUDE.md|docs/topic.md', 'broken-link:README.md -> docs/missing.md', 'orphan:notes/'])
    expect(rows.map((r) => r.paths)).toEqual([undefined, undefined, ['notes/a.md', 'notes/b.md']])
  })

  it('says where duplicated text should live; a copy pair says keep one', () => {
    const [dup, copy] = buildFixList(net([], [DUP, COPY]))
    expect(dup.where).toBe('Same text in CLAUDE.md and docs/topic.md (5 shared runs)')
    expect(dup.detail).toBe('Keep the rule in CLAUDE.md; replace the copy in docs/topic.md with a link to it')
    expect(dup.open).toBe('docs/topic.md')
    expect(copy.where).toBe('Same text in docs/topic.md and docs/other.md (1 shared run)')
    expect(copy.detail).toBe('Full copy: keep one. Keep it in docs/other.md; link to it from docs/topic.md')
  })

  it('a localOnly broken link says it works only on this machine; others keep the scan detail', () => {
    const [broken, local] = buildFixList(net([BROKEN, LOCAL], []))
    expect(broken.detail).toBe(BROKEN.detail)
    expect(local.detail).toBe('Works only on this machine: notes/private.md is not tracked in git.')
  })

  it('treats a scan without duplicates or census as findings only', () => {
    const bare = { ...net([BROKEN], []), duplicates: undefined, census: undefined as unknown as MdNetwork['census'] }
    expect(buildFixList(bare).map((r) => r.kind)).toEqual(['broken-link'])
    expect(fixListCount(bare)).toBe(1)
  })
})

let container: HTMLDivElement | null = null
let root: Root | null = null

beforeEach(() => {
  ;(window as unknown as { api: unknown }).api = { shell: { open: vi.fn().mockResolvedValue({ ok: true }) } }
})

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  container = null
  root = null
})

function mount(n: MdNetwork) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root!.render(<MdNetworkCards cwd="/p/alpha" network={n} />))
}

const all = (id: string) => Array.from(container!.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`))
const hot = () => all('md-link-map-node').filter((g) => g.getAttribute('data-state') === 'hot').map((g) => g.getAttribute('data-node-id'))
const hover = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })) })

describe('MdNetworkCards with the fix list', () => {
  it('renders ranked rows with their text and lights each row’s map nodes on hover', () => {
    mount(net([ORPHAN, LOCAL], [{ a: 'CLAUDE.md', b: 'docs/topic.md', sharedRuns: 2, samples: [] }]))
    expect(container!.querySelector('[data-testid="md-findings"]')).toBeNull()
    const rows = all('md-fix-row')
    expect(rows.map((r) => r.getAttribute('data-type'))).toEqual(['duplicate', 'broken-link', 'orphan'])
    expect(all('md-fix-count')[0].textContent).toBe('3')
    expect(all('md-fix-detail').map((d) => d.textContent)).toEqual([
      'Keep the rule in CLAUDE.md; replace the copy in docs/topic.md with a link to it',
      'Works only on this machine: notes/private.md is not tracked in git.',
      ORPHAN.detail,
    ])
    const where = all('md-fix-where')
    expect(where.every((w) => !w.className.includes('break-all'))).toBe(true)
    expect(where.every((w) => w.className.includes('[overflow-wrap:anywhere]'))).toBe(true)
    expect(all('md-fix-detail').every((d) => !d.className.includes('break-all') && !d.className.includes('[overflow-wrap:anywhere]'))).toBe(true)
    expect(all('md-fix-open').map((b) => b.textContent)).toEqual(['Open docs/topic.md', 'Open', 'Open'])
    act(() => all('md-fix-open')[0].click())
    expect((window.api as unknown as { shell: { open: ReturnType<typeof vi.fn> } }).shell.open).toHaveBeenCalledWith({ as: 'revealPath', path: '/p/alpha/docs/topic.md' })
    hover(rows[0])
    expect(hot()).toEqual(['CLAUDE.md', 'docs/topic.md'])
    expect(all('md-link-map-caption')[0].textContent).toBe('duplicate · Same text in CLAUDE.md and docs/topic.md (2 shared runs)')
    hover(rows[2])
    expect(hot()).toEqual(['orphan:notes/'])
  })

  it('stacks the FIX LIST card above the LINK MAP card, each full width', () => {
    mount(net([BROKEN], []))
    const list = all('md-fix-list')[0]
    const map = all('md-link-map')[0]
    const wrap = list.parentElement!
    expect(map.parentElement).toBe(wrap)
    expect(Array.from(wrap.children)).toEqual([list, map])
    expect(wrap.className).toContain('flex-col')
    expect(wrap.className).not.toContain('flex-wrap')
    for (const card of [list, map]) {
      expect(card.className).toContain('w-full')
      expect(card.className).not.toMatch(/flex-\[/)
    }
  })

  it('names a nested doc by <parent>/<file> and a root doc by its file name on Open', () => {
    mount(net([], [
      { a: 'CLAUDE.md', b: 'src/CLAUDE.md', sharedRuns: 2, samples: [] },
      { a: 'README.md', b: 'CLAUDE.md', sharedRuns: 2, samples: [] },
    ]))
    expect(all('md-fix-open').map((b) => b.textContent)).toEqual(['Open src/CLAUDE.md', 'Open CLAUDE.md'])
    expect(all('md-fix-open').every((b) => b.className.includes('[overflow-wrap:anywhere]'))).toBe(true)
  })
})

describe('MdFixList actions', () => {
  const ROWS = buildFixList(net([BROKEN, LOCAL, ORPHAN], []))
  const [FIRST, SECOND, THIRD] = ROWS

  function actionsOf(over: Partial<MdFixActions> = {}): MdFixActions {
    return { onFix: vi.fn(), notes: {}, onNote: vi.fn(), fixing: new Map(), busy: false, ...over }
  }

  /** Holds the notes, as the owner of the card does. */
  function Host({ rows, actions }: { rows: readonly MdFixRow[]; actions?: MdFixActions }) {
    const [notes, setNotes] = useState<Record<string, string>>(actions?.notes ?? {})
    const live = actions && {
      ...actions,
      notes,
      onNote: (id: string, text: string) => {
        actions.onNote(id, text)
        setNotes((n) => ({ ...n, [id]: text }))
      },
    }
    return <MdFixList cwd="/p/alpha" rows={rows} hovered={null} onHover={() => {}} actions={live} />
  }

  function mountList(actions?: MdFixActions, rows: readonly MdFixRow[] = ROWS) {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    act(() => root!.render(<Host rows={rows} actions={actions} />))
  }

  const buttons = (id: string) => all(id) as HTMLButtonElement[]
  const click = (el: HTMLElement) => act(() => el.click())
  const type = (el: HTMLElement, text: string) =>
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, text)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    })

  it('offers only Open without the actions prop', () => {
    mountList()
    expect(all('md-fix-header')[0].textContent).toBe('FIX LIST3')
    expect(container!.querySelectorAll('button')).toHaveLength(3)
    expect(all('md-fix-open')).toHaveLength(3)
    expect(all('md-fix-fixing')).toHaveLength(0)
  })

  it('Fix sends only its own row, beside Comment and Open', () => {
    const actions = actionsOf()
    mountList(actions)
    expect(buttons('md-fix-fix').map((b) => b.textContent)).toEqual(['Fix', 'Fix', 'Fix'])
    expect(all('md-fix-comment')).toHaveLength(3)
    expect(all('md-fix-open')).toHaveLength(3)
    click(all('md-fix-fix')[1])
    expect(actions.onFix).toHaveBeenCalledTimes(1)
    expect(actions.onFix).toHaveBeenCalledWith([SECOND])
  })

  it('Comment opens a labelled note that is kept after it is closed and reopened', () => {
    const actions = actionsOf()
    mountList(actions)
    const comment = all('md-fix-comment')[0]
    expect(comment.textContent).toBe('Comment')
    expect(comment.getAttribute('aria-expanded')).toBe('false')
    expect(all('md-fix-note')).toHaveLength(0)

    click(comment)
    expect(comment.getAttribute('aria-expanded')).toBe('true')
    expect(all('md-fix-note')).toHaveLength(1)
    const note = all('md-fix-note')[0] as HTMLTextAreaElement
    expect(note.maxLength).toBe(500)
    expect(note.labels![0].textContent).not.toBe('')
    expect(all('md-fix-row')[0].textContent).toContain('Sent with Fix or Fix all.')

    type(note, '   ')
    expect(comment.textContent).toBe('Comment')
    type(note, 'Drop the link')
    expect(actions.onNote).toHaveBeenLastCalledWith(FIRST.id, 'Drop the link')

    click(comment)
    expect(all('md-fix-note')).toHaveLength(0)
    expect(all('md-fix-comment').map((b) => b.textContent)).toEqual(['Comment added', 'Comment', 'Comment'])
    click(comment)
    expect((all('md-fix-note')[0] as HTMLTextAreaElement).value).toBe('Drop the link')
  })

  it('Fix all counts and sends the rows no session is fixing, in list order', () => {
    const actions = actionsOf({ fixing: new Map([[SECOND.id, 'sess-2']]) })
    mountList(actions)
    const fixAll = buttons('md-fix-all')[0]
    expect(all('md-fix-header')[0].contains(fixAll)).toBe(true)
    expect(fixAll.textContent).toBe('Fix all (2)')
    click(fixAll)
    expect(actions.onFix).toHaveBeenCalledTimes(1)
    expect(actions.onFix).toHaveBeenCalledWith([FIRST, THIRD])
  })

  it('has no Fix all without rows', () => {
    mountList(actionsOf(), [])
    expect(all('md-fix-all')).toHaveLength(0)
    expect(all('md-fix-empty')).toHaveLength(1)
  })

  it('disables Fix all when every row is being fixed, and each Fix still works', () => {
    const actions = actionsOf({ fixing: new Map(ROWS.map((r) => [r.id, 's'])) })
    mountList(actions)
    expect(buttons('md-fix-all')[0].textContent).toBe('Fix all (0)')
    expect(buttons('md-fix-all')[0].disabled).toBe(true)
    all('md-fix-fix').forEach(click)
    expect(vi.mocked(actions.onFix).mock.calls).toEqual(ROWS.map((r) => [[r]]))
  })

  it('marks a row being fixed and opens its session', () => {
    const onOpenSession = vi.fn()
    mountList(actionsOf({ fixing: new Map([[SECOND.id, 'sess-2']]), onOpenSession }))
    expect(all('md-fix-fixing').map((e) => e.textContent)).toEqual(['Fix session open'])
    const row = all('md-fix-row')[1]
    expect(row.contains(all('md-fix-fixing')[0])).toBe(true)
    expect(all('md-fix-comment')).toHaveLength(3)
    const open = Array.from(container!.querySelectorAll('button')).filter((b) => b.textContent === 'Open session')
    expect(open).toHaveLength(1)
    click(open[0])
    expect(onOpenSession).toHaveBeenCalledWith('sess-2')
  })

  it('has no Open session button without onOpenSession', () => {
    mountList(actionsOf({ fixing: new Map([[SECOND.id, 'sess-2']]) }))
    expect(all('md-fix-fixing')).toHaveLength(1)
    expect(container!.textContent).not.toContain('Open session')
  })

  it('disables every fix button while busy', () => {
    mountList(actionsOf({ busy: true }))
    expect(buttons('md-fix-all')[0].textContent).toBe('Starting…')
    expect([...buttons('md-fix-all'), ...buttons('md-fix-fix')].map((b) => b.disabled)).toEqual([true, true, true, true])
  })

  it('disables every fix button with the reason as its title when unavailable', () => {
    mountList(actionsOf({ unavailable: 'Turn on the fix tool first' }))
    for (const b of [...buttons('md-fix-all'), ...buttons('md-fix-fix')]) {
      expect(b.disabled).toBe(true)
      expect(b.title).toBe('Turn on the fix tool first')
    }
    expect(buttons('md-fix-comment').every((b) => !b.disabled)).toBe(true)
  })
})
