/**
 * prdListCache.test.cjs — stat-keyed cache of flat PRD list entries.
 *
 * Run: timeout 120 npx vitest run src/main/lib/prd/__tests__/prdListCache.test.cjs
 */
'use strict';

import { test, expect } from 'vitest';
const { createPrdListCache } = require('../prdListCache.cjs');

const STAT = { dev: 1, ino: 2, ctimeMs: 3.5, mtimeMs: 4.5, size: 5 };
const entry = (over = {}) => ({
  slug: '1-a', title: 'A', dependsOn: ['0-z'], artifactPaths: null, ...over,
});

test('hit on an equal stat; miss on an unknown path', () => {
  const cache = createPrdListCache();
  expect(cache.get('/p/1-a.md', STAT)).toBeUndefined();
  cache.set('/p/1-a.md', STAT, entry());
  expect(cache.get('/p/1-a.md', { ...STAT })).toEqual(entry());
  expect(cache.get('/p/other.md', STAT)).toBeUndefined();
  expect(cache.size()).toBe(1);
});

test.each(['dev', 'ino', 'ctimeMs', 'mtimeMs', 'size'])('a changed %s is a miss, and set replaces the entry', (field) => {
  const cache = createPrdListCache();
  cache.set('/p/1-a.md', STAT, entry());
  const changed = { ...STAT, [field]: STAT[field] + 1 };
  expect(cache.get('/p/1-a.md', changed)).toBeUndefined();
  cache.set('/p/1-a.md', changed, entry({ title: 'B' }));
  expect(cache.get('/p/1-a.md', changed).title).toBe('B');
  expect(cache.size()).toBe(1);
});

test('neither the entry passed to set nor one returned by get aliases the cached entry', () => {
  const cache = createPrdListCache();
  const original = entry();
  cache.set('/p/1-a.md', STAT, original);
  const mutate = (e) => {
    Object.assign(e, { status: 'failed', cancelled: true, archived: true, archivedStatus: 'failed' });
    e.dependsOn.push('9-x');
  };
  mutate(original);
  const first = cache.get('/p/1-a.md', STAT);
  expect(first).toEqual(entry());
  mutate(first);
  expect(cache.get('/p/1-a.md', STAT)).toEqual(entry());
});

test('has no entry cap: 25000 files all hit on a second pass in the same order', () => {
  const cache = createPrdListCache();
  const files = Array.from({ length: 25000 }, (_, i) => `/p/${i % 50}/${i}-a.md`);
  for (const f of files) cache.set(f, STAT, entry({ slug: f }));
  expect(cache.size()).toBe(25000);
  expect(files.filter((f) => cache.get(f, STAT)?.slug !== f)).toEqual([]);
});

test('keepOnly drops the rows of files not named, in that directory only', () => {
  const cache = createPrdListCache();
  for (const f of ['/p/a.md', '/p/b.md', '/p/sub/a.md', '/q/a.md']) cache.set(f, STAT, entry({ slug: f }));
  cache.keepOnly('/p/', ['b.md', 'sub']);
  expect(cache.get('/p/a.md', STAT)).toBeUndefined();
  for (const f of ['/p/b.md', '/p/sub/a.md', '/q/a.md']) expect(cache.get(f, STAT).slug).toBe(f);
  cache.keepOnly('/p', []);
  cache.keepOnly('/never-cached', []);
  expect(cache.get('/p/b.md', STAT)).toBeUndefined();
  expect(cache.size()).toBe(2);
});

test('keepDirs drops every row of a directory the predicate rejects', () => {
  const cache = createPrdListCache();
  for (const f of ['/p/a.md', '/p/sub/a.md', '/q/a.md']) cache.set(f, STAT, entry({ slug: f }));
  cache.keepDirs((dir) => dir === '/p/sub');
  expect(cache.size()).toBe(1);
  expect(cache.get('/p/sub/a.md', STAT).slug).toBe('/p/sub/a.md');
});
