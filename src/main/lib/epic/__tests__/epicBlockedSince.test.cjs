'use strict';
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const epicEventLog = require('../epicEventLog.cjs');
const { blockedSince } = require('../epicBlockedSince.cjs');

const dirs = [];
async function cwd() { const d = await fsp.mkdtemp(path.join(os.tmpdir(), 'sm-blocked-since-')); dirs.push(d); return d; }
afterEach(async () => { epicEventLog._resetForTests(); while (dirs.length) await fsp.rm(dirs.pop(), { recursive: true, force: true }); });

const ev = (from, to, blockedKind) => ({ kind: 'epic.state_changed', from, to, ...(blockedKind ? { blockedKind } : {}) });
async function seed(c, id, list) { const out = []; for (const e of list) out.push(await epicEventLog.appendEpicEvent(c, id, e)); return out; }

test('no log → null', async () => {
  expect(await blockedSince(await cwd(), 'e-1')).toBeNull();
});
test('working→blocked → that event time', async () => {
  const c = await cwd();
  const r = await seed(c, 'e-1', [ev(null, 'working'), ev('working', 'blocked', 'failed')]);
  expect(await blockedSince(c, 'e-1')).toBe(r[1].time);
});
test('blockedKind change inside the run keeps the first time', async () => {
  const c = await cwd();
  const r = await seed(c, 'e-1', [ev(null, 'working'), ev('working', 'blocked', 'needs_review'), ev('blocked', 'blocked', 'refuted')]);
  expect(await blockedSince(c, 'e-1')).toBe(r[1].time);
});
test('blocked→working→blocked returns the second blocked time', async () => {
  const c = await cwd();
  const r = await seed(c, 'e-1', [ev(null, 'blocked', 'failed'), ev('blocked', 'working'), ev('working', 'blocked', 'refuted')]);
  expect(await blockedSince(c, 'e-1')).toBe(r[2].time);
});
test('newest event not blocked → null', async () => {
  const c = await cwd();
  await seed(c, 'e-1', [ev(null, 'blocked', 'failed'), ev('blocked', 'verified')]);
  expect(await blockedSince(c, 'e-1')).toBeNull();
});
test('first row {from:null,to:blocked} returns its time', async () => {
  const c = await cwd();
  const r = await seed(c, 'e-1', [ev(null, 'blocked', 'failed')]);
  expect(await blockedSince(c, 'e-1')).toBe(r[0].time);
});
test('unreadable log (events.jsonl is a directory) → null', async () => {
  const c = await cwd();
  await seed(c, 'e-1', [ev(null, 'blocked', 'failed')]);
  const file = path.join(c, 'session-manager-operations', 'events', 'e-1', 'events.jsonl');
  await fsp.rm(file);
  await fsp.mkdir(file);
  expect(await blockedSince(c, 'e-1')).toBeNull();
});
test('invalid epicId → null without rejecting', async () => {
  await expect(blockedSince(await cwd(), '../bad id')).resolves.toBeNull();
});
