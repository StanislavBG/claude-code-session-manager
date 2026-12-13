// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { VideosPane } from '../VideosPane'
import { lookPayload } from '../studio/VideoStudio'
import { useToast } from '../../../../../state/toast'
import type { Macro } from '../../../../../../preload/api'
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

async function mount(e: ProjectVideoEntry, macro?: Macro) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root!.render(<VideosPane cwd="/proj" entries={[e]} macro={macro} launching={null} onLaunch={vi.fn()} />))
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

  describe('delete', () => {
    const SAVED = [{ id: 'x', name: 'Sunny', base: 'Fun', referenceEntryId: 'tour', palette: null, createdAt: '' }]
    async function openLookAndPick(stylesDelete: ReturnType<typeof vi.fn>) {
      stylesList.mockResolvedValue(SAVED)
      ;(window as unknown as { api: { projectPages: Record<string, unknown> } }).api.projectPages.stylesDelete = stylesDelete
      await mount(entry('tour', 'Fun'), { id: 'builtin-demo-video', label: 'Demo Video', agentName: 'demo-video-builder' } as Macro)
      await flush()
      act(() => tid('project-home-generate')!.click())
      await flush()
      act(() => document.querySelector<HTMLElement>('[data-testid="studio-stage"][data-stage="look"]')!.click())
      act(() => tid('look-saved-style')!.click())
      act(() => tid('look-saved-style-delete')!.click())
      act(() => tid('look-saved-style-delete-confirm')!.click())
      await flush()
      await flush()
    }

    it('confirm calls stylesDelete and reloads the list', async () => {
      const del = vi.fn().mockResolvedValue({ ok: true })
      await openLookAndPick(del)
      expect(del).toHaveBeenCalledWith({ cwd: '/proj', id: 'x' })
      expect(stylesList).toHaveBeenCalledTimes(2)
    })

    it('a failed delete toasts, closes Confirm, reloads and keeps the pick', async () => {
      const del = vi.fn().mockResolvedValue({ ok: false, error: 'no saved style x' })
      await openLookAndPick(del)
      expect(useToast.getState().toasts.map((t) => t.message)).toContain('no saved style x')
      expect(tid('look-saved-style-delete-confirm')).toBeNull()
      expect(stylesList).toHaveBeenCalledTimes(2)
      expect(tid('look-saved-style')?.getAttribute('aria-pressed')).toBe('true')
    })
  })
})
