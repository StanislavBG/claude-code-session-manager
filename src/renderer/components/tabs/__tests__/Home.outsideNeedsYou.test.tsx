// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { NeedsYouSection } from '../Home'
import { useOutsideNeedsYou } from '../../../lib/useOutsideNeedsYou'
import { buildNeedsYouRows, type OutsideItemLite } from '../../../lib/homeNeedsYou'
import { toast } from '../../../state/toast'
import { openProjectSession } from '../../../lib/homeOpenProject'

vi.mock('../../../lib/homeOpenProject', async (orig) => ({
  ...(await orig<typeof import('../../../lib/homeOpenProject')>()),
  openProjectSession: vi.fn(),
}))

let container: HTMLDivElement | null = null
let root: Root | null = null
let answerMock: ReturnType<typeof vi.fn>
let openMock: ReturnType<typeof vi.fn>
const navigateMock = vi.fn()

const item = (over: Partial<OutsideItemLite> = {}): OutsideItemLite => ({
  app: 'Portfolio',
  id: 'deploy-1',
  title: 'Ship the <b>release</b>?',
  why: 'Tests are green on main.',
  link: 'https://example.com/deploy/1',
  options: ['Ship', 'Hold'],
  status: 'open',
  createdAt: '2026-11-20T10:00:00.000Z',
  ...over,
})

// Mounts NeedsYouSection the way Home does: the hook's answer is the row's answer path.
function Harness({ items }: { items: OutsideItemLite[] }) {
  const { answer } = useOutsideNeedsYou()
  const rows = buildNeedsYouRows({}, {}, [], 0, items)
  return createElement(NeedsYouSection, { rows, onAnswer: answer, onNavigate: navigateMock })
}

async function mount(items: OutsideItemLite[]) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root!.render(createElement(Harness, { items }))
    await Promise.resolve()
  })
  return container
}

const buttons = (el: HTMLElement) => Array.from(el.querySelectorAll('button'))
const button = (el: HTMLElement, text: string) => buttons(el).find((b) => b.textContent === text)
// Action buttons of the opened row: no expand toggles, no pager.
const rowButtons = (el: HTMLElement) =>
  buttons(el)
    .filter((b) => !b.closest('[data-testid^="home-needs-pager"]') && !/[▴▾]$/.test(b.textContent ?? ''))
    .map((b) => b.textContent)
const click = async (b: Element) => {
  await act(async () => {
    b.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await Promise.resolve()
    await Promise.resolve()
  })
}
const expand = async (el: HTMLElement, title: string) =>
  click(buttons(el).find((b) => b.textContent?.includes(title))!)

beforeEach(() => {
  navigateMock.mockClear()
  vi.mocked(openProjectSession).mockClear()
  answerMock = vi.fn().mockResolvedValue({ ok: true, item: {} })
  openMock = vi.fn().mockResolvedValue(undefined)
  ;(window as unknown as { api: unknown }).api = {
    needsYou: {
      list: vi.fn().mockResolvedValue({ ok: true, items: [] }),
      answer: answerMock,
      onChanged: vi.fn(() => () => {}),
    },
    shell: { open: openMock },
  }
})

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  container = null
  root = null
  vi.restoreAllMocks()
  delete (window as unknown as { api?: unknown }).api
})

describe('NeedsYouSection outside-item rows', () => {
  it('renders title, why and app as plain text', async () => {
    const el = await mount([item()])
    expect(el.textContent).toContain('Ship the <b>release</b>?')
    expect(el.querySelector('b')).toBeNull()
    expect(el.textContent).toContain('Tests are green on main.')
    await expand(el, 'Ship the')
    expect(el.textContent).toContain('Portfolio')
  })

  it('shows one button per option and sends the pressed one through the hook', async () => {
    const el = await mount([item()])
    await expand(el, 'Ship the')
    expect(button(el, 'Ship')).toBeTruthy()
    expect(button(el, 'Hold')).toBeTruthy()
    await click(button(el, 'Hold')!)
    expect(answerMock).toHaveBeenCalledTimes(1)
    expect(answerMock).toHaveBeenCalledWith({ app: 'Portfolio', id: 'deploy-1', answer: 'Hold' })
  })

  it('shows an error toast with the reason when the answer fails', async () => {
    const err = vi.spyOn(toast, 'error')
    answerMock.mockResolvedValue({ ok: false, error: 'No such open item.' })
    const el = await mount([item()])
    await expand(el, 'Ship the')
    await click(button(el, 'Ship')!)
    expect(err).toHaveBeenCalledWith('No such open item.')
  })

  it('Open calls shell.open as external with the link', async () => {
    const el = await mount([item()])
    await expand(el, 'Ship the')
    await click(button(el, 'Open')!)
    expect(openMock).toHaveBeenCalledWith({ as: 'external', url: 'https://example.com/deploy/1' })
  })

  it('a row without options or link shows exactly one button, Done', async () => {
    const el = await mount([item({ options: null, link: null })])
    await expand(el, 'Ship the')
    expect(rowButtons(el)).toEqual(['Done'])
  })

  it('Done sends the answer once and says the note was cleared', async () => {
    const info = vi.spyOn(toast, 'info')
    const el = await mount([item({ options: null })])
    await expand(el, 'Ship the')
    expect(rowButtons(el).sort()).toEqual(['Done', 'Open'])
    await click(button(el, 'Done')!)
    expect(answerMock).toHaveBeenCalledTimes(1)
    expect(answerMock).toHaveBeenCalledWith({ app: 'Portfolio', id: 'deploy-1', answer: 'Done' })
    expect(info.mock.calls).toEqual([['Cleared.']])
  })

  it('a row with options shows no Done button', async () => {
    const el = await mount([item()])
    await expand(el, 'Ship the')
    expect(button(el, 'Done')).toBeUndefined()
  })

  it('a tool-risk row shows no Done button, with or without confirm', async () => {
    const el = await mount([
      item({ app: 'tool-risk', id: 'c-1', title: 'No digest', options: null, link: null }),
      item({ app: 'tool-risk', id: 'c-2', title: 'With digest', options: null, link: null, why: `A job tried \`Bash: ls\`. Args digest: ${'a'.repeat(64)}.` }),
    ])
    await expand(el, 'No digest')
    expect(rowButtons(el)).toEqual([])
    await expand(el, 'With digest')
    expect(rowButtons(el)).toEqual(['Approve', 'Deny'])
  })

  it('Open session on a linked note opens that session and leaves the note open', async () => {
    const el = await mount([item({ options: null, link: null, epicId: 'epic-1', cwd: '/home/user/Projects/sigma' })])
    await expand(el, 'Ship the')
    expect(rowButtons(el)).toEqual(['Open session', 'Done'])
    await click(button(el, 'Open session')!)
    expect(vi.mocked(openProjectSession).mock.calls).toEqual([['epic-1', '/home/user/Projects/sigma']])
    expect(navigateMock.mock.calls).toEqual([['terminal']])
    expect(answerMock).not.toHaveBeenCalled()
  })

  it('shows no Open session without an epicId, or on a confirm row', async () => {
    const el = await mount([
      item(),
      item({ app: 'tool-risk', id: 'c-1', title: 'With digest', options: null, link: null, epicId: 'epic-1', cwd: '/x', why: `A job tried \`Bash: ls\`. Args digest: ${'a'.repeat(64)}.` }),
    ])
    await expand(el, 'Ship the')
    expect(button(el, 'Open session')).toBeUndefined()
    await expand(el, 'With digest')
    expect(rowButtons(el)).toEqual(['Approve', 'Deny'])
  })
})
