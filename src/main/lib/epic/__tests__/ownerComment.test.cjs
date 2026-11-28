/**
 * ownerComment.test.cjs — owner comments land on the Epic's own chain.
 *
 * Run: timeout 300 npx vitest run src/main/lib/epic/__tests__/ownerComment.test.cjs
 */

'use strict';

import { test, expect, afterEach } from 'vitest';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const config = require('../../../config.cjs');
const { opsPath } = require('../../opsOwnership.cjs');
const { recordOwnerComment, sendBackViaIpc } = require('../ownerComment.cjs');

const tmpDirs = [];
afterEach(async () => {
  while (tmpDirs.length) await fsp.rm(tmpDirs.pop(), { recursive: true, force: true });
});

async function mkProposed(status = 'proposed') {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sm-ownercomment-'));
  config.addAllowedRoot(dir);
  tmpDirs.push(dir);
  const cwd = fs.realpathSync(dir);
  const file = opsPath(cwd, 'prompt-sessions', 'active-index.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    sessions: { e1: { id: 'e1', status, goalText: 'g' } },
    events: { e1: [{ id: 'pevt-1', promptSessionId: 'e1', kind: 'prompt', causedByEventId: null, at: '2026-01-01T00:00:00.000Z' }] },
  }));
  return { cwd, file };
}

const events = (file) => JSON.parse(fs.readFileSync(file, 'utf8')).events.e1;

test('appends an owner-comment response event on a proposed Epic', async () => {
  const { cwd, file } = await mkProposed();
  const r = await recordOwnerComment({ cwd, epicId: 'e1', comment: '  looks good  ', mode: 'approve' });
  expect(r).toEqual({ ok: true });
  const ev = events(file);
  expect(ev).toHaveLength(2);
  const e = ev[1];
  expect(e).toMatchObject({ kind: 'response', notice: 'owner-comment', text: 'looks good', causedByEventId: 'pevt-1', ownerComment: { mode: 'approve' } });
  expect(Object.keys(e.ownerComment)).toEqual(['mode']);
});

test('refuses empty, too-long, and bad-mode comments without writing', async () => {
  const { cwd, file } = await mkProposed();
  expect((await recordOwnerComment({ cwd, epicId: 'e1', comment: '   ', mode: 'approve' })).ok).toBe(false);
  expect((await recordOwnerComment({ cwd, epicId: 'e1', comment: 'x'.repeat(4001), mode: 'approve' })).ok).toBe(false);
  expect((await recordOwnerComment({ cwd, epicId: 'e1', comment: 'hi', mode: 'discard' })).ok).toBe(false);
  expect(events(file)).toHaveLength(1);
});

test('send-back success records once with delivery', async () => {
  const { cwd, file } = await mkProposed();
  let calls = 0;
  const r = await sendBackViaIpc({ cwd, epicId: 'e1', comment: 'please revise' }, {
    sendBackProposal: async () => { calls++; return { ok: true, delivery: 'event' }; },
  });
  expect(r.ok).toBe(true);
  expect(calls).toBe(1);
  const ev = events(file);
  expect(ev).toHaveLength(2);
  expect(ev[1].ownerComment).toEqual({ mode: 'send-back', delivery: 'event' });
  expect(ev[1].text).toBe('please revise');
});

test('send-back refusal returns { ok:false, status, error } and records nothing', async () => {
  const { cwd, file } = await mkProposed();
  const r = await sendBackViaIpc({ cwd, epicId: 'e1', comment: 'x' }, {
    sendBackProposal: async () => ({ ok: false, status: 409, error: 'not proposed' }),
  });
  expect(r).toEqual({ ok: false, status: 409, error: 'not proposed' });
  expect(events(file)).toHaveLength(1);
});

test('each guard returns a readable error string', async () => {
  const { cwd, file } = await mkProposed();
  for (const args of [
    { cwd, epicId: 'e1', comment: '  ', mode: 'approve' },
    { cwd, epicId: 'e1', comment: 'x'.repeat(4001), mode: 'approve' },
    { cwd, epicId: 'e1', comment: 'hi', mode: 'discard' },
    { cwd, epicId: 'nope', comment: 'hi', mode: 'approve' },
  ]) {
    const r = await recordOwnerComment(args);
    expect(r.ok).toBe(false);
    expect(typeof r.error).toBe('string');
    expect(r.error.length).toBeGreaterThan(0);
    expect(r).not.toHaveProperty('reason');
  }
  expect(events(file)).toHaveLength(1);
});

test.each(['active', 'completed'])('refuses a %s Epic with no write', async (status) => {
  const { cwd, file } = await mkProposed(status);
  const r = await recordOwnerComment({ cwd, epicId: 'e1', comment: 'hi', mode: 'approve' });
  expect(r.ok).toBe(false);
  expect(r.error).toMatch(/proposal/);
  expect(events(file)).toHaveLength(1);
});

test('append failure reason becomes { ok:false, error }', async () => {
  const pse = require('../../../promptSessionEvents.cjs');
  const orig = pse.appendResponseEventWithReason;
  pse.appendResponseEventWithReason = async () => ({ ok: false, reason: 'no-session' });
  try {
    const r = await recordOwnerComment(
      { cwd: '/x', epicId: 'e1', comment: 'hi', mode: 'approve' },
      { readActiveIndex: () => ({ sessions: { e1: { status: 'proposed' } } }) },
    );
    expect(r).toEqual({ ok: false, error: 'This session could not be found.' });
  } finally {
    pse.appendResponseEventWithReason = orig;
  }
});

test('send-back normalizes a recorded failure to { ok, error }', async () => {
  const r = await sendBackViaIpc({ cwd: '/x', epicId: 'e1', comment: 'c' }, {
    sendBackProposal: async () => ({ ok: true, delivery: 'event' }),
    recordOwnerComment: async () => ({ ok: false, reason: 'not-active' }),
  });
  expect(r.recorded).toEqual({ ok: false, error: 'This session is not open for comments.' });
});
