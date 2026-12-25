/**
 * prdListCache.test.cjs — stat-keyed cache of flat PRD list entries.
 *
 * Run: timeout 120 npx vitest run src/main/lib/prd/__tests__/prdListCache.test.cjs
 */
'use strict';

import { test, expect } from 'vitest';
const { createPrdListCache, DEFAULT_MAX_ENTRIES } = require('../prdListCache.cjs');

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

test('bounded by maxEntries, dropping the oldest', () => {
  expect(DEFAULT_MAX_ENTRIES).toBe(20000);
  const cache = createPrdListCache({ maxEntries: 2 });
  for (const n of ['a', 'b', 'c']) cache.set(`/p/${n}.md`, STAT, entry({ slug: n }));
  expect(cache.size()).toBe(2);
  expect(cache.get('/p/a.md', STAT)).toBeUndefined();
  expect(cache.get('/p/b.md', STAT).slug).toBe('b');
  expect(cache.get('/p/c.md', STAT).slug).toBe('c');
});
