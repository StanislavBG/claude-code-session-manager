/**
 * sendBackProposal.test.cjs — a human's comment on a still-proposed
 * cross-project proposal goes back to the asking Epic; the proposal stays proposed.
 *
 * Run: timeout 300 npx vitest run src/main/lib/feedback-remote/__tests__/sendBackProposal.test.cjs
 */

'use strict';

import { test, expect, afterEach } from 'vitest';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const config = require('../../../config.cjs');
const { opsPath } = require('../../opsOwnership.cjs');
const { readActiveIndex } = require('../../epic/epicMint.cjs');
const { sendBackProposal, MAX_REPLIES_PER_THREAD } = require('../crossProjectReply.cjs');

const tmpDirs = [];
afterEach(async () => {
  while (tmpDirs.length) await fsp.rm(tmpDirs.pop(), { recursive: true, force: true });
});

async function mkProject(prefix) {
  const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), `sm-sendback-${prefix}-`));
  config.addAllowedRoot(cwd);
  tmpDirs.push(cwd);
  fs.mkdirSync(path.join(cwd, 'session-manager-operations'), { recursive: true });
  return fs.realpathSync(cwd);
}

function writeIndex(cwd, sessions) {
  const file = opsPath(cwd, 'prompt-sessions', 'active-index.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const events = {};
  for (const id of Object.keys(sessions)) {
    events[id] = [{ id: `pevt-${id}`, promptSessionId: id, kind: 'prompt', causedByEventId: null, at: '2026-01-01T00:00:00.000Z' }];
  }
  fs.writeFileSync(file, JSON.stringify({ sessions, events }));
}

async function setup({ yOverrides = {}, ySource, xStatus = 'active' } = {}) {
  const a = await mkProject('a');
  const b = await mkProject('b');
  writeIndex(a, { 'psess-x': { id: 'psess-x', cwd: a, status: xStatus, claudeSessionId: 'cs-x', goalText: 'Ask' } });
  writeIndex(b, {
    'psess-y': {
      id: 'psess-y', cwd: b, status: 'proposed', claudeSessionId: 'cs-y', goalText: 'Relay drops a frame',
      source: ySource === undefined
        ? { producer: 'cross-project-feedback', fromCwd: a, fromEpicId: 'psess-x', replyTo: { cwd: a, epicId: 'psess-x', claudeSessionId: 'cs-x' } }
        : ySource,
      ...yOverrides,
    },
  });
  const sent = [];
  const audits = [];
  const deps = {
    sendPrompt: async (id, prompt) => { sent.push({ id, prompt }); return { disposition: 'sent' }; },
    appendAudit: (kind, row) => audits.push({ kind, row }),
    openFallback: null,
  };
  return { a, b, sent, audits, deps };
}

test('delivers the comment to the asking Epic and Y stays proposed', async () => {
  const { a, b, sent, audits, deps } = await setup();
  const r = await sendBackProposal({ cwd: b, epicId: 'psess-y', comment: '  Please narrow the scope to the relay.  ' }, deps);
  expect(r).toMatchObject({ ok: true, delivery: 'delivered', repliesUsed: 1, repliesLeft: MAX_REPLIES_PER_THREAD - 1 });
  expect(sent).toHaveLength(1);
  const p = sent[0].prompt;
  expect(p).toContain('Please narrow the scope to the relay.');
  expect(p).toContain(path.basename(b));
  expect(p).toContain('stays proposed and unstarted');
  expect(p).toContain('feedback_open_session');
  const yIdx = readActiveIndex(b);
  expect(yIdx.sessions['psess-y'].status).toBe('proposed');
  expect(yIdx.events['psess-y'].some((e) => e.notice === 'cross-project-reply-sent')).toBe(true);
  expect(r.receiptOnReplyingEpic).toBe(true);
  const sb = audits.find((x) => x.kind === 'cross-project-send-back');
  expect(sb.row).toEqual({ cwd: b, epicId: 'psess-y', toCwd: a, toEpicId: 'psess-x', delivery: 'delivered' });
  expect(readActiveIndex(a).events['psess-x'].some((e) => e.notice === 'cross-project-reply')).toBe(true);
});

async function expectRefusal(promise, status, { sent, audits }) {
  const r = await promise;
  expect(r.ok).toBe(false);
  expect(r.status).toBe(status);
  expect(sent).toHaveLength(0);
  expect(audits.some((x) => x.kind === 'cross-project-send-back' || x.kind === 'epic_cross_project_reply')).toBe(false);
  return r;
}

test('unknown epicId → 404', async () => {
  const s = await setup();
  const r = await expectRefusal(sendBackProposal({ cwd: s.b, epicId: 'psess-nope', comment: 'x' }, s.deps), 404, s);
  expect(r).toMatchObject({ ok: false, status: 404 });
});

test('not proposed → 409', async () => {
  const s = await setup({ yOverrides: { status: 'active' } });
  const r = await expectRefusal(sendBackProposal({ cwd: s.b, epicId: 'psess-y', comment: 'x' }, s.deps), 409, s);
  expect(r).toMatchObject({ ok: false, status: 409 });
});

test('not a cross-project Epic → 409', async () => {
  const s = await setup({ ySource: { producer: 'new-epic' } });
  const r = await expectRefusal(sendBackProposal({ cwd: s.b, epicId: 'psess-y', comment: 'x' }, s.deps), 409, s);
  expect(r).toMatchObject({ ok: false, status: 409 });
});

test('no thread → 409', async () => {
  const s = await setup({ ySource: { producer: 'cross-project-feedback', fromCwd: '/tmp' } });
  const r = await expectRefusal(sendBackProposal({ cwd: s.b, epicId: 'psess-y', comment: 'x' }, s.deps), 409, s);
  expect(r).toMatchObject({ ok: false, status: 409 });
});

test('empty comment → 400', async () => {
  const s = await setup();
  const r = await expectRefusal(sendBackProposal({ cwd: s.b, epicId: 'psess-y', comment: '   ' }, s.deps), 400, s);
  expect(r).toMatchObject({ ok: false, status: 400 });
});

test('comment over 4000 chars → 400', async () => {
  const s = await setup();
  const r = await expectRefusal(sendBackProposal({ cwd: s.b, epicId: 'psess-y', comment: 'x'.repeat(4001) }, s.deps), 400, s);
  expect(r).toMatchObject({ ok: false, status: 400 });
});

test('cap: 429 after 3 send-backs', async () => {
  const s = await setup();
  for (let i = 0; i < MAX_REPLIES_PER_THREAD; i += 1) {
    const r = await sendBackProposal({ cwd: s.b, epicId: 'psess-y', comment: `comment ${i}` }, s.deps);
    expect(r.ok).toBe(true);
  }
  const r = await sendBackProposal({ cwd: s.b, epicId: 'psess-y', comment: 'one more' }, s.deps);
  expect(r).toMatchObject({ ok: false, status: 429 });
  expect(s.sent).toHaveLength(MAX_REPLIES_PER_THREAD);
  expect(readActiveIndex(s.b).sessions['psess-y'].status).toBe('proposed');
});

test('fallback when the asking Epic is not active', async () => {
  const s = await setup({ xStatus: 'done' });
  const calls = [];
  s.deps.openFallback = async (args) => { calls.push(args); return { ok: true, epicId: 'psess-f' }; };
  const r = await sendBackProposal({ cwd: s.b, epicId: 'psess-y', comment: 'Revise please' }, s.deps);
  expect(r).toMatchObject({ ok: true, delivery: 'fallback', reason: 'not-active', fallbackEpicId: 'psess-f', repliesUsed: 1 });
  expect(calls[0].message).toContain('Revise please');
  expect(calls[0].outcome).toBe('question');
  expect(s.audits.find((x) => x.kind === 'cross-project-send-back').row.delivery).toBe('fallback');
  const yIdx = readActiveIndex(s.b);
  expect(yIdx.sessions['psess-y'].status).toBe('proposed');
  expect(yIdx.events['psess-y'].some((e) => e.notice === 'cross-project-reply-sent')).toBe(true);
});
