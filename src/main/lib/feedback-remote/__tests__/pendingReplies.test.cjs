/**
 * pendingReplies.test.cjs — the machine-wide ledger of 'it's live' replies owed
 * once Session Manager runs a version above a given one
 * (lib/feedback-remote/pendingReplies.cjs).
 *
 * Run: timeout 180 npx vitest run src/main/lib/feedback-remote/__tests__/pendingReplies.test.cjs
 */

'use strict';

import { test, expect, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ledger = require('../pendingReplies.cjs');

let tmp;
let prevHome;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-pending-replies-'));
  prevHome = process.env.SM_SCHEDULER_HOME;
  process.env.SM_SCHEDULER_HOME = tmp;
});
afterEach(() => {
  if (prevHome === undefined) delete process.env.SM_SCHEDULER_HOME;
  else process.env.SM_SCHEDULER_HOME = prevHome;
  fs.rmSync(tmp, { recursive: true, force: true });
});

function entry(over = {}) {
  return {
    replierCwd: '/p/b',
    yId: 'epic-y',
    goalText: 'Ship the fix',
    thread: { cwd: '/p/a', epicId: 'epic-x', claudeSessionId: 'sess-x', legacy: false, mode: 'chat' },
    targetCwd: '/p/a',
    outcome: 'done',
    message: 'It is live.',
    referencePaths: ['src/a.cjs'],
    appVersionAbove: '0.141.0',
    ...over,
  };
}

test('ledger file is pending-replies.json in SM_SCHEDULER_HOME', () => {
  expect(ledger.ledgerPath()).toBe(path.join(tmp, 'pending-replies.json'));
});

test('add stores every field and persists to disk', () => {
  const e = ledger.addPendingReply(entry());
  expect(typeof e.id).toBe('string');
  expect(e.id.length).toBeGreaterThan(10);
  expect(typeof e.createdAt).toBe('string');
  expect(e).toMatchObject({
    replierCwd: '/p/b', yId: 'epic-y', goalText: 'Ship the fix',
    thread: { cwd: '/p/a', epicId: 'epic-x', claudeSessionId: 'sess-x', legacy: false, mode: 'chat' },
    targetCwd: '/p/a', outcome: 'done', message: 'It is live.', referencePaths: ['src/a.cjs'],
    appVersionAbove: '0.141.0', deliveredAt: null, deliveredVersion: null, lastError: null,
  });
  const onDisk = JSON.parse(fs.readFileSync(path.join(tmp, 'pending-replies.json'), 'utf8'));
  expect(onDisk.entries).toHaveLength(1);
  expect(onDisk.entries[0].id).toBe(e.id);
});

test('add refuses an appVersionAbove that is not x.y.z', () => {
  for (const bad of ['0.141', 'v0.141.0', '0.141.0-beta', '', undefined, 141]) {
    expect(() => ledger.addPendingReply(entry({ appVersionAbove: bad }))).toThrow(/appVersionAbove/);
  }
  expect(fs.existsSync(path.join(tmp, 'pending-replies.json'))).toBe(false);
});

test('due = undelivered and appVersionAbove strictly lower than appVersion', () => {
  const a = ledger.addPendingReply(entry({ appVersionAbove: '0.141.0' }));
  const b = ledger.addPendingReply(entry({ appVersionAbove: '0.142.0' }));
  expect(ledger.listDueReplies('0.141.0')).toEqual([]);
  expect(ledger.listDueReplies('0.141.1').map((e) => e.id)).toEqual([a.id]);
  expect(ledger.listDueReplies('0.142.0').map((e) => e.id)).toEqual([a.id]);
  expect(ledger.listDueReplies('0.143.0').map((e) => e.id).sort()).toEqual([a.id, b.id].sort());
});

test('an equal version is not due', () => {
  ledger.addPendingReply(entry({ appVersionAbove: '1.2.3' }));
  expect(ledger.listDueReplies('1.2.3')).toEqual([]);
  expect(ledger.listDueReplies('1.2.2')).toEqual([]);
});

test('markReplyDelivered stamps deliveredAt + version and leaves the due list', () => {
  const a = ledger.addPendingReply(entry());
  const updated = ledger.markReplyDelivered(a.id, { version: '0.142.0', result: { ok: true } });
  expect(updated.deliveredVersion).toBe('0.142.0');
  expect(typeof updated.deliveredAt).toBe('string');
  expect(updated.lastError).toBeNull();
  expect(ledger.listDueReplies('0.150.0')).toEqual([]);
});

test('markReplyDelivered with a failed result records lastError and stays due', () => {
  const a = ledger.addPendingReply(entry());
  const updated = ledger.markReplyDelivered(a.id, { version: '0.142.0', result: { ok: false, error: 'target closed' } });
  expect(updated.deliveredAt).toBeNull();
  expect(updated.lastError).toBe('target closed');
  expect(ledger.listDueReplies('0.142.0').map((e) => e.id)).toEqual([a.id]);
});

test('markReplyDelivered on an unknown id returns null', () => {
  expect(ledger.markReplyDelivered('nope', { version: '1.0.0', result: { ok: true } })).toBeNull();
});

test('countPendingForThread counts undelivered entries for (replierCwd, yId)', () => {
  const a = ledger.addPendingReply(entry());
  ledger.addPendingReply(entry());
  ledger.addPendingReply(entry({ yId: 'other' }));
  ledger.addPendingReply(entry({ replierCwd: '/p/c' }));
  expect(ledger.countPendingForThread('/p/b', 'epic-y')).toBe(2);
  ledger.markReplyDelivered(a.id, { version: '0.142.0', result: { ok: true } });
  expect(ledger.countPendingForThread('/p/b', 'epic-y')).toBe(1);
  expect(ledger.countPendingForThread('/p/none', 'epic-y')).toBe(0);
});

test('missing or corrupt ledger reads as empty without throwing', () => {
  expect(ledger.listDueReplies('9.9.9')).toEqual([]);
  expect(ledger.countPendingForThread('/p/b', 'epic-y')).toBe(0);
  fs.writeFileSync(path.join(tmp, 'pending-replies.json'), '{not json');
  expect(() => ledger.listDueReplies('9.9.9')).not.toThrow();
  expect(ledger.listDueReplies('9.9.9')).toEqual([]);
  expect(ledger.countPendingForThread('/p/b', 'epic-y')).toBe(0);
  fs.writeFileSync(path.join(tmp, 'pending-replies.json'), JSON.stringify({ entries: 'nope' }));
  expect(ledger.listDueReplies('9.9.9')).toEqual([]);
  const a = ledger.addPendingReply(entry());
  expect(ledger.listDueReplies('9.9.9').map((e) => e.id)).toEqual([a.id]);
});

test('ySource and sentAtScheduling are stored; a non-plain ySource or bad count is dropped to null', () => {
  const src = { producer: 'cross-project-feedback', externalRef: 'ext-9', proposal: { motivation: 'm' }, replyTo: { cwd: '/p/a', mode: 'event' } };
  const kept = ledger.addPendingReply(entry({ ySource: src, sentAtScheduling: 2 }));
  expect(kept.ySource).toEqual(src);
  expect(kept.ySource).not.toBe(src);
  expect(kept.sentAtScheduling).toBe(2);
  for (const bad of [null, 'x', 5, [], new Date()]) {
    expect(ledger.buildEntry(entry({ ySource: bad })).ySource).toBeNull();
  }
  for (const bad of [0, -1, 1.5, '2', undefined]) {
    expect(ledger.buildEntry(entry({ sentAtScheduling: bad })).sentAtScheduling).toBeNull();
  }
  const onDisk = JSON.parse(fs.readFileSync(ledger.ledgerPath(), 'utf8')).entries[0];
  expect(onDisk).toMatchObject({ ySource: src, sentAtScheduling: 2 });
});

test('a failed attempt increments attempts; the 24th failure stamps gaveUpAt and the entry is never due again', () => {
  const e = ledger.addPendingReply(entry({ hash: 'h1' }));
  expect(e).toMatchObject({ attempts: 0, gaveUpAt: null, hash: 'h1' });
  let last;
  for (let i = 1; i < ledger.MAX_DELIVERY_ATTEMPTS; i++) {
    last = ledger.markReplyDelivered(e.id, { version: '0.142.0', result: { ok: false, error: `fail ${i}` } });
    expect(last).toMatchObject({ attempts: i, gaveUpAt: null, lastError: `fail ${i}` });
    expect(ledger.listDueReplies('0.142.0').map((x) => x.id)).toEqual([e.id]);
  }
  last = ledger.markReplyDelivered(e.id, { version: '0.142.0', result: { ok: false, error: 'fail 24' } });
  expect(ledger.MAX_DELIVERY_ATTEMPTS).toBe(24);
  expect(last).toMatchObject({ attempts: 24, lastError: 'fail 24', deliveredAt: null });
  expect(last.gaveUpAt).toEqual(expect.any(String));
  expect(ledger.listDueReplies('0.142.0')).toEqual([]);
  expect(ledger.listDueReplies('9.0.0')).toEqual([]);
});

test('listPendingForThread returns undelivered, not-given-up entries of that thread only', () => {
  const a = ledger.addPendingReply(entry({ hash: 'ha' }));
  const b = ledger.addPendingReply(entry({ hash: 'hb' }));
  ledger.addPendingReply(entry({ yId: 'other', hash: 'ha' }));
  ledger.markReplyDelivered(b.id, { version: '0.142.0', result: { ok: true } });
  expect(ledger.listPendingForThread('/p/b', 'epic-y').map((x) => x.id)).toEqual([a.id]);
});

test('a given-up entry no longer counts toward the thread pending count (frees its slot)', () => {
  const a = ledger.addPendingReply(entry({ hash: 'ha' }));
  const b = ledger.addPendingReply(entry({ hash: 'hb' }));
  expect(ledger.countPendingForThread('/p/b', 'epic-y')).toBe(2);
  for (let i = 1; i <= ledger.MAX_DELIVERY_ATTEMPTS; i++) {
    ledger.markReplyDelivered(a.id, { version: '0.142.0', result: { ok: false, error: `fail ${i}` } });
  }
  expect(ledger.countPendingForThread('/p/b', 'epic-y')).toBe(1);
  expect(ledger.countPendingForThread('/p/b', 'epic-y')).toBe(ledger.listPendingForThread('/p/b', 'epic-y').length);
  expect(ledger.listPendingForThread('/p/b', 'epic-y').map((x) => x.id)).toEqual([b.id]);
});

test('add keeps release commits lowercased and de-duplicated; invalid hashes dropped', () => {
  const e = ledger.addPendingReply(entry({ commits: ['ABC1234', 'abc1234', 'not-hex', 42, 'DEF5678abc'] }));
  expect(e.commits).toEqual(['abc1234', 'def5678abc']);
  expect(ledger.listDueReplies('0.142.0')[0].commits).toEqual(['abc1234', 'def5678abc']);
});

test('add omits the commits key when none are given or none are valid', () => {
  expect('commits' in ledger.addPendingReply(entry())).toBe(false);
  expect('commits' in ledger.addPendingReply(entry({ commits: [] }))).toBe(false);
  expect('commits' in ledger.addPendingReply(entry({ commits: ['zz'] }))).toBe(false);
});

test('add keeps at most MAX_COMMITS (20) valid hashes: a 25-commit entry stores its first 20', () => {
  const { MAX_COMMITS } = require('../replyClaims.cjs');
  const hashes = Array.from({ length: 25 }, (_, i) => `abc${String(i).padStart(4, '0')}`);
  const e = ledger.addPendingReply(entry({ commits: ['not-hex', ...hashes] }));
  expect(MAX_COMMITS).toBe(20);
  expect(e.commits).toEqual(hashes.slice(0, 20));
  expect(ledger.listDueReplies('0.142.0')[0].commits).toEqual(hashes.slice(0, 20));
});

test('pendingReplies keeps exactly the commits replyClaims.isCommitHash accepts', () => {
  const { isCommitHash } = require('../replyClaims.cjs');
  const candidates = ['abc1234', 'ABC1234', 'abc12', 'zzzzzzz', 'a'.repeat(40), 'a'.repeat(41), '', 42, null, ' abc1234', 'DEF5678'];
  const expected = [...new Set(candidates.filter(isCommitHash).map((c) => String(c).toLowerCase()))];
  expect(expected.length).toBeGreaterThan(1);
  expect(expected.length).toBeLessThan(candidates.length);
  const kept = [];
  for (const c of candidates) {
    const e = ledger.addPendingReply(entry({ commits: [c] }));
    if (isCommitHash(c)) {
      expect(e.commits).toEqual([String(c).toLowerCase()]);
      kept.push(...e.commits);
    } else {
      // rejected-only entry stores no commits at all
      expect('commits' in e).toBe(false);
    }
  }
  expect([...new Set(kept)]).toEqual(expected);
});

test('replacePendingReply swaps a waiting entry in place under a new id', () => {
  const other = ledger.addPendingReply(entry({ yId: 'other' }));
  const old = ledger.addPendingReply(entry({ sentAtScheduling: 2 }));
  const built = ledger.replacePendingReply(old.id, entry({ message: 'New.', sentAtScheduling: 2 }));
  expect(built).toMatchObject({ message: 'New.', sentAtScheduling: 2, deliveredAt: null });
  expect(built.id).not.toBe(old.id);
  const onDisk = JSON.parse(fs.readFileSync(ledger.ledgerPath(), 'utf8')).entries;
  expect(onDisk).toEqual([other, built]);
});

test('replacePendingReply leaves the ledger alone for an unknown, foreign, delivered or given-up entry', () => {
  const foreign = ledger.addPendingReply(entry({ yId: 'other' }));
  const sent = ledger.addPendingReply(entry());
  const gone = ledger.addPendingReply(entry());
  ledger.markReplyDelivered(sent.id, { version: '0.142.0', result: { ok: true } });
  for (let i = 0; i < ledger.MAX_DELIVERY_ATTEMPTS; i++) {
    ledger.markReplyDelivered(gone.id, { version: '0.142.0', result: { ok: false, error: 'x' } });
  }
  const before = fs.readFileSync(ledger.ledgerPath(), 'utf8');
  for (const id of ['nope', foreign.id, sent.id, gone.id]) {
    expect(ledger.replacePendingReply(id, entry({ message: 'New.' }))).toBeNull();
  }
  expect(fs.readFileSync(ledger.ledgerPath(), 'utf8')).toBe(before);
});

test('markReplySendStarted stamps a waiting entry once; a started or landed entry cannot be replaced but keeps its slot', () => {
  const e = ledger.addPendingReply(entry());
  expect(ledger.isSendStarted(e)).toBe(false);
  const started = ledger.markReplySendStarted(e.id, { version: '0.142.0' });
  expect(started).toMatchObject({ sendStartedAt: expect.any(String), sendVersion: '0.142.0' });
  expect(ledger.markReplySendStarted(e.id, { version: '0.143.0' })).toEqual(started);
  expect(ledger.replacePendingReply(e.id, entry({ message: 'New.' }))).toBeNull();
  const landed = ledger.markReplyDelivered(e.id, { result: { ok: false, error: 'x' }, textLanded: true });
  expect(landed).toMatchObject({ attempts: 1, textLandedAt: expect.any(String), sendVersion: '0.142.0', sendStartedAt: started.sendStartedAt });
  expect(ledger.replacePendingReply(e.id, entry({ message: 'New.' }))).toBeNull();
  expect(ledger.countPendingForThread('/p/b', 'epic-y')).toBe(1);
});

test('markReplySendStarted writes nothing for an unknown, delivered or given-up entry', () => {
  const e = ledger.addPendingReply(entry());
  ledger.markReplyDelivered(e.id, { version: '0.142.0', result: { ok: true } });
  const before = fs.readFileSync(ledger.ledgerPath(), 'utf8');
  expect(ledger.markReplySendStarted('nope', { version: '0.142.0' })).toBeNull();
  expect(ledger.markReplySendStarted(e.id, { version: '0.142.0' })).toBeNull();
  expect(fs.readFileSync(ledger.ledgerPath(), 'utf8')).toBe(before);
});

test('nothing takes the start stamp back: a failed attempt keeps it, whatever options it is given', () => {
  const e = ledger.addPendingReply(entry());
  const { sendStartedAt } = ledger.markReplySendStarted(e.id, { version: '0.142.0' });
  const failed = { result: { ok: false, error: 'x' } };
  for (const options of [failed, { ...failed, clearSendStart: true }]) {
    expect(ledger.markReplyDelivered(e.id, options)).toMatchObject({ sendStartedAt, sendVersion: '0.142.0' });
    expect(ledger.replacePendingReply(e.id, entry({ message: 'New.' }))).toBeNull();
  }
  expect(ledger.markReplyDelivered(e.id, { version: '0.142.0', result: { ok: true } })).toMatchObject({ sendStartedAt });
});

/** Stands in for the purge's project test: only '/p/b' is the purged project. */
const isPB = (dir) => dir === '/p/b';
const elsewhere = { cwd: '/p/a', epicId: 'epic-x', claudeSessionId: 'sess-x' };
const readRaw = () => fs.readFileSync(ledger.ledgerPath(), 'utf8');
const idsOnDisk = () => JSON.parse(readRaw()).entries.map((e) => e.id);

test('removeForSession drops the waiting, delivered and given-up entries of a session, as replier and as asker', () => {
  const other1 = ledger.addPendingReply(entry({ yId: 'epic-other' }));
  const waiting = ledger.addPendingReply(entry());
  const delivered = ledger.addPendingReply(entry());
  ledger.markReplyDelivered(delivered.id, { version: '0.142.0', result: { ok: true } });
  const gaveUp = ledger.addPendingReply(entry());
  for (let i = 0; i < ledger.MAX_DELIVERY_ATTEMPTS; i++) {
    ledger.markReplyDelivered(gaveUp.id, { result: { ok: false, error: 'x' } });
  }
  // Asker by Epic id, then by chat session id; the replier is another project.
  ledger.addPendingReply(entry({ replierCwd: '/p/c', yId: 'z', thread: { cwd: '/p/b', epicId: 'epic-y' } }));
  ledger.addPendingReply(entry({ replierCwd: '/p/c', yId: 'z', thread: { cwd: '/p/b', claudeSessionId: 'sess-y' } }));
  // The same ids under another project, as replier and as asker.
  const foreignReplier = ledger.addPendingReply(entry({ replierCwd: '/p/c' }));
  const foreignAsker = ledger.addPendingReply(entry({
    yId: 'z', thread: { cwd: '/p/a', epicId: 'epic-y', claudeSessionId: 'sess-y' },
  }));
  const other2 = ledger.addPendingReply(entry({ yId: 'epic-other' }));
  const kept = [other1, foreignReplier, foreignAsker, other2];

  const args = { ids: ['epic-y', 'sess-y'], isThisProject: isPB };
  const before = readRaw();
  expect(ledger.removeForSession({ ...args, dryRun: true })).toEqual({ removed: 5, file: ledger.ledgerPath() });
  expect(readRaw()).toBe(before);

  expect(ledger.removeForSession(args)).toEqual({ removed: 5, file: ledger.ledgerPath() });
  expect(JSON.parse(readRaw())).toEqual({ version: ledger.STORE_VERSION, entries: kept });

  // Late calls for a removed entry: unknown id, and it stays gone.
  const after = readRaw();
  expect(ledger.markReplySendStarted(waiting.id, { version: '0.142.0' })).toBeNull();
  expect(ledger.markReplyDelivered(waiting.id, { version: '0.142.0', result: { ok: true } })).toBeNull();
  expect(ledger.replacePendingReply(waiting.id, entry())).toBeNull();
  expect(readRaw()).toBe(after);
  expect(ledger.removeForSession(args).removed).toBe(0);
  expect(readRaw()).toBe(after);
});

test('removeForSession: a missing or empty folder is never this project, and ids of null match nothing', () => {
  const kept = [
    entry({ replierCwd: undefined, thread: undefined }),
    entry({ replierCwd: '', thread: { cwd: '', epicId: 'epic-y' } }),
    entry({ yId: undefined, thread: { cwd: '/p/b' } }),
  ].map((e) => ledger.addPendingReply(e).id);
  const before = readRaw();
  // The purge tests for "another project", so its negation is true for an empty folder.
  const r = ledger.removeForSession({ ids: ['epic-y', null, undefined, ''], isThisProject: (d) => !d || isPB(d) });
  expect(r.removed).toBe(0);
  expect(idsOnDisk()).toEqual(kept);
  expect(readRaw()).toBe(before);
});

test('removeForSession keeps, uncounted and in place, an entry the normal read drops', () => {
  const noId = { replierCwd: '/p/b', yId: 'epic-y', message: 'no id' };
  const mine = { ...noId, id: 'a' };
  const other = { ...noId, id: 'b', yId: 'epic-other', thread: elsewhere };
  fs.writeFileSync(ledger.ledgerPath(), JSON.stringify({ version: 1, entries: [noId, null, mine, 'text', other] }));
  expect(ledger.removeForSession({ ids: ['epic-y'], isThisProject: isPB }).removed).toBe(1);
  expect(JSON.parse(readRaw()).entries).toEqual([noId, null, 'text', other]);
});

test('removeForSession throws with the file path on a corrupt or unreadable file and changes nothing', () => {
  const file = ledger.ledgerPath();
  const run = (dryRun) => () => ledger.removeForSession({ ids: ['epic-y'], isThisProject: isPB, dryRun });
  for (const bad of ['{not json', '', 'null', '[]', '{"entries":"nope"}']) {
    fs.writeFileSync(file, bad);
    for (const dryRun of [true, false]) expect(run(dryRun)).toThrow(file);
    expect(readRaw()).toBe(bad);
  }
  fs.rmSync(file);
  fs.mkdirSync(file); // exists, but cannot be read as a file
  expect(run(false)).toThrow(file);
  expect(fs.statSync(file).isDirectory()).toBe(true);
});

test('removeForSession: a missing file or no ids removes nothing and writes nothing', () => {
  const none = { removed: 0, file: ledger.ledgerPath() };
  expect(ledger.removeForSession({ ids: ['epic-y'], isThisProject: isPB })).toEqual(none);
  expect(fs.existsSync(ledger.ledgerPath())).toBe(false);
  ledger.addPendingReply(entry());
  const before = readRaw();
  expect(ledger.removeForSession({ ids: [], isThisProject: isPB })).toEqual(none);
  expect(readRaw()).toBe(before);
});
