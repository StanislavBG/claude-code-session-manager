import { describe, it, expect } from 'vitest'
import { KIND_CARDS, briefKey, buildPhase, cfgFromDispatch, scriptState, studioReview } from '../studioModel'
import { videoDefaults } from '../../composerTemplates'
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

  it('follows the named entry, else the newest Demo Video review since the press', () => {
    const r = review()
    expect(studioReview([r], 'e1', null)).toBe(r)
    expect(studioReview([r], null, null)).toBeNull()
    expect(studioReview([r], null, 500)).toBe(r)
    expect(studioReview([r], null, 10_000)).toBeNull()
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
    expect(buildPhase(review(), undefined, [])).toBe('idle')
    const approved = review({ status: 'approved' })
    expect(buildPhase({ ...approved, job: { slug: 's', state: 'running', status: 'running', reason: null } }, undefined, [])).toBe('building')
    expect(buildPhase({ ...approved, canRetry: true }, undefined, [])).toBe('failed')
  })

  it('reads a recorded press back into a brief; a changed brief changes its key', () => {
    const base = videoDefaults('demo')
    const cfg = cfgFromDispatch('Video kind: Feature\nVideo target: Search\nVideo style: Fun\nVoice: v1\nVideo length: 60\nScript format: video-script/v1\nCharacter: off\nNo jargon\nReplace entry: e1', base)
    expect(cfg).toMatchObject({ kind: 'Feature', target: 'Search', style: 'Fun', voice: 'v1', length: 60, mascot: false, focus: 'No jargon' })
    expect(briefKey(cfg)).not.toBe(briefKey({ ...cfg, focus: 'other' }))
    expect(briefKey(cfg)).toBe(briefKey({ ...cfg, style: 'Auto' }))
  })
})
