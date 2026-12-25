// @vitest-environment jsdom
/**
 * ArtifactList — the compact, presentational artifact list: session/project
 * scope, kind chips + search over every row, 100-row paging, arrow keys, and
 * its three empty states.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { ArtifactList, artifactKey, type ArtifactScope, type KindPick } from '../ArtifactList'
import { formatTurnTimeFull } from '../../../lib/formatTime'
import type { ArtifactEntry } from '../../../../preload/api'

const NOW = Date.parse('2026-12-01T12:00:00.000Z')
const minutesAgo = (m: number) => new Date(NOW - m * 60_000).toISOString()

const entry = (over: Partial<ArtifactEntry> = {}): ArtifactEntry => ({
  name: 'a.md',
  title: 'Alpha',
  kind: 'doc',
  size: 2048,
  createdAt: minutesAgo(5),
  producer: { epicId: 'e1', prdSlug: '12-build', sessionId: null, taskId: null },
  ownerId: 'e1',
  epicTitle: 'Epic One',
  ...over,
})

const many = (n: number, over: (i: number) => Partial<ArtifactEntry> = () => ({})) =>
  Array.from({ length: n }, (_, i) => entry({ name: `f${i}.md`, title: `Item ${i}`, createdAt: minutesAgo(i + 1), ...over(i) }))

let container: HTMLDivElement
let root: Root
const onOpen = vi.fn()
const onScopeChange = vi.fn()

interface MountOpts { artifacts: ArtifactEntry[]; sessionId?: string | null; scope?: ArtifactScope; selectedKey?: string | null }

function Host({ artifacts, sessionId = 'e1', scope: initial = 'session', selectedKey = null }: MountOpts) {
  const [scope, setScope] = useState<ArtifactScope>(initial)
  const [query, setQuery] = useState('')
  const [pickedKind, setPickedKind] = useState<KindPick>('all')
  return (
    <ArtifactList
      artifacts={artifacts}
      sessionId={sessionId}
      scope={scope}
      onScopeChange={(s) => { onScopeChange(s); setScope(s) }}
      selectedKey={selectedKey}
      onOpen={onOpen}
      query={query}
      onQueryChange={setQuery}
      pickedKind={pickedKind}
      onPickedKindChange={setPickedKind}
    />
  )
}

const mount = (opts: MountOpts) => act(() => root.render(<Host {...opts} />))

const all = (id: string) => [...container.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)]
const one = (id: string) => all(id)[0] ?? null
const rows = () => all('artifact-row')
const titles = () => all('artifact-row-title').map((e) => e.textContent)
const click = (el: HTMLElement | null) => act(() => { if (!el) throw new Error('nothing to click'); el.click() })
const chips = () => [...(one('artifact-kinds')?.querySelectorAll('button') ?? [])]
const chip = (label: string) => chips().find((b) => b.textContent?.startsWith(label)) ?? null
const press = (el: Element, key: string) =>
  act(() => { el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) })
function search(value: string) {
  const input = container.querySelector<HTMLInputElement>('input[type="search"]')!
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  onOpen.mockReset()
  onScopeChange.mockReset()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.useRealTimers()
})

describe('rows', () => {
  it('ac-1: opens the clicked artifact and marks the selected ownerId/name', () => {
    const a = entry()
    const b = entry({ name: 'b.md', title: 'Beta', createdAt: minutesAgo(9) })
    expect(artifactKey(a)).toBe('e1/a.md')
    mount({ artifacts: [a, b], selectedKey: 'e1/b.md' })
    expect(rows().map((r) => r.getAttribute('aria-current'))).toEqual([null, 'true'])
    click(rows()[0])
    expect(onOpen).toHaveBeenCalledTimes(1)
    expect(onOpen).toHaveBeenCalledWith(a)
  })

  it('ac-2: is one h-7 line with glyph, title and age; the tooltip carries the rest', () => {
    mount({ artifacts: [entry(), entry({ name: 'raw.md', title: null, createdAt: minutesAgo(9) })] })
    const row = rows()[0]
    expect(row.className.split(' ')).toEqual(expect.arrayContaining(['h-7', 'whitespace-nowrap']))
    expect(row.querySelector('svg')).not.toBeNull()
    expect(titles()).toEqual(['Alpha', 'raw.md'])
    expect(row.textContent).toBe('Alpha5m ago')
    expect(row.title.split('\n')).toEqual(['a.md', '2.0 KB', '12-build', formatTurnTimeFull(NOW - 5 * 60_000)])
  })

  it('ac-9: tolerates missing kind, createdAt, size and producer', () => {
    mount({
      artifacts: [
        entry({ name: 'bare.bin', title: null, kind: undefined, createdAt: undefined, size: undefined, producer: null }),
        entry({ name: 'odd.bin', title: 'Odd', kind: 'constructor', createdAt: minutesAgo(9000) }),
      ],
    })
    expect(titles()).toEqual(['Odd', 'bare.bin'])
    expect(rows()[1].textContent).toBe('bare.bin')
    expect(rows()[1].title).toBe('bare.bin')
    expect(chips().map((c) => c.textContent)).toEqual(['All 2', 'Other 2'])
  })
})

describe('scope (ac-3)', () => {
  const list = [
    entry({ name: 'old.md', title: 'Old', createdAt: minutesAgo(50) }),
    entry({ name: 'new.md', title: 'New', ownerId: 'e2', epicTitle: 'Epic Two', createdAt: minutesAgo(1) }),
    entry({ name: 'mid.md', title: 'Mid', createdAt: minutesAgo(20) }),
  ]

  it('session scope lists only that session, with no group titles', () => {
    mount({ artifacts: list })
    expect(titles()).toEqual(['Mid', 'Old'])
    expect(all('artifact-group-title')).toHaveLength(0)
  })

  it('project scope groups by session title, newest group first', () => {
    mount({ artifacts: list })
    click(one('artifact-scope-project'))
    expect(onScopeChange).toHaveBeenCalledWith('project')
    expect(all('artifact-group-title').map((e) => e.textContent)).toEqual(['Epic Two', 'Epic One'])
    expect(titles()).toEqual(['New', 'Mid', 'Old'])
  })

  it('without a session shows the project and hides the toggle', () => {
    mount({ artifacts: list, sessionId: null, scope: 'session' })
    expect(titles()).toEqual(['New', 'Mid', 'Old'])
    expect(one('artifact-scope')).toBeNull()
  })
})

describe('kinds and search (ac-4)', () => {
  const list = [
    entry({ name: 'report.md', title: 'Weekly Report' }),
    entry({ name: 'report.mp4', title: 'Clip', kind: 'video', createdAt: minutesAgo(6) }),
    entry({ name: 'tour.mp4', title: 'Tour', kind: 'video', createdAt: minutesAgo(7) }),
  ]

  it('shows a counted chip only for each kind present', () => {
    mount({ artifacts: list })
    expect(chips().map((c) => c.textContent)).toEqual(['All 3', 'HTML and docs 1', 'Video 2'])
  })

  it('search matches title and file name in any case, and combines with a chip', () => {
    mount({ artifacts: list })
    search('REPORT')
    expect(titles()).toEqual(['Weekly Report', 'Clip'])
    click(chip('Video'))
    expect(titles()).toEqual(['Clip'])
    search('')
    expect(titles()).toEqual(['Clip', 'Tour'])
  })

  it('counts the search matches per chip, and keeps every chip of the scope at 0', () => {
    mount({ artifacts: [...list, entry({ name: 'x.md', title: 'Else', ownerId: 'e2' })] })
    const counts = () => chips().map((c) => c.textContent)
    search('report')
    expect(counts()).toEqual(['All 2', 'HTML and docs 1', 'Video 1'])
    click(chip('Video'))
    search('weekly')
    expect(counts()).toEqual(['All 1', 'HTML and docs 1', 'Video 0'])
    expect(chip('Video')!.getAttribute('aria-pressed')).toBe('true')
    expect(one('artifact-empty-match')).not.toBeNull()
    search('')
    expect(counts()).toEqual(['All 3', 'HTML and docs 1', 'Video 2'])
  })

  it('drops a kind filter that the new scope has no rows for', () => {
    mount({ artifacts: [entry(), entry({ name: 'v.mp4', title: 'V', kind: 'video', ownerId: 'e2' })], scope: 'project' })
    click(chip('Video'))
    expect(titles()).toEqual(['V'])
    click(one('artifact-scope-session'))
    expect(titles()).toEqual(['Alpha'])
  })
})

describe('paging over 500 rows (ac-5)', () => {
  it('renders 100, then 100 more per press, across groups', () => {
    mount({ artifacts: many(500, (i) => ({ ownerId: `e${i % 3}`, epicTitle: `Epic ${i % 3}` })), scope: 'project' })
    expect(rows()).toHaveLength(100)
    click(one('artifact-show-more'))
    expect(rows()).toHaveLength(200)
    for (let i = 0; i < 3; i++) click(one('artifact-show-more'))
    expect(rows()).toHaveLength(500)
    expect(one('artifact-show-more')).toBeNull()
  })

  it('search and chips reach rows that are not rendered, and restart the paging', () => {
    mount({ artifacts: many(500, (i) => (i === 480 ? { kind: 'audio' } : {})) })
    click(one('artifact-show-more'))
    search('item 499')
    expect(titles()).toEqual(['Item 499'])
    search('')
    expect(rows()).toHaveLength(100)
    click(chip('Audio'))
    expect(titles()).toEqual(['Item 480'])
  })
})

describe('keyboard (ac-6)', () => {
  it('moves with Up/Down across groups, stops at the ends, and opens with Enter', () => {
    const list = [entry(), entry({ name: 'b.md', title: 'Beta', ownerId: 'e2', epicTitle: 'Epic Two', createdAt: minutesAgo(9) })]
    mount({ artifacts: list, scope: 'project' })
    act(() => rows()[0].focus())
    press(rows()[0], 'ArrowUp')
    expect(document.activeElement).toBe(rows()[0])
    press(rows()[0], 'ArrowDown')
    expect(document.activeElement).toBe(rows()[1])
    expect(rows().map((r) => r.tabIndex)).toEqual([-1, 0])
    press(rows()[1], 'ArrowDown')
    expect(document.activeElement).toBe(rows()[1])
    press(rows()[1], 'Enter')
    expect(onOpen).toHaveBeenCalledTimes(1)
    expect(onOpen).toHaveBeenCalledWith(list[1])
  })

  it('ignores the keys while focus is outside the rows', () => {
    mount({ artifacts: many(3) })
    const input = container.querySelector<HTMLInputElement>('input[type="search"]')!
    act(() => input.focus())
    for (const target of [input, document.body]) {
      press(target, 'ArrowDown')
      press(target, 'Enter')
    }
    expect(document.activeElement).toBe(input)
    expect(onOpen).not.toHaveBeenCalled()
  })
})

describe('empty states (ac-7)', () => {
  it('an empty session links to the project when the project has artifacts', () => {
    mount({ artifacts: [entry({ ownerId: 'e2' })] })
    expect(one('artifact-empty-session')?.textContent).toContain('No artifacts in this session')
    click(one('artifact-empty-show-project'))
    expect(onScopeChange).toHaveBeenCalledWith('project')
    expect(rows()).toHaveLength(1)
  })

  it('an empty session in an empty project has no link', () => {
    mount({ artifacts: [] })
    expect(one('artifact-empty-session')).not.toBeNull()
    expect(one('artifact-empty-show-project')).toBeNull()
  })

  it('an empty project says so', () => {
    mount({ artifacts: [], scope: 'project' })
    expect(one('artifact-empty-project')?.textContent).toContain('No artifacts in this project')
    expect(one('artifact-empty-session')).toBeNull()
  })

  it('no match offers Clear, which resets search and chip', () => {
    mount({ artifacts: [entry(), entry({ name: 'v.mp4', title: 'V', kind: 'video' })] })
    click(chip('Video'))
    search('zzz')
    expect(one('artifact-empty-match')).not.toBeNull()
    click(one('artifact-empty-clear'))
    expect(rows()).toHaveLength(2)
    expect(container.querySelector<HTMLInputElement>('input[type="search"]')!.value).toBe('')
  })
})
