/** @vitest-environment jsdom */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { VideoStudio, draftLines, type VideoStudioProps } from '../VideoStudio'
import { useToast } from '../../../../../../state/toast'
import { videoDefaults } from '../../composerTemplates'
import { serializeScript } from '../videoScript'
import type { Macro, VideoReview } from '../../../../../../../preload/api'

const SCRIPT = {
  contract: 'video-script/v1',
  claims: [{ id: 'c1', text: 'It runs sessions', source: 'README.md', ref: '' }],
  lines: [
    { id: 'l1', text: 'One window.', claimId: 'c1', keystone: 'Hook', seconds: 1 },
    { id: 'l2', text: 'Every session in it.', claimId: 'c1', keystone: 'Reveal', seconds: 2 },
  ],
}
const REVIEW: VideoReview = {
  entryId: 'e1',
  dispatch: { entryId: 'e1', macroId: 'builtin-demo-video', epicId: 'ep', slug: 's1', stage: 'review', inputValues: {}, extraInstructions: '', dispatchedAt: new Date().toISOString() },
  status: 'waiting',
  material: { entryId: 'e1', text: JSON.stringify(SCRIPT), images: [], savedAt: new Date().toISOString() },
  decision: null,
  job: null,
  canRetry: false,
}
const DEMO = { id: 'builtin-demo-video', label: 'Demo Video', agentName: 'demo-video-builder' } as Macro

let root: Root | null = null
let container: HTMLDivElement | null = null
afterEach(() => {
  act(() => root?.unmount())
  root = null
  container?.remove()
  container = null
  delete (window as { api?: unknown }).api
})

const tid = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)
const tids = (id: string) => Array.from(document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`))
const click = (el: HTMLElement | null) => act(() => el!.click())
function type(el: HTMLElement, value: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
  act(() => {
    set.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })

async function mount(over: Partial<VideoStudioProps> = {}) {
  const reviewDecide = vi.fn(async (_payload: Record<string, unknown>) => ({ ok: true }))
  ;(window as { api?: unknown }).api = {
    projectPages: { reviewList: vi.fn(async () => [REVIEW]), reviewDecide, reviewRetry: vi.fn() },
    voices: { list: vi.fn(async () => ({ voices: [], errors: [], lane: {} })), preview: vi.fn() },
  }
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  const props: VideoStudioProps = {
    cwd: '/proj',
    open: { stage: 'script', entryId: 'e1', cfg: videoDefaults('demo') },
    entries: [],
    macro: DEMO,
    launching: null,
    onDraft: vi.fn(),
    onClose: vi.fn(),
    ...over,
  }
  act(() => root!.render(<VideoStudio {...props} />))
  await flush()
  return { reviewDecide, props }
}

describe('VideoStudio script stage', () => {
  it('shows the drafted lines, claims and the waiting state; the stepper marks Script as needing you', async () => {
    await mount()
    expect(tid('script-state')?.getAttribute('data-state')).toBe('ready')
    expect(tids('script-line-text').map((t) => (t as HTMLTextAreaElement).value)).toEqual(['One window.', 'Every session in it.'])
    expect(tids('script-claim')).toHaveLength(1)
    expect(document.querySelector('[data-testid="studio-stage"][data-stage="script"]')?.getAttribute('data-mark')).toBe('needs-you')
    expect(tid('studio-pill')?.textContent).toBe('Script waiting for your OK')
  })

  it('an unedited approve sends no script, only the build-pass picks', async () => {
    const { reviewDecide } = await mount()
    click(tid('studio-approve'))
    await flush()
    expect(reviewDecide).toHaveBeenCalledWith({ cwd: '/proj', entryId: 'e1', decision: 'approve', style: 'Auto', voice: '' })
  })

  it('an edited line marks the script edited, flags an unsourced new line, and approve sends the edited script', async () => {
    const { reviewDecide } = await mount()
    type(tids('script-line-text')[1], 'Every session, one click away.')
    expect(tid('script-state')?.getAttribute('data-state')).toBe('edited')
    click(tids('script-line-add')[1])
    expect(tids('script-line')).toHaveLength(3)
    type(tids('script-line-text')[2], 'Try it today.')
    expect(tids('script-line')[2].getAttribute('data-flagged')).toBe('true')
    expect(tid('studio-approve')?.textContent).toBe('Approve my edits')
    click(tid('studio-approve'))
    await flush()
    const payload = reviewDecide.mock.calls[0][0] as { script: string }
    const sent = JSON.parse(payload.script)
    expect(sent.lines.map((l: { text: string; claimId: string | null }) => [l.text, l.claimId])).toEqual([
      ['One window.', 'c1'],
      ['Every session, one click away.', 'c1'],
      ['Try it today.', null],
    ])
  })

  it('Ask for a redraft sends the note as a changes decision', async () => {
    const { reviewDecide } = await mount()
    click(tid('studio-redraft'))
    type(tid('script-redraft-note')!, 'Lead with the scheduler')
    click(tid('studio-redraft-send'))
    await flush()
    expect(reviewDecide).toHaveBeenCalledWith({ cwd: '/proj', entryId: 'e1', decision: 'changes', note: 'Lead with the scheduler' })
  })

  it('changing the Brief after the draft marks the script stale', async () => {
    await mount()
    click(document.querySelector<HTMLElement>('[data-testid="studio-stage"][data-stage="brief"]'))
    type(tid('studio-focus')!, 'end on the install line')
    click(document.querySelector<HTMLElement>('[data-testid="studio-stage"][data-stage="script"]'))
    expect(tid('script-state')?.getAttribute('data-state')).toBe('stale')
    expect(tid('studio-draft')?.textContent).toBe('Redraft from this brief')
  })
})

describe('VideoStudio edit script & rebuild', () => {
  const SAVED = {
    contract: 'video-script/v1' as const,
    claims: [{ id: 'c1', text: 'It runs sessions', source: 'README.md', ref: '' }],
    lines: [{ id: 'l1', text: 'Saved line one.', claimId: 'c1', keystone: 'Hook', seconds: 1 }],
  }
  it('pre-fills the Script stage with the saved script; Approve calls rebuildWithScript and shows Build', async () => {
    const done = { ...REVIEW, status: 'approved' as const, material: null }
    const rebuildWithScript = vi.fn(async (_p: Record<string, unknown>) => ({ ok: true, slug: 's', stage: 'final' }))
    const { reviewDecide } = await mount({ open: { stage: 'script', entryId: 'e1', cfg: videoDefaults('demo'), script: SAVED } })
    const api = (window as unknown as { api: { projectPages: Record<string, unknown> } }).api
    api.projectPages.rebuildWithScript = rebuildWithScript
    api.projectPages.reviewList = vi.fn(async () => [done])
    expect(tids('script-line-text').map((t) => (t as HTMLTextAreaElement).value)).toEqual(['Saved line one.'])
    click(tid('studio-approve'))
    await flush()
    expect(reviewDecide).not.toHaveBeenCalled()
    expect(rebuildWithScript).toHaveBeenCalledWith(expect.objectContaining({ cwd: '/proj', entryId: 'e1', script: serializeScript(SAVED) }))
    expect(tid("studio-body")?.getAttribute("data-stage")).toBe("build")
  })
})

describe('VideoStudio saved styles', () => {
  const SAVED_ABC = [{ id: 'abc', name: 'Sunny', base: 'Fun', referenceEntryId: 'tour' }]
  const cfgWith = (style: string) => ({ ...videoDefaults('demo'), style })

  it('draft lines send the base for a saved pick and never a saved: line', () => {
    const lines = draftLines(cfgWith('saved:abc'), SAVED_ABC)
    expect(lines).toContain('Video style: Fun')
    expect(lines.some((l) => l.includes('saved:') || l.startsWith('Saved style:'))).toBe(false)
  })

  it('the real approve click sends base + savedStyle', async () => {
    const { reviewDecide } = await mount({ open: { stage: 'script', entryId: 'e1', cfg: cfgWith('saved:abc') }, savedStyles: SAVED_ABC })
    click(tid('studio-approve'))
    await flush()
    expect(reviewDecide).toHaveBeenCalledWith({ cwd: '/proj', entryId: 'e1', decision: 'approve', style: 'Fun', savedStyle: 'abc', voice: '' })
  })

  it('an unknown saved id is refused with a toast and no IPC', async () => {
    useToast.setState({ toasts: [] } as never)
    const { reviewDecide } = await mount({ open: { stage: 'script', entryId: 'e1', cfg: cfgWith('saved:gone') }, savedStyles: SAVED_ABC })
    click(tid('studio-approve'))
    await flush()
    expect(reviewDecide).not.toHaveBeenCalled()
    expect(useToast.getState().toasts.map((t) => t.message).join(' ')).toContain('gone')
  })

  it('Draft script refuses an unknown saved id with a toast, no onDraft, and stays on Brief', async () => {
    useToast.setState({ toasts: [] } as never)
    const { props } = await mount({ open: { stage: 'brief', cfg: cfgWith('saved:missing') }, savedStyles: SAVED_ABC, macro: DEMO, entries: [] })
    click(tid('studio-draft'))
    await flush()
    expect(props.onDraft).not.toHaveBeenCalled()
    const toasts = useToast.getState().toasts
    expect(toasts.some((t) => t.kind === 'error' && t.message.includes('missing'))).toBe(true)
    expect(tid('studio-body')?.getAttribute('data-stage')).toBe('brief')
  })

  it('Draft script with a known saved id calls onDraft once (positive control)', async () => {
    const { props } = await mount({ open: { stage: 'brief', cfg: cfgWith('saved:abc') }, savedStyles: SAVED_ABC, macro: DEMO, entries: [] })
    click(tid('studio-draft'))
    await flush()
    expect(props.onDraft).toHaveBeenCalledTimes(1)
  })

  it('delete confirms inline, calls onDeleteStyle and resets the current pick to its base', async () => {
    const onDeleteStyle = vi.fn(async () => true)
    await mount({ open: { stage: 'look', entryId: 'e1', cfg: cfgWith('saved:abc') }, savedStyles: SAVED_ABC, onDeleteStyle })
    expect(tid('look-saved-style')?.querySelector('[data-testid="look-saved-style-delete"]')).toBeNull()
    click(tid('look-saved-style-delete'))
    click(tid('look-saved-style-delete-confirm'))
    await flush()
    expect(onDeleteStyle).toHaveBeenCalledWith('abc')
    expect(document.querySelector('[data-testid="look-style"][data-style="Fun"]')?.getAttribute('aria-checked')).toBe('true')
  })
})
