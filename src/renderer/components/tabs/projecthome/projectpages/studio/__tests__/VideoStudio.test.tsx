/** @vitest-environment jsdom */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { VideoStudio, draftLines, type VideoStudioProps } from '../VideoStudio'
import { useToast } from '../../../../../../state/toast'
import { videoDefaults } from '../../composerTemplates'
import { serializeScript } from '../videoScript'
import type { Macro, MacroJobStatus, VideoReview } from '../../../../../../../preload/api'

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
const scriptMark = () => document.querySelector('[data-testid="studio-stage"][data-stage="script"]')?.getAttribute('data-mark')
const click = (el: HTMLElement | null) => act(() => el!.click())
function type(el: HTMLElement, value: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
  act(() => {
    set.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })

async function mount(over: Partial<VideoStudioProps> = {}, review: VideoReview = REVIEW) {
  const reviewDecide = vi.fn(async (_payload: Record<string, unknown>) => ({ ok: true }))
  ;(window as { api?: unknown }).api = {
    projectPages: { reviewList: vi.fn(async () => [review]), reviewDecide, reviewRetry: vi.fn() },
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
    expect(scriptMark()).toBe('needs-you')
    expect(tid('studio-pill')?.textContent).toBe('Script waiting for your OK')
  })

  it('a script that approves itself says so in a neutral pill, and can still be approved by hand', async () => {
    await mount()
    const accent = tid('studio-pill')!.className
    act(() => root!.unmount())
    container!.remove()
    const { reviewDecide } = await mount({}, { ...REVIEW, autoApproves: true })
    expect(tid('studio-pill')?.textContent).toBe('Script ready, building starts by itself')
    expect(tid('studio-pill')!.className).not.toBe(accent)
    expect(scriptMark()).toBe('working')
    click(tid('studio-approve'))
    await flush()
    expect(reviewDecide).toHaveBeenCalledTimes(1)
  })

  it.each([[true, 'working'], [false, 'needs-you']])('an edited script, autoApproves %s: the stepper marks Script %s', async (autoApproves, mark) => {
    await mount({}, { ...REVIEW, autoApproves })
    type(tids('script-line-text')[1], 'Every session, one click away.')
    expect(tid('script-state')?.getAttribute('data-state')).toBe('edited')
    expect(scriptMark()).toBe(mark)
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

describe('VideoStudio full screen', () => {
  const OLD = '2026-12-01T10:00:00.000Z'
  const NEW = '2026-12-01T11:00:00.000Z'
  const savedScript = (savedAt: string) => ({
    contract: 'video-script/v1' as const,
    claims: SCRIPT.claims,
    lines: [{ id: 'l1', text: 'The approved line.', claimId: 'c1', keystone: 'Hook', seconds: 1 }],
    savedAt,
  })
  const approvedReview = (over: Partial<VideoReview> = {}): VideoReview => ({
    ...REVIEW,
    status: 'approved',
    decision: { entryId: 'e1', decision: 'approve', at: '2026-12-01 03:00 PST', decidedAt: NEW },
    ...over,
  })
  const onBuild = { stage: 'build' as const, entryId: 'e1', cfg: videoDefaults('demo') }
  const REBUILD_SCRIPT = { contract: 'video-script/v1' as const, claims: SCRIPT.claims, lines: [SCRIPT.lines[0]] }
  const rebuildOpen = { stage: 'script' as const, entryId: 'e1', cfg: videoDefaults('demo'), script: REBUILD_SCRIPT }

  // The Script stage stays mounted behind full screen, so these queries are scoped to the overlay.
  const panel = () => document.querySelector<HTMLElement>('[data-testid="script-review"]')
  const inFull = (id: string) => panel()!.querySelector<HTMLElement>(`[data-testid="${id}"]`)
  const allInFull = (id: string) => Array.from(panel()!.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`))
  const fullLines = () => allInFull('script-line-text').map((t) => (t as HTMLTextAreaElement).value)
  const footer = () => panel()!.querySelector('footer')!
  const buttonsOf = (el: Element) => Array.from(el.querySelectorAll('button')).map((b) => [b.dataset.testid, b.textContent, b.disabled])
  const openFull = () => {
    click(tid('studio-full-screen'))
    expect(panel()).not.toBeNull()
  }
  const pages = () => (window as unknown as { api: { projectPages: Record<string, unknown> } }).api.projectPages
  const errors = () => useToast.getState().toasts.filter((t) => t.kind === 'error').map((t) => t.message)
  const EDIT_ONLY = ['studio-approve', 'studio-redraft', 'studio-redraft-send', 'script-line-up', 'script-line-down', 'script-line-delete', 'script-line-add']

  it('offers the button on the Script stage only when a script exists, and never on Look', async () => {
    await mount()
    expect(tid('studio-full-screen')?.textContent).toBe('Full screen')
    click(document.querySelector<HTMLElement>('[data-testid="studio-stage"][data-stage="look"]'))
    expect(tid('studio-full-screen')).toBeNull()
  })

  it('has no button without a script', async () => {
    await mount({}, { ...REVIEW, status: 'building', material: null })
    expect(tid('script-state')?.getAttribute('data-state')).toBe('drafting')
    expect(tid('studio-full-screen')).toBeNull()
  })

  it('is absent on Build while the script is waiting', async () => {
    await mount({ open: onBuild })
    expect(tid('studio-body')?.getAttribute('data-stage')).toBe('build')
    expect(tid('studio-full-screen')).toBeNull()
  })

  it('opens the approved script read-only from Build', async () => {
    await mount({ open: onBuild }, approvedReview())
    openFull()
    expect(fullLines()).toEqual(['One window.', 'Every session in it.'])
    expect(allInFull('script-line-text').every((t) => (t as HTMLTextAreaElement).readOnly)).toBe(true)
    for (const id of EDIT_ONLY) expect(inFull(id), id).toBeNull()
    expect(buttonsOf(footer())).toEqual([])
    click(inFull('script-review-close'))
    expect(panel()).toBeNull()
  })

  it('shows the Script stage footer, and the studio drops its own actions', async () => {
    await mount()
    const own = tid('studio-status')!.parentElement!
    const ownButtons = buttonsOf(own)
    const ownStatus = tid('studio-status')!.textContent!
    expect(ownButtons.map((b) => b[0])).toEqual(['studio-redraft', 'studio-approve', 'video-draft-cancel'])
    openFull()
    expect(buttonsOf(footer())).toEqual(ownButtons)
    expect(footer().textContent).toContain(ownStatus)
    expect(document.querySelectorAll('[data-testid="studio-approve"]')).toHaveLength(1)
    expect(inFull('studio-approve')).not.toBeNull()
  })

  it('keeps an edit after closing, and approving there sends it and shows Build', async () => {
    const { reviewDecide } = await mount()
    openFull()
    type(allInFull('script-line-text')[1], 'Edited in full screen.')
    click(inFull('script-review-close'))
    expect(tids('script-line-text').map((t) => (t as HTMLTextAreaElement).value)).toEqual(['One window.', 'Edited in full screen.'])
    openFull()
    expect(fullLines()[1]).toBe('Edited in full screen.')
    click(inFull('studio-approve'))
    await flush()
    const payload = reviewDecide.mock.calls[0][0] as { decision: string; script: string }
    expect(payload.decision).toBe('approve')
    expect(JSON.parse(payload.script).lines[1].text).toBe('Edited in full screen.')
    expect(panel()).toBeNull()
    expect(tid('studio-body')?.getAttribute('data-stage')).toBe('build')
  })

  it('in rebuild mode, approving sends the edit through rebuildWithScript and shows Build', async () => {
    const { reviewDecide } = await mount({ open: rebuildOpen })
    const rebuildWithScript = vi.fn(async (_p: { script: string }) => ({ ok: true }))
    pages().rebuildWithScript = rebuildWithScript
    openFull()
    type(allInFull('script-line-text')[0], 'Rebuilt line.')
    click(inFull('studio-approve'))
    await flush()
    expect(reviewDecide).not.toHaveBeenCalled()
    expect(JSON.parse(rebuildWithScript.mock.calls[0][0].script).lines[0].text).toBe('Rebuilt line.')
    expect(panel()).toBeNull()
    expect(tid('studio-body')?.getAttribute('data-stage')).toBe('build')
  })

  it('a failed approve keeps full screen open with the edit and shows the error', async () => {
    useToast.setState({ toasts: [] } as never)
    await mount()
    pages().reviewDecide = vi.fn(async () => ({ ok: false, error: 'approve refused' }))
    openFull()
    type(allInFull('script-line-text')[0], 'Keep me.')
    click(inFull('studio-approve'))
    await flush()
    expect(fullLines()[0]).toBe('Keep me.')
    expect(errors()).toEqual(['approve refused'])
  })

  it('a failed rebuild keeps full screen open with the edit and shows the error', async () => {
    useToast.setState({ toasts: [] } as never)
    await mount({ open: rebuildOpen })
    pages().rebuildWithScript = vi.fn(async () => ({ ok: false, error: 'rebuild refused' }))
    openFull()
    type(allInFull('script-line-text')[0], 'Keep me.')
    click(inFull('studio-approve'))
    await flush()
    expect(fullLines()).toEqual(['Keep me.'])
    expect(errors()).toEqual(['rebuild refused'])
  })

  it('a failed redraft send keeps the edit and the note; a successful one stays open read-only', async () => {
    useToast.setState({ toasts: [] } as never)
    await mount()
    pages().reviewDecide = vi.fn(async () => ({ ok: false, error: 'redraft refused' }))
    openFull()
    type(allInFull('script-line-text')[0], 'Keep me.')
    click(inFull('studio-redraft'))
    type(inFull('script-redraft-note')!, 'Shorter please')
    click(inFull('studio-redraft-send'))
    await flush()
    expect(fullLines()[0]).toBe('Keep me.')
    expect((inFull('script-redraft-note') as HTMLTextAreaElement).value).toBe('Shorter please')
    expect(errors()).toEqual(['redraft refused'])

    const reviewDecide = vi.fn(async (_p: Record<string, unknown>) => ({ ok: true }))
    pages().reviewDecide = reviewDecide
    pages().reviewList = vi.fn(async () => [{ ...REVIEW, status: 'changes-requested' }])
    click(inFull('studio-redraft-send'))
    await flush()
    expect(reviewDecide).toHaveBeenCalledWith({ cwd: '/proj', entryId: 'e1', decision: 'changes', note: 'Shorter please' })
    expect(allInFull('script-line-text').every((t) => (t as HTMLTextAreaElement).readOnly)).toBe(true)
    expect(inFull('script-line-add')).toBeNull()
    expect(inFull('script-redraft-note')).toBeNull()
  })

  it('does not reopen by itself after the script goes away and a new draft lands', async () => {
    const { props } = await mount()
    openFull()
    const show = async (review: VideoReview, reloadKey: string) => {
      pages().reviewList = vi.fn(async () => [review])
      act(() => root!.render(<VideoStudio {...props} reloadKey={reloadKey} />))
      await flush()
    }
    await show({ ...REVIEW, status: 'building', material: null }, 'k1')
    expect(panel()).toBeNull()
    await show(REVIEW, 'k2')
    expect(tid('studio-full-screen')).not.toBeNull()
    expect(panel()).toBeNull()
  })

  it.each([
    ['a newer saved script shows the saved lines', approvedReview({ material: { ...REVIEW.material!, savedAt: OLD }, script: savedScript(NEW) }), ['The approved line.']],
    ['a saved script with no material shows the saved lines', approvedReview({ material: null, script: savedScript(NEW) }), ['The approved line.']],
    ['an older saved script is ignored', approvedReview({ material: { ...REVIEW.material!, savedAt: NEW }, script: savedScript(OLD) }), ['One window.', 'Every session in it.']],
  ])('approved: %s', async (_name, review, expected) => {
    await mount({ open: onBuild }, review)
    openFull()
    expect(fullLines()).toEqual(expected)
  })

  it('a waiting review shows the draft even when a newer saved script exists', async () => {
    await mount({}, { ...REVIEW, material: { ...REVIEW.material!, savedAt: OLD }, script: savedScript(NEW) })
    openFull()
    expect(fullLines()).toEqual(['One window.', 'Every session in it.'])
  })

  it('names a scripted approval in the state text', async () => {
    const by = (pipeline?: string) => ({ ...approvedReview().decision!, by: { via: 'script' as const, caller: pipeline ? { pipeline } : undefined } })
    await mount({ open: onBuild }, approvedReview({ decision: by('nightly') }))
    openFull()
    const header = () => panel()!.querySelector('header')!.textContent
    expect(header()).toContain('Approved by script (nightly). No one reviewed it by hand.')
    act(() => root?.unmount())
    container?.remove()
    await mount({ open: onBuild }, approvedReview({ decision: by() }))
    openFull()
    expect(header()).toContain('Approved by script. No one reviewed it by hand.')
  })
})

describe('VideoStudio cancel draft', () => {
  const pages = () => (window as unknown as { api: { projectPages: Record<string, unknown> } }).api.projectPages
  const toasts = () => useToast.getState().toasts.map((t) => [t.kind, t.message])
  const goto = (stage: string) => click(document.querySelector<HTMLElement>(`[data-testid="studio-stage"][data-stage="${stage}"]`))
  const CANCELLED: VideoReview = {
    ...REVIEW,
    status: 'cancelled',
    dispatch: { ...REVIEW.dispatch!, dispatchedAt: new Date(1000).toISOString() },
    material: { ...REVIEW.material!, images: [{ name: 'a.png', path: '/proj/a.png' }] },
  }

  it.each(['the stage footer', 'full screen'])('from %s: Yes cancels once, toasts and closes the Studio', async (where) => {
    useToast.setState({ toasts: [] } as never)
    const { reviewDecide, props } = await mount()
    if (where === 'full screen') click(tid('studio-full-screen'))
    click(tid('video-draft-cancel'))
    expect(reviewDecide).not.toHaveBeenCalled()
    const yes = tid('video-draft-cancel-yes')!
    act(() => {
      yes.click()
      yes.click()
    })
    await flush()
    expect(reviewDecide.mock.calls).toEqual([[{ cwd: '/proj', entryId: 'e1', decision: 'cancel' }]])
    expect(toasts()).toEqual([['info', 'Draft cancelled']])
    expect(props.onClose).toHaveBeenCalledTimes(1)
  })

  it('a refusal toasts, reloads and keeps the Studio open', async () => {
    useToast.setState({ toasts: [] } as never)
    const { props } = await mount()
    pages().reviewDecide = vi.fn(async () => ({ ok: false, error: 'already decided' }))
    pages().reviewList = vi.fn(async () => [{ ...REVIEW, status: 'changes-requested' }])
    click(tid('video-draft-cancel'))
    click(tid('video-draft-cancel-yes'))
    await flush()
    expect(toasts()).toEqual([['error', 'already decided']])
    expect(props.onClose).not.toHaveBeenCalled()
    expect(tid('video-draft-cancel')).toBeNull()
  })

  it('is absent on other stages, once decided, and in rebuild mode', async () => {
    await mount()
    goto('look')
    expect(tid('video-draft-cancel')).toBeNull()
    act(() => root?.unmount())
    container?.remove()
    await mount({}, { ...REVIEW, status: 'approved' })
    expect(tid('video-draft-cancel')).toBeNull()
    act(() => root?.unmount())
    container?.remove()
    await mount({ open: { stage: 'script', entryId: 'e1', cfg: videoDefaults('demo'), script: { ...SCRIPT, contract: 'video-script/v1' } } })
    expect(tid('studio-approve')?.textContent).toBe('Approve & rebuild')
    expect(tid('video-draft-cancel')).toBeNull()
  })

  it('opened on a cancelled review it shows no draft, and drafting follows the new press', async () => {
    const { props } = await mount({}, CANCELLED)
    expect(tid('script-state')?.getAttribute('data-state')).toBe('none')
    expect(tids('script-line-text')).toEqual([])
    expect(document.querySelector('img[alt="a.png"]')).toBeNull()
    expect(tid('studio-full-screen')).toBeNull()
    expect(tid('video-draft-cancel')).toBeNull()
    goto('brief')
    expect((tid('studio-draft') as HTMLButtonElement).disabled).toBe(false)
    click(tid('studio-draft'))
    expect(vi.mocked(props.onDraft).mock.calls[0][1]).toBe('e1')
    expect(tid('script-state')?.getAttribute('data-state')).toBe('drafting')
    pages().reviewList = vi.fn(async () => [{ ...REVIEW, dispatch: { ...REVIEW.dispatch!, dispatchedAt: new Date(Date.now() + 5).toISOString() } }])
    act(() => root!.render(<VideoStudio {...props} reloadKey="k1" />))
    await flush()
    expect(tid('script-state')?.getAttribute('data-state')).toBe('ready')
  })
})

describe('VideoStudio beside other videos', () => {
  const macroJob = (state: MacroJobStatus['state']): MacroJobStatus => ({
    macroId: DEMO.id, epicId: 'other-epic', slug: 'other', state, status: state, reason: state === 'failed' ? 'other video broke' : null, startedAt: null, finishedAt: null,
  } as MacroJobStatus)
  const runJob = (state: 'queued' | 'running') => ({ slug: 's1', state, status: state, reason: null })
  const feature = (target: string) => ({ ...videoDefaults('demo'), kind: 'Feature' as const, target })
  const dispatchedNow = (entryId: string, extraInstructions: string, line: string): VideoReview => ({
    ...REVIEW,
    entryId,
    dispatch: { ...REVIEW.dispatch!, entryId, extraInstructions, dispatchedAt: new Date(Date.now() + 5).toISOString() },
    material: { ...REVIEW.material!, entryId, text: JSON.stringify({ ...SCRIPT, lines: [{ ...SCRIPT.lines[0], text: line }] }) },
  })
  const setList = (list: VideoReview[]) => {
    ;(window as unknown as { api: { projectPages: Record<string, unknown> } }).api.projectPages.reviewList = vi.fn(async () => list)
  }
  const rerender = async (props: VideoStudioProps, over: Partial<VideoStudioProps>) => {
    act(() => root!.render(<VideoStudio {...props} {...over} />))
    await flush()
  }
  const goto = (stage: string) => click(document.querySelector<HTMLElement>(`[data-testid="studio-stage"][data-stage="${stage}"]`))
  const draftDisabled = () => (tid('studio-draft') as HTMLButtonElement).disabled
  const scriptLines = () => tids('script-line-text').map((t) => (t as HTMLTextAreaElement).value)
  const makeStale = () => {
    goto('brief')
    type(tid('studio-focus')!, 'end on the install line')
  }

  it.each(['queued', 'running'] as const)('drafts while another video is %s', async (state) => {
    const { props } = await mount({ open: { stage: 'brief' }, jobStatus: macroJob(state) })
    expect(document.body.textContent).not.toContain('Another video is building')
    expect(draftDisabled()).toBe(false)
    click(tid('studio-draft'))
    expect(props.onDraft).toHaveBeenCalledTimes(1)
    // Its own script is drafting now.
    goto('brief')
    expect(draftDisabled()).toBe(true)
  })

  it('waits while a launch is starting', async () => {
    await mount({ open: { stage: 'brief' }, launching: DEMO.id })
    expect(draftDisabled()).toBe(true)
  })

  it.each(['queued', 'running'] as const)('a stale draft whose own job is %s cannot be redrafted yet', async (state) => {
    await mount({}, { ...REVIEW, job: runJob(state) })
    makeStale()
    expect(document.querySelector('[data-testid="studio-stage"][data-stage="script"]')?.getAttribute('data-mark')).toBe('stale')
    expect(draftDisabled()).toBe(true)
  })

  it('a stale draft with no job of its own can be redrafted', async () => {
    await mount({ jobStatus: macroJob('running') })
    makeStale()
    expect(draftDisabled()).toBe(false)
  })

  it('follows only its own press when two videos are dispatched after it', async () => {
    const { props } = await mount({ open: { stage: 'brief', cfg: feature('Search') } })
    click(tid('studio-draft'))
    setList([
      dispatchedNow('theirs', 'Video kind: Feature\nVideo target: Scheduler', 'Their line.'),
      dispatchedNow('mine', 'Video kind: Feature\nVideo target: Search', 'My line.'),
    ])
    await rerender(props, { reloadKey: 'k1' })
    expect(scriptLines()).toEqual(['My line.'])
  })

  it('a stale redraft of a new video follows the new draft of that entry, not the old one', async () => {
    const { props } = await mount({ open: { stage: 'brief', cfg: feature('Search') } })
    click(tid('studio-draft'))
    const first = dispatchedNow('mine', 'Video kind: Feature\nVideo target: Search', 'Old line.')
    setList([first])
    await rerender(props, { reloadKey: 'k1' })
    expect(scriptLines()).toEqual(['Old line.'])
    await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
    makeStale()
    click(tid('studio-draft'))
    expect(vi.mocked(props.onDraft).mock.calls[0].slice(1)).toEqual([undefined, undefined])
    expect(vi.mocked(props.onDraft).mock.calls[1].slice(1)).toEqual(['mine', 'ep'])
    await rerender(props, { reloadKey: 'k2' })
    expect(tid('script-state')?.getAttribute('data-state')).toBe('drafting')
    expect(scriptLines()).toEqual([])
    setList([dispatchedNow('other', 'Video kind: Feature\nVideo target: Search', 'Other line.'), dispatchedNow('mine', '', 'New line.')])
    await rerender(props, { reloadKey: 'k3' })
    expect(scriptLines()).toEqual(['New line.'])
  })

  it('loads the new record when the launch ends, with no reloadKey change', async () => {
    const { props } = await mount({ open: { stage: 'brief', cfg: feature('Search') } })
    click(tid('studio-draft'))
    await rerender(props, { launching: DEMO.id })
    setList([dispatchedNow('mine', 'Video kind: Feature\nVideo target: Search', 'My line.')])
    await rerender(props, { launching: null })
    expect(scriptLines()).toEqual(['My line.'])
  })

  it('a launch that fails gives the old draft back', async () => {
    const old = { ...REVIEW, dispatch: { ...REVIEW.dispatch!, dispatchedAt: new Date(1000).toISOString() } }
    const { props } = await mount({}, old)
    makeStale()
    click(tid('studio-draft'))
    expect(scriptLines()).toEqual([])
    await rerender(props, { launching: DEMO.id })
    await rerender(props, { launching: null })
    expect(tid('script-state')?.getAttribute('data-state')).toBe('stale')
    expect(draftDisabled()).toBe(false)
  })

  /** An onDraft whose answers the test gives, one per press. */
  const heldDraft = () => {
    const answers: ((started: boolean) => void)[] = []
    const onDraft = vi.fn(() => new Promise<boolean>((resolve) => { answers.push(resolve) }))
    return { onDraft, answer: (i: number, started: boolean) => act(async () => answers[i](started)) }
  }
  const stageNow = () => tid('studio-body')?.getAttribute('data-stage')
  const scriptNow = () => tid('script-state')?.getAttribute('data-state')

  it('a declined draft of a new video goes back to the Brief with Draft script enabled', async () => {
    const { onDraft, answer } = heldDraft()
    await mount({ open: { stage: 'brief', cfg: feature('Search') }, onDraft })
    click(tid('studio-draft'))
    expect([stageNow(), scriptNow()]).toEqual(['script', 'drafting'])
    await answer(0, false)
    expect(stageNow()).toBe('brief')
    expect(draftDisabled()).toBe(false)
    goto('script')
    expect(scriptNow()).toBe('none')
  })

  it.each(['the Brief', 'the Script stage', 'full screen'])('a declined redraft of a stale script from %s gives the script and its edits back', async (where) => {
    const { onDraft, answer } = heldDraft()
    await mount({ onDraft })
    type(tids('script-line-text')[0], 'My edit.')
    makeStale()
    if (where !== 'the Brief') goto('script')
    if (where === 'full screen') click(tid('studio-full-screen'))
    click(tid('studio-draft'))
    expect(scriptLines()).toEqual([])
    await answer(0, false)
    expect(stageNow()).toBe(where === 'the Brief' ? 'brief' : 'script')
    expect(tid('script-review') !== null).toBe(where === 'full screen')
    expect(draftDisabled()).toBe(false)
    if (where === 'the Brief') goto('script')
    expect(scriptLines().slice(0, 2)).toEqual(['My edit.', 'Every session in it.'])
    expect(document.querySelector('[data-testid="studio-stage"][data-stage="script"]')?.getAttribute('data-mark')).toBe('stale')
  })

  it('a draft that starts keeps drafting', async () => {
    const { onDraft, answer } = heldDraft()
    await mount({ open: { stage: 'brief' }, onDraft })
    click(tid('studio-draft'))
    await answer(0, true)
    expect([stageNow(), scriptNow()]).toEqual(['script', 'drafting'])
  })

  it('a late answer to an older press, or after the Studio closed, changes nothing', async () => {
    const { onDraft, answer } = heldDraft()
    const { props } = await mount({ open: { stage: 'brief' }, onDraft })
    click(tid('studio-draft'))
    // The launch ends with no record, so the first press is given up and a second one made.
    await rerender(props, { launching: DEMO.id })
    await rerender(props, { launching: null })
    goto('brief')
    click(tid('studio-draft'))
    expect(onDraft).toHaveBeenCalledTimes(2)
    await answer(0, false)
    expect([stageNow(), scriptNow()]).toEqual(['script', 'drafting'])
    act(() => root!.unmount())
    root = null
    await answer(1, false)
    expect(tid('video-studio')).toBeNull()
  })

  it("never shows another video's failed job on this Build stage", async () => {
    const approved: VideoReview = { ...REVIEW, status: 'approved', dispatch: { ...REVIEW.dispatch!, stage: 'final' } }
    const onOpenSession = vi.fn()
    await mount({ open: { stage: 'build', entryId: 'e1', cfg: videoDefaults('demo') }, jobStatus: macroJob('failed'), onOpenSession }, approved)
    expect(tid('build-status')?.getAttribute('data-phase')).toBe('queued')
    expect(document.body.textContent).not.toContain('other video broke')
    click(tid('build-open-session'))
    expect(onOpenSession).toHaveBeenCalledWith('ep')
  })
})
