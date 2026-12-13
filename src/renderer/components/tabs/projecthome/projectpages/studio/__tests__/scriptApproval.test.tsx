// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { ScriptStage } from '../ScriptStage'
import { scriptApproval, scriptState } from '../studioModel'
import type { VideoReview, VideoReviewDecision } from '../../../../../../../preload/api'

const decision = (over: Partial<VideoReviewDecision> = {}): VideoReviewDecision => ({
  entryId: 'e1', decision: 'approve', at: '2026-12-13 10:00 PST', decidedAt: new Date(0).toISOString(), ...over,
})
const review = (over: Partial<VideoReview> = {}): VideoReview => ({
  entryId: 'e1', dispatch: null, status: 'approved', material: null, decision: decision(), job: null, canRetry: false, ...over,
})

let root: Root | null = null
let host: HTMLDivElement | null = null
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = null; host = null })

function render(approvedByScript: { pipeline: string | null } | null, approvedBy: string | null) {
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host)
  act(() => root!.render(
    <ScriptStage state="approved" script={null} legacy={false} lengthS={30} showCaption={false}
      approvedBy={approvedBy} approvedByScript={approvedByScript} onChange={() => {}} onHear={() => {}}
      hearingId={null} canHear={false} redraftOpen={false} onRedraftOpen={() => {}} note="" onNote={() => {}} images={[]} />,
  ))
  return host
}

describe('script approval source', () => {
  it('reports human vs script approval', () => {
    expect(scriptApproval(review())).toEqual({ kind: 'approved-by-human' })
    expect(scriptApproval(review({ decision: decision({ by: { via: 'human' } }) }))).toEqual({ kind: 'approved-by-human' })
    expect(scriptApproval(review({ decision: decision({ by: { via: 'script', caller: { pipeline: 'burrow-blog' } } }) })))
      .toEqual({ kind: 'approved-by-script', pipeline: 'burrow-blog' })
    expect(scriptApproval(review({ decision: decision({ by: { via: 'script' } }) }))).toEqual({ kind: 'approved-by-script', pipeline: null })
    expect(scriptApproval(review({ decision: null }))).toBeNull()
  })

  it('never shows a waiting row for a script-approved review', () => {
    const r = review({ status: 'waiting', decision: decision({ by: { via: 'script' } }) })
    expect(scriptState({ review: r, pending: false, edited: false, stale: false })).toBe('approved')
    expect(scriptState({ review: review({ status: 'waiting', decision: null }), pending: false, edited: false, stale: false })).toBe('ready')
  })

  it('renders Approved by script with the pipeline', () => {
    const el = render({ pipeline: 'burrow-blog' }, 'by script (burrow-blog)')
    const row = el.querySelector('[data-testid="script-approved-by-script"]')
    expect(row?.textContent).toContain('Approved by script (burrow-blog)')
    expect(el.textContent).not.toContain('by you')
  })

  it('renders a human approval without the script row', () => {
    const el = render(null, 'by you at 2026-12-13 10:00 PST')
    expect(el.querySelector('[data-testid="script-approved-by-script"]')).toBeNull()
    expect(el.querySelector('[data-testid="script-state"]')?.textContent).toContain('Approved by you at 2026-12-13 10:00 PST')
  })
})
