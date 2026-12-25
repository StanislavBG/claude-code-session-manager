import { describe, it, expect } from 'vitest'
import { KIND_CARDS, briefKey, buildPhase, cfgFromDispatch, scriptState, studioReview, type DraftPress } from '../studioModel'
import { videoDefaults } from '../../composerTemplates'
import type { ProjectVideoEntry } from '../../../../../../lib/projectPages/useProjectPagesOutput'
import type { VideoReview } from '../../../../../../../preload/api'

const review = (over: Partial<VideoReview> = {}): VideoReview => ({
  entryId: 'e1',
  dispatch: { entryId: 'e1', macroId: 'builtin-demo-video', epicId: 'ep', slug: 's1', stage: 'review', inputValues: {}, extraInstructions: '', dispatchedAt: new Date(1000).toISOString() },
  status: 'waiting',
  material: null,
  decision: null,
  job: null,
  canRetry: false,
  ...over,
})

describe('studio model', () => {
  it('has one Kind card per video kind', () => {
    expect(KIND_CARDS.map((c) => c.kind)).toEqual(['Project demo', 'Real content', 'Blog post', 'Feature', 'TikTok', 'Marketing'])
  })

  const at = (ms: number) => new Date(ms).toISOString()
  const dispatched = (entryId: string, ms: number, extraInstructions = '') =>
    review({ entryId, dispatch: { ...review().dispatch!, entryId, dispatchedAt: at(ms), extraInstructions } })
  const press = (over: Partial<DraftPress> = {}): DraftPress => ({ at: 5000, lines: [], replaceEntryId: null, knownIds: [], ...over })

  it('follows the named entry; without one it needs a press', () => {
    const r = review()
    expect(studioReview([r], 'e1', null)).toBe(r)
    expect(studioReview([r], null, null)).toBeNull()
  })

  it('a new-video press follows only a new review with its kind and target', () => {
    const lines = ['Video kind: Feature', 'Video target: Search', 'Video style: Fun']
    const mine = dispatched('mine', 6000, 'Video kind: Feature\nVideo target: Search\nVideo style: Auto')
    const target = dispatched('target', 7000, 'Video kind: Feature\nVideo target: Search bar')
    const kind = dispatched('kind', 7000, 'Video kind: TikTok\nVideo target: Search')
    expect(studioReview([target, kind, mine], null, press({ lines }))).toBe(mine)
    expect(studioReview([target, kind], null, press({ lines }))).toBeNull()
    expect(studioReview([mine], null, press({ lines, knownIds: ['mine'] }))).toBeNull()
    expect(studioReview([mine], null, press({ lines, at: 6001 }))).toBeNull()
    // No target sent: only the kind is checked.
    expect(studioReview([kind, mine], null, press({ lines: ['Video kind: Feature'] }))).toBe(mine)
  })

  it('a replacing press follows only that entry, once dispatched again', () => {
    const p = press({ replaceEntryId: 'e1', knownIds: ['e1'], lines: ['Video kind: Feature'] })
    const other = dispatched('other', 6000, 'Video kind: Feature')
    expect(studioReview([other, dispatched('e1', 4999)], null, p)).toBeNull()
    const again = dispatched('e1', 5000)
    expect(studioReview([other, again], null, p)).toBe(again)
  })

  it('derives the script state', () => {
    expect(scriptState({ review: null, pending: false, edited: false, stale: false })).toBe('none')
    expect(scriptState({ review: null, pending: true, edited: false, stale: false })).toBe('drafting')
    expect(scriptState({ review: review(), pending: false, edited: false, stale: false })).toBe('ready')
    expect(scriptState({ review: review(), pending: false, edited: true, stale: false })).toBe('edited')
    expect(scriptState({ review: review(), pending: false, edited: true, stale: true })).toBe('stale')
    expect(scriptState({ review: review({ status: 'changes-requested' }), pending: false, edited: false, stale: false })).toBe('redraft')
    expect(scriptState({ review: review({ status: 'approved' }), pending: false, edited: false, stale: false })).toBe('approved')
  })

  it('derives the build phase only after approval', () => {
    expect(buildPhase(review(), [])).toBe('idle')
    const approved = review({ status: 'approved' })
    expect(buildPhase({ ...approved, job: { slug: 's', state: 'running', status: 'running', reason: null } }, [])).toBe('building')
    expect(buildPhase({ ...approved, canRetry: true }, [])).toBe('failed')
  })

  it('a rebuild of a saved video reads queued until it is saved again', () => {
    const final = review({ status: 'approved', dispatch: { ...review().dispatch!, stage: 'final', dispatchedAt: at(5000) } })
    const saved = (mtimeMs: number) => [{ id: 'e1', path: '/x', mtimeMs, meta: {}, error: null } as unknown as ProjectVideoEntry]
    expect(buildPhase(final, [])).toBe('queued')
    expect(buildPhase(final, saved(4999))).toBe('queued')
    expect(buildPhase(final, saved(5000))).toBe('saved')
    expect(buildPhase({ ...final, job: { slug: 's', state: 'done', status: 'completed', reason: null } }, saved(4999))).toBe('saved')
  })

  it('reads a recorded press back into a brief; a changed brief changes its key', () => {
    const base = videoDefaults('demo')
    const cfg = cfgFromDispatch('Video kind: Feature\nVideo target: Search\nVideo style: Fun\nVoice: v1\nVideo length: 60\nScript format: video-script/v1\nCharacter: off\nNo jargon\nReplace entry: e1', base)
    expect(cfg).toMatchObject({ kind: 'Feature', target: 'Search', style: 'Fun', voice: 'v1', length: 60, mascot: false, focus: 'No jargon' })
    expect(briefKey(cfg)).not.toBe(briefKey({ ...cfg, focus: 'other' }))
    expect(briefKey(cfg)).toBe(briefKey({ ...cfg, style: 'Auto' }))
  })
})
