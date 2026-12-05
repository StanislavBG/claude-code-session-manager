import { describe, it, expect } from 'vitest'
import type { ProjectVideoMeta } from '../../../../../../preload/api'
import {
  VIDEO_KINDS,
  VIDEO_TEMPLATES,
  canGenerate,
  isRealContentUrl,
  videoCfgFromEntry,
  videoDefaults,
  videoLengthsFor,
  videoPromptLines,
} from '../composerTemplates'

const BAD = ['', '   ', 'example.com', 'ftp://x', 'https://user:pw@example.com', `https://example.com/${'a'.repeat(281)}`]

describe('Real content kind', () => {
  it('sits right after Project demo in kinds and templates', () => {
    expect(VIDEO_KINDS.indexOf('Real content')).toBe(VIDEO_KINDS.indexOf('Project demo') + 1)
    expect(VIDEO_TEMPLATES[0].kind).toBe('Project demo')
    expect(VIDEO_TEMPLATES[1].kind).toBe('Real content')
  })
  it('offers 30 s to 5 minutes', () => {
    expect(videoLengthsFor('Real content')).toEqual([30, 60, 120, 180, 300])
  })
  it('the 301-char fixture is 301 chars', () => {
    expect(BAD[5].length).toBe(301)
  })
  it('canGenerate needs a valid http(s) URL', () => {
    const base = videoDefaults('real-content')
    for (const t of BAD) {
      expect(isRealContentUrl(t)).toBe(false)
      expect(canGenerate('video', 'real-content', { ...base, target: t })).toBe(false)
    }
    expect(canGenerate('video', 'real-content', { ...base, target: '  https://example.com ' })).toBe(true)
  })
  it('Character is always off, even with a persona', () => {
    const cfg = videoDefaults('real-content', { hasPersona: true })
    expect(cfg.mascot).toBe(false)
    expect(videoPromptLines({ ...cfg, target: 'https://example.com' })).toEqual([
      'Video kind: Real content',
      'Video target: https://example.com',
      'Video style: Professional',
      'Video length: 60',
      'Character: off',
    ])
  })
  it("maps saved kind 'real-content' back to its template", () => {
    const meta = { kind: 'real-content', target: 'https://example.com', style: 'Auto', lengthS: 120, character: 'x' } as unknown as ProjectVideoMeta
    const { tplId, cfg } = videoCfgFromEntry(meta)
    expect(tplId).toBe('real-content')
    expect(cfg.kind).toBe('Real content')
    expect(cfg.mascot).toBe(false)
  })
})
