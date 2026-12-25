'use strict';
import { describe, it, expect } from 'vitest';
const { jobEntryId } = require('../macroJobEntry.cjs');

const VIDEOS = 'session-manager-operations/project-pages/videos';
const review = (entryId, slug) => ({ entryId, dispatch: { slug } });

describe('jobEntryId', () => {
  it.each(['index.html', 'review/material.json'])('reads the id from a %s path, in artifactPaths or files', (tail) => {
    const p = `${VIDEOS}/vid-a1/${tail}`;
    expect(jobEntryId({ slug: '1-x', artifactPaths: [p] }, [])).toBe('vid-a1');
    expect(jobEntryId({ slug: '1-x', artifactPaths: null, files: ['src/a.cjs', p] }, undefined)).toBe('vid-a1');
  });

  it('ignores other paths and invalid ids', () => {
    const bad = [
      `${VIDEOS}/vid-a1/outcome.json`,
      `${VIDEOS}/vid-a1/index.html.bak`,
      `${VIDEOS}/Vid_A/index.html`,
      `${VIDEOS}/-vid/index.html`,
      `${VIDEOS}/../index.html`,
      `${VIDEOS}/${'a'.repeat(65)}/index.html`,
      `other/${VIDEOS}/vid-a1/index.html`,
    ];
    for (const p of bad) expect(jobEntryId({ slug: 's', artifactPaths: [p] }, [])).toBeNull();
    expect(jobEntryId({ slug: 's', artifactPaths: [...bad, `${VIDEOS}/vid-ok/index.html`] }, [])).toBe('vid-ok');
  });

  it('matches a review slug with or without the NN- prefix on either side', () => {
    const reviews = [review('vid-other', 'other'), review('vid-b2', 'demo-video')];
    expect(jobEntryId({ slug: '6653-demo-video' }, reviews)).toBe('vid-b2');
    expect(jobEntryId({ slug: 'demo-video' }, [review('vid-b2', '12-demo-video')])).toBe('vid-b2');
  });

  it('never matches a missing or empty slug on either side', () => {
    const blanks = [undefined, null, '', '12-'];
    const reviews = [...blanks.map((s) => review('vid-c3', s)), { entryId: 'vid-c3' }];
    for (const slug of [...blanks, 'real']) expect(jobEntryId({ slug }, reviews)).toBeNull();
  });

  it('prefers a path over a review', () => {
    const row = { slug: '7-tool', files: [`${VIDEOS}/vid-path/index.html`] };
    expect(jobEntryId(row, [review('vid-review', 'tool')])).toBe('vid-path');
  });

  it('returns null for a repoPaths row with no matching review', () => {
    const row = { slug: '8-tool', artifactPaths: null, files: ['videos/out/'] };
    expect(jobEntryId(row, [review('vid-d4', 'another')])).toBeNull();
    expect(jobEntryId(row, undefined)).toBeNull();
  });

  it('never throws on null or malformed input', () => {
    for (const row of [undefined, null, 3, 'x', [], {}, { slug: {}, artifactPaths: 'x', files: [null, 1, {}] }]) {
      for (const reviews of [undefined, null, 'x', {}, [null, 1, {}, { dispatch: null }, review('vid-e5', 5)]]) {
        expect(jobEntryId(row, reviews)).toBeNull();
      }
    }
    expect(jobEntryId({ slug: 'a' }, [{ dispatch: { slug: 'a' } }])).toBeNull();
  });
});
