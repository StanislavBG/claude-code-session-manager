/**
 * archivedEpicEvents.test.cjs — reading a closed Epic's archive and appending
 * one event to it.
 *
 * Run: timeout 120 npx vitest run src/main/lib/epic/__tests__/archivedEpicEvents.test.cjs
 */

'use strict';

import { test, expect, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { withPathLock } = require('../epicMint.cjs');
const { epicMirrorPath } = require('../epicStatusMirror.cjs');
const { readArchivedEpic, appendArchivedEpicEvent } = require('../archivedEpicEvents.cjs');

const ID = 'psess-closed';
let cwd;

beforeEach(() => { cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-archived-epic-events-')); });
afterEach(() => { fs.rmSync(cwd, { recursive: true, force: true }); });

function archive(over = {}) {
  return {
    session: { id: ID, cwd, status: 'completed', title: 'T', claudeSessionId: ID },
    events: [{ id: 'pevt-1', promptSessionId: ID, kind: 'prompt', causedByEventId: null, at: '2026-01-01T00:00:00.000Z' }],
    transcriptRef: { file: 'x.jsonl.gz', bytes: 12 },
    durableTurns: [{ role: 'user', text: 'hello' }],
    archivedAt: '2026-01-02T00:00:00.000Z',
    status: 'completed',
    cwd,
    ...over,
  };
}

function write(data) {
  const file = epicMirrorPath(cwd, ID);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
}
const read = () => JSON.parse(fs.readFileSync(epicMirrorPath(cwd, ID), 'utf8'));
const build = (id) => (tail) => ({ id, promptSessionId: ID, kind: 'response', causedByEventId: tail.id, text: id });

test('readArchivedEpic returns session, events and archivedAt of a complete archive', () => {
  const a = archive();
  write(a);
  expect(readArchivedEpic(cwd, ID)).toEqual({ session: a.session, events: a.events, archivedAt: a.archivedAt });
  const { status, ...noTopStatus } = a;
  write(noTopStatus);
  expect(readArchivedEpic(cwd, ID)).not.toBeNull();
});

test.each([
  ['other session id', { session: { id: 'psess-other', status: 'completed' } }],
  ['no session', { session: undefined }],
  ['active status', { status: 'active' }],
  ['null archivedAt', { archivedAt: null }],
  ['empty archivedAt', { archivedAt: '' }],
  ['events not an array', { events: {} }],
])('an incomplete archive (%s) reads as null and is never written', async (_name, over) => {
  write(archive(over));
  const before = read();
  expect(readArchivedEpic(cwd, ID)).toBeNull();
  expect(await appendArchivedEpicEvent(cwd, ID, build('e'))).toEqual({ ok: false, reason: 'not-archived' });
  expect(read()).toEqual(before);
});

test('a missing or corrupt file reads as null', async () => {
  expect(readArchivedEpic(cwd, ID)).toBeNull();
  write('{ nope');
  expect(readArchivedEpic(cwd, ID)).toBeNull();
});

test('an append chains onto the tail and leaves every other field unchanged', async () => {
  const a = archive();
  write(a);
  const res = await appendArchivedEpicEvent(cwd, ID, build('pevt-2'));
  expect(res).toEqual({ ok: true, event: { ...build('pevt-2')({ id: 'pevt-1' }) } });
  expect(read()).toEqual({ ...a, events: [...a.events, res.event] });
});

test('two concurrent appends are both kept, chained in order', async () => {
  write(archive());
  await Promise.all([
    appendArchivedEpicEvent(cwd, ID, build('pevt-a')),
    appendArchivedEpicEvent(cwd, ID, build('pevt-b')),
  ]);
  expect(read().events.map((e) => [e.id, e.causedByEventId])).toEqual([
    ['pevt-1', null], ['pevt-a', 'pevt-1'], ['pevt-b', 'pevt-a'],
  ]);
});

test('an archive with no events has nothing to chain onto', async () => {
  write(archive({ events: [] }));
  expect(await appendArchivedEpicEvent(cwd, ID, build('e'))).toEqual({ ok: false, reason: 'no-events' });
});

test.each(['../evil', 'a/b', 'a\\b', '', null])('unsafe id %j is refused before a path is built', async (id) => {
  // A cwd no path can be built from: reaching the path step would throw.
  expect(readArchivedEpic(null, id)).toBeNull();
  expect(await appendArchivedEpicEvent(null, id, () => { throw new Error('built'); }))
    .toEqual({ ok: false, reason: 'unsafe-id' });
});

test('an archive that became a live mirror while waiting for the lock answers reopened, unwritten', async () => {
  write(archive());
  const mirror = { id: ID, cwd, status: 'active', archivedAt: null };
  const held = withPathLock(epicMirrorPath(cwd, ID), async () => { await Promise.resolve(); write(mirror); });
  expect(await appendArchivedEpicEvent(cwd, ID, () => { throw new Error('built'); })).toEqual({ ok: false, reason: 'reopened' });
  await held;
  expect(read()).toEqual(mirror);
});
