// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { VideosPane } from '../VideosPane'
import { lookPayload } from '../studio/VideoStudio'
import { useToast } from '../../../../../state/toast'
import type { ProjectVideoEntry } from '../../../../../lib/projectPages/useProjectPagesOutput'

const stylesList = vi.fn()
const stylesSave = vi.fn()
let root: Root | null = null
let container: HTMLDivElement | null = null

beforeEach(() => {
  stylesList.mockReset().mockResolvedValue([])
  stylesSave.mockReset().mockResolvedValue({ ok: true, style: {} })
  ;(window as unknown as { api: unknown }).api = { projectPages: { reviewList: vi.fn().mockResolvedValue([]), stylesList, stylesSave } }
  useToast.setState({ toasts: [], history: [], unreadCount: 0 })
})
afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  root = null
})

function entry(id: string, style: string): ProjectVideoEntry {
  return {
    id, path: `/proj/videos/${id}/index.html`, mtimeMs: Date.now(), error: null,
    meta: { id, title: id, kind: 'project-demo', style, lengthS: 30, createdAt: new Date().toISOString(), character: null, sources: [],
      macroVersion: 1, seedVersion: 1, model: 'sonnet', effort: 'medium',
      report: { lufs: null, truePeakDb: null, speechS: null, readingGrade: null, checks: [], bytes: 1 } },
  } as ProjectVideoEntry
}
const tid = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve() })

async function mount(e: ProjectVideoEntry) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root!.render(<VideosPane cwd="/proj" entries={[e]} macro={undefined} launching={null} onLaunch={vi.fn()} />))
  await flush()
}

describe('saved styles', () => {
  it('loads stylesList on mount and hides the save button for Auto entries', async () => {
    await mount(entry('a', 'Auto'))
    expect(stylesList).toHaveBeenCalledWith({ cwd: '/proj' })
    expect(tid('save-look-as-style')).toBeNull()
  })

  it('saves the entry base with the typed name, then reloads', async () => {
    await mount(entry('tour', 'Fun'))
    act(() => tid('save-look-as-style')!.click())
    const input = tid('save-look-name') as HTMLInputElement
    act(() => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      set.call(input, 'Sunny')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    act(() => tid('save-look-save')!.click())
    await flush()
    expect(stylesSave).toHaveBeenCalledWith({ cwd: '/proj', name: 'Sunny', base: 'Fun', referenceEntryId: 'tour' })
    expect(stylesList).toHaveBeenCalledTimes(2)
    expect(tid('save-look-name')).toBeNull()
  })

  it('a save error goes to the toast', async () => {
    stylesSave.mockResolvedValue({ ok: false, error: 'cap reached' })
    await mount(entry('tour', 'Fun'))
    act(() => tid('save-look-as-style')!.click())
    const input = tid('save-look-name') as HTMLInputElement
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'X')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    act(() => tid('save-look-save')!.click())
    await flush()
    expect(useToast.getState().toasts.map((t) => t.message)).toContain('cap reached')
  })

  it('approve with saved:<id> sends base + savedStyle; built-ins send none', () => {
    const saved = [{ id: 'abc', name: 'Sunny', base: 'Fun', referenceEntryId: 'tour' }]
    expect(lookPayload('saved:abc', saved)).toEqual({ style: 'Fun', savedStyle: 'abc' })
    expect(lookPayload('Professional', saved)).toEqual({ style: 'Professional' })
  })
})
