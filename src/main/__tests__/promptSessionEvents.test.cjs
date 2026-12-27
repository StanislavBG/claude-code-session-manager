/**
 * promptSessionEvents.test.cjs — unit tests for appendResponseEventIfKnown
 * (PRD 814): the scheduler's main-process counterpart to promptSessions.ts's
 * event chain, used to route a PRD-finished notification into a known
 * PromptSession's own event chain instead of an unrelated tab.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/promptSessionEvents.test.cjs
 */

'use strict';

import { test, expect, beforeEach, vi } from 'vitest';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const config = require('../config.cjs');
const {
  appendResponseEventIfKnown,
  appendResponseEventWithReason,
  promptSessionActiveIndexPath,
  attachWindow,
  EVENT_APPENDED_CHANNEL,
} = require('../promptSessionEvents.cjs');

let cwd;

beforeEach(async () => {
  cwd = await fsp.mkdtemp(path.join(os.tmpdir(), 'sm-prompt-session-events-'));
  config.addAllowedRoot(cwd);
});

async function writeIndex(index) {
  const indexPath = promptSessionActiveIndexPath(cwd);
  await fsp.mkdir(path.dirname(indexPath), { recursive: true });
  await fsp.writeFile(indexPath, JSON.stringify(index, null, 2));
}

test('returns false when no active-index.json exists for the cwd', async () => {
  const routed = await appendResponseEventIfKnown(cwd, 'psess-unknown', 'hi');
  expect(routed).toBe(false);
});

test('returns false when the sourcePromptId is not in the index', async () => {
  await writeIndex({ sessions: {}, events: {} });
  const routed = await appendResponseEventIfKnown(cwd, 'psess-unknown', 'hi');
  expect(routed).toBe(false);
});

test('returns false when the session is completed (no longer active)', async () => {
  await writeIndex({
    sessions: { 'psess-1': { id: 'psess-1', cwd, status: 'completed' } },
    events: { 'psess-1': [{ id: 'pevt-1', promptSessionId: 'psess-1', kind: 'prompt', causedByEventId: null, at: '2026-01-01T00:00:00.000Z' }] },
  });
  const routed = await appendResponseEventIfKnown(cwd, 'psess-1', 'hi');
  expect(routed).toBe(false);
});

test('appends a response event chained to the current tail and returns true', async () => {
  await writeIndex({
    sessions: { 'psess-1': { id: 'psess-1', cwd, status: 'active' } },
    events: {
      'psess-1': [
        { id: 'pevt-1', promptSessionId: 'psess-1', kind: 'prompt', causedByEventId: null, at: '2026-01-01T00:00:00.000Z' },
        { id: 'pevt-2', promptSessionId: 'psess-1', kind: 'prd_created', causedByEventId: 'pevt-1', at: '2026-01-01T00:01:00.000Z', prdSlug: '814-foo' },
      ],
    },
  });

  const routed = await appendResponseEventIfKnown(cwd, 'psess-1', 'PRD 814-foo finished: completed.');
  expect(routed).toBe(true);

  const onDisk = JSON.parse(await fsp.readFile(promptSessionActiveIndexPath(cwd), 'utf8'));
  const events = onDisk.events['psess-1'];
  expect(events).toHaveLength(3);
  expect(events[2].kind).toBe('response');
  expect(events[2].causedByEventId).toBe('pevt-2');
  expect(events[2].text).toBe('PRD 814-foo finished: completed.');
});

test('two different PromptSessions in the same cwd each get their own non-interleaved event appended', async () => {
  await writeIndex({
    sessions: {
      'psess-a': { id: 'psess-a', cwd, status: 'active' },
      'psess-b': { id: 'psess-b', cwd, status: 'active' },
    },
    events: {
      'psess-a': [{ id: 'pevt-a1', promptSessionId: 'psess-a', kind: 'prompt', causedByEventId: null, at: '2026-01-01T00:00:00.000Z' }],
      'psess-b': [{ id: 'pevt-b1', promptSessionId: 'psess-b', kind: 'prompt', causedByEventId: null, at: '2026-01-01T00:00:00.000Z' }],
    },
  });

  const [routedA, routedB] = await Promise.all([
    appendResponseEventIfKnown(cwd, 'psess-a', 'PRD A finished'),
    appendResponseEventIfKnown(cwd, 'psess-b', 'PRD B finished'),
  ]);
  expect(routedA).toBe(true);
  expect(routedB).toBe(true);

  const onDisk = JSON.parse(await fsp.readFile(promptSessionActiveIndexPath(cwd), 'utf8'));
  expect(onDisk.events['psess-a']).toHaveLength(2);
  expect(onDisk.events['psess-b']).toHaveLength(2);
  expect(onDisk.events['psess-a'][1].text).toBe('PRD A finished');
  expect(onDisk.events['psess-a'][1].causedByEventId).toBe('pevt-a1');
  expect(onDisk.events['psess-b'][1].text).toBe('PRD B finished');
  expect(onDisk.events['psess-b'][1].causedByEventId).toBe('pevt-b1');
});

test('returns false (never throws) when cwd or sourcePromptId is missing', async () => {
  await expect(appendResponseEventIfKnown(null, 'psess-1', 'hi')).resolves.toBe(false);
  await expect(appendResponseEventIfKnown(cwd, null, 'hi')).resolves.toBe(false);
});

test('broadcasts EVENT_APPENDED_CHANNEL to the attached window on a successful append', async () => {
  await writeIndex({
    sessions: { 'psess-1': { id: 'psess-1', cwd, status: 'active' } },
    events: {
      'psess-1': [
        { id: 'pevt-1', promptSessionId: 'psess-1', kind: 'prompt', causedByEventId: null, at: '2026-01-01T00:00:00.000Z' },
      ],
    },
  });

  const send = vi.fn();
  const fakeWindow = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send } };
  attachWindow(fakeWindow);
  try {
    const routed = await appendResponseEventIfKnown(cwd, 'psess-1', 'PRD finished');
    expect(routed).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    const [channel, payload] = send.mock.calls[0];
    expect(channel).toBe(EVENT_APPENDED_CHANNEL);
    expect(payload.cwd).toBe(cwd);
    expect(payload.promptSessionId).toBe('psess-1');
    expect(payload.event.kind).toBe('response');
    expect(payload.event.text).toBe('PRD finished');
    expect(payload.event.causedByEventId).toBe('pevt-1');
  } finally {
    attachWindow(null);
  }
});

test('appending with { prdSlug, outcome } persists both onto the event on disk', async () => {
  await writeIndex({
    sessions: { 'psess-1': { id: 'psess-1', cwd, status: 'active' } },
    events: {
      'psess-1': [
        { id: 'pevt-1', promptSessionId: 'psess-1', kind: 'prompt', causedByEventId: null, at: '2026-01-01T00:00:00.000Z' },
      ],
    },
  });

  const routed = await appendResponseEventIfKnown(cwd, 'psess-1', 'PRD 976-foo finished: completed.', {
    prdSlug: '976-foo',
    outcome: 'completed',
  });
  expect(routed).toBe(true);

  const onDisk = JSON.parse(await fsp.readFile(promptSessionActiveIndexPath(cwd), 'utf8'));
  const event = onDisk.events['psess-1'][1];
  expect(event.prdSlug).toBe('976-foo');
  expect(event.outcome).toBe('completed');
});

// PRD 986: a scheduler check-in event is born 'unvalidated' — the stamp is
// persisted from meta, and events appended without it carry no validation
// key at all (pre-existing events keep rendering as they do today).
test('appending with { validation } persists the stamp; without it no validation key exists', async () => {
  await writeIndex({
    sessions: { 'psess-1': { id: 'psess-1', cwd, status: 'active' } },
    events: {
      'psess-1': [
        { id: 'pevt-1', promptSessionId: 'psess-1', kind: 'prompt', causedByEventId: null, at: '2026-01-01T00:00:00.000Z' },
      ],
    },
  });

  const routed = await appendResponseEventIfKnown(cwd, 'psess-1', 'PRD 986-foo finished: completed.', {
    prdSlug: '986-foo',
    outcome: 'completed',
    validation: 'unvalidated',
  });
  expect(routed).toBe(true);

  await appendResponseEventIfKnown(cwd, 'psess-1', 'plain response, no meta');

  const raw = await fsp.readFile(promptSessionActiveIndexPath(cwd), 'utf8');
  const onDisk = JSON.parse(raw);
  const [, checkin, plain] = onDisk.events['psess-1'];
  expect(checkin.validation).toBe('unvalidated');
  expect('validation' in plain).toBe(false);
});

test('appending with { agentType, digestKey } persists both; without them neither key exists', async () => {
  await writeIndex({
    sessions: { 'psess-1': { id: 'psess-1', cwd, status: 'active' } },
    events: {
      'psess-1': [
        { id: 'pevt-1', promptSessionId: 'psess-1', kind: 'prompt', causedByEventId: null, at: '2026-01-01T00:00:00.000Z' },
      ],
    },
  });

  await appendResponseEventIfKnown(cwd, 'psess-1', 'check-in', { prdSlug: '1-foo', outcome: 'completed', agentType: 'validator', digestKey: 'abcd1234abcd1234' });
  await appendResponseEventIfKnown(cwd, 'psess-1', 'plain');

  const onDisk = JSON.parse(await fsp.readFile(promptSessionActiveIndexPath(cwd), 'utf8'));
  const [, withMeta, plain] = onDisk.events['psess-1'];
  expect(withMeta.agentType).toBe('validator');
  expect(withMeta.digestKey).toBe('abcd1234abcd1234');
  expect('agentType' in plain).toBe(false);
  expect('digestKey' in plain).toBe(false);
});

test('appending without { prdSlug, outcome } persists an event with neither key set', async () => {
  await writeIndex({
    sessions: { 'psess-1': { id: 'psess-1', cwd, status: 'active' } },
    events: {
      'psess-1': [
        { id: 'pevt-1', promptSessionId: 'psess-1', kind: 'prompt', causedByEventId: null, at: '2026-01-01T00:00:00.000Z' },
      ],
    },
  });

  const routed = await appendResponseEventIfKnown(cwd, 'psess-1', 'no meta here');
  expect(routed).toBe(true);

  const raw = await fsp.readFile(promptSessionActiveIndexPath(cwd), 'utf8');
  const onDisk = JSON.parse(raw);
  const event = onDisk.events['psess-1'][1];
  expect('prdSlug' in event).toBe(false);
  expect('outcome' in event).toBe(false);
  // Also assert the raw JSON text has no undefined-valued keys serialized in.
  expect(raw).not.toMatch(/"prdSlug"/);
  expect(raw).not.toMatch(/"outcome"/);
});

// --- appendResponseEventWithReason: one test per reason, and the wrapper ---

test('appendResponseEventWithReason reports missing-args when cwd or sourcePromptId is missing', async () => {
  expect(await appendResponseEventWithReason(null, 'psess-1', 'hi')).toEqual({ ok: false, reason: 'missing-args' });
  expect(await appendResponseEventWithReason(cwd, null, 'hi')).toEqual({ ok: false, reason: 'missing-args' });
});

test('appendResponseEventWithReason reports no-index when no active-index.json exists for the cwd', async () => {
  expect(await appendResponseEventWithReason(cwd, 'psess-unknown', 'hi')).toEqual({ ok: false, reason: 'no-index' });
});

test('appendResponseEventWithReason reports no-session when sourcePromptId is not in the index', async () => {
  await writeIndex({ sessions: {}, events: {} });
  expect(await appendResponseEventWithReason(cwd, 'psess-unknown', 'hi')).toEqual({ ok: false, reason: 'no-session' });
});

test('appendResponseEventWithReason reports not-active when the session has already completed', async () => {
  await writeIndex({
    sessions: { 'psess-1': { id: 'psess-1', cwd, status: 'completed' } },
    events: { 'psess-1': [{ id: 'pevt-1', promptSessionId: 'psess-1', kind: 'prompt', causedByEventId: null, at: '2026-01-01T00:00:00.000Z' }] },
  });
  expect(await appendResponseEventWithReason(cwd, 'psess-1', 'hi')).toEqual({ ok: false, reason: 'not-active' });
});

test('appendResponseEventWithReason reports no-events when the session has no event chain to append onto', async () => {
  await writeIndex({
    sessions: { 'psess-1': { id: 'psess-1', cwd, status: 'active' } },
    events: { 'psess-1': [] },
  });
  expect(await appendResponseEventWithReason(cwd, 'psess-1', 'hi')).toEqual({ ok: false, reason: 'no-events' });
});

test('appendResponseEventWithReason reports error when the write throws', async () => {
  await writeIndex({
    sessions: { 'psess-1': { id: 'psess-1', cwd, status: 'active' } },
    events: { 'psess-1': [{ id: 'pevt-1', promptSessionId: 'psess-1', kind: 'prompt', causedByEventId: null, at: '2026-01-01T00:00:00.000Z' }] },
  });
  const spy = vi.spyOn(config, 'writeJson').mockRejectedValueOnce(new Error('disk full'));
  try {
    expect(await appendResponseEventWithReason(cwd, 'psess-1', 'hi')).toEqual({ ok: false, reason: 'error' });
  } finally {
    spy.mockRestore();
  }
});

test('appendResponseEventWithReason returns { ok: true } on success, with no reason key', async () => {
  await writeIndex({
    sessions: { 'psess-1': { id: 'psess-1', cwd, status: 'active' } },
    events: { 'psess-1': [{ id: 'pevt-1', promptSessionId: 'psess-1', kind: 'prompt', causedByEventId: null, at: '2026-01-01T00:00:00.000Z' }] },
  });
  const result = await appendResponseEventWithReason(cwd, 'psess-1', 'hi');
  expect(result).toEqual({ ok: true });
});

test('appendResponseEventIfKnown stays a plain boolean wrapper, true or false, over every reason', async () => {
  const missingArgs = await appendResponseEventIfKnown(cwd, null, 'hi');
  expect(missingArgs).toBe(false);
  expect(typeof missingArgs).toBe('boolean');

  await writeIndex({
    sessions: { 'psess-1': { id: 'psess-1', cwd, status: 'active' } },
    events: { 'psess-1': [{ id: 'pevt-1', promptSessionId: 'psess-1', kind: 'prompt', causedByEventId: null, at: '2026-01-01T00:00:00.000Z' }] },
  });
  const ok = await appendResponseEventIfKnown(cwd, 'psess-1', 'hi');
  expect(ok).toBe(true);
  expect(typeof ok).toBe('boolean');
});

test('does not throw broadcasting before a window is attached, or after it is destroyed', async () => {
  await writeIndex({
    sessions: { 'psess-1': { id: 'psess-1', cwd, status: 'active' } },
    events: {
      'psess-1': [
        { id: 'pevt-1', promptSessionId: 'psess-1', kind: 'prompt', causedByEventId: null, at: '2026-01-01T00:00:00.000Z' },
      ],
    },
  });

  attachWindow(null);
  await expect(appendResponseEventIfKnown(cwd, 'psess-1', 'no window yet')).resolves.toBe(true);

  const destroyedWindow = { isDestroyed: () => true, webContents: { isDestroyed: () => false, send: vi.fn() } };
  attachWindow(destroyedWindow);
  await expect(appendResponseEventIfKnown(cwd, 'psess-1', 'window destroyed')).resolves.toBe(true);
  expect(destroyedWindow.webContents.send).not.toHaveBeenCalled();
  attachWindow(null);
});

test('copies meta.reply (whitelisted keys only) onto the appended event', async () => {
  await writeIndex({
    sessions: { 'psess-r': { id: 'psess-r', cwd, status: 'active' } },
    events: { 'psess-r': [{ id: 'pevt-r1', promptSessionId: 'psess-r', kind: 'prompt', causedByEventId: null, at: '2026-01-01T00:00:00.000Z' }] },
  });
  const r = await appendResponseEventWithReason(cwd, 'psess-r', 'REPLY FROM ANOTHER PROJECT: …', {
    notice: 'cross-project-reply',
    reply: { fromCwd: '/p/b', fromEpicId: 'psess-y', outcome: 'done', referencePaths: ['a.md'], smuggled: 'no' },
  });
  expect(r.ok).toBe(true);
  const onDisk = JSON.parse(await fsp.readFile(promptSessionActiveIndexPath(cwd), 'utf8'));
  const ev = onDisk.events['psess-r'][1];
  expect(ev.notice).toBe('cross-project-reply');
  expect(ev.reply).toEqual({ fromCwd: '/p/b', fromEpicId: 'psess-y', outcome: 'done', referencePaths: ['a.md'] });
});

test('copies reply.heldReplyId, as a string only', async () => {
  await writeIndex({
    sessions: { 'psess-h': { id: 'psess-h', cwd, status: 'active' } },
    events: { 'psess-h': [{ id: 'pevt-h1', promptSessionId: 'psess-h', kind: 'prompt', causedByEventId: null, at: '2026-01-01T00:00:00.000Z' }] },
  });
  const reply = { fromCwd: '/p/b', fromEpicId: 'psess-y', outcome: 'done', referencePaths: [] };
  await appendResponseEventWithReason(cwd, 'psess-h', 'x', { notice: 'cross-project-reply', reply: { ...reply, heldReplyId: 'held-1' } });
  await appendResponseEventWithReason(cwd, 'psess-h', 'x', { notice: 'cross-project-reply', reply: { ...reply, heldReplyId: 7 } });
  const onDisk = JSON.parse(await fsp.readFile(promptSessionActiveIndexPath(cwd), 'utf8'));
  expect(onDisk.events['psess-h'].slice(1).map((e) => e.reply)).toEqual([{ ...reply, heldReplyId: 'held-1' }, reply]);
});

test('no reply key when meta.reply is absent', async () => {
  await writeIndex({
    sessions: { 'psess-n': { id: 'psess-n', cwd, status: 'active' } },
    events: { 'psess-n': [{ id: 'pevt-n1', promptSessionId: 'psess-n', kind: 'prompt', causedByEventId: null, at: '2026-01-01T00:00:00.000Z' }] },
  });
  await appendResponseEventWithReason(cwd, 'psess-n', 'x', { notice: 'job-not-queued' });
  const onDisk = JSON.parse(await fsp.readFile(promptSessionActiveIndexPath(cwd), 'utf8'));
  expect('reply' in onDisk.events['psess-n'][1]).toBe(false);
});

// --- verdict keys: validator / reason / missKinds (read by validationQuality.cjs) ---

async function appendAndRead(meta) {
  await writeIndex({
    sessions: { 'psess-v': { id: 'psess-v', cwd, status: 'active' } },
    events: { 'psess-v': [{ id: 'pevt-v1', promptSessionId: 'psess-v', kind: 'prompt', causedByEventId: null, at: '2026-01-01T00:00:00.000Z' }] },
  });
  expect(await appendResponseEventWithReason(cwd, 'psess-v', 'x', meta)).toEqual({ ok: true });
  const onDisk = JSON.parse(await fsp.readFile(promptSessionActiveIndexPath(cwd), 'utf8'));
  return onDisk.events['psess-v'][1];
}

function expectNoVerdictKeys(event) {
  for (const k of ['validator', 'reason', 'missKinds']) expect(k in event).toBe(false);
}

test('a refuted verdict keeps validator, reason and missKinds', async () => {
  const event = await appendAndRead({
    prdSlug: '1-foo', outcome: 'completed', validation: 'refuted',
    validator: '2-validate-foo', reason: 'ac-2 fails', missKinds: ['missing-test', 'wrong-behavior'],
  });
  expect(event).toMatchObject({
    validation: 'refuted', validator: '2-validate-foo', reason: 'ac-2 fails', missKinds: ['missing-test', 'wrong-behavior'],
  });
});

test('a verdict with an empty missKinds stores [], and an empty reason is left out', async () => {
  const event = await appendAndRead({ validation: 'verified', validator: '2-validate-foo', reason: '', missKinds: [] });
  expect(event.validator).toBe('2-validate-foo');
  expect(event.missKinds).toEqual([]);
  expect('reason' in event).toBe(false);
});

test('wrongly typed verdict keys are dropped, and missKinds keeps its string items only', async () => {
  expectNoVerdictKeys(await appendAndRead({ validation: 'refuted', validator: 7, reason: { a: 1 }, missKinds: 'missing-test' }));
  const mixed = await appendAndRead({ validation: 'refuted', missKinds: ['missing-test', 3, null, {}] });
  expect(mixed.missKinds).toEqual(['missing-test']);
});

test('a verdict without the keys, an unvalidated check-in, and an unstamped event get none of them', async () => {
  const keys = { validator: '2-validate-foo', reason: 'why', missKinds: ['missing-test'] };
  expectNoVerdictKeys(await appendAndRead({ validation: 'verified' }));
  expectNoVerdictKeys(await appendAndRead(keys));
  const checkin = await appendAndRead({ prdSlug: '1-foo', outcome: 'completed', validation: 'unvalidated', ...keys });
  expectNoVerdictKeys(checkin);
  expect(checkin).toMatchObject({ prdSlug: '1-foo', outcome: 'completed', validation: 'unvalidated' });
});

// --- closed sessions: meta.allowArchived appends to the archive file ---

const CLOSED = 'psess-closed';
const closedEvents = [{ id: 'pevt-c1', promptSessionId: CLOSED, kind: 'prompt', causedByEventId: null, at: '2026-01-01T00:00:00.000Z' }];
const closedPath = () => path.join(path.dirname(promptSessionActiveIndexPath(cwd)), `${CLOSED}.json`);
const readClosed = () => JSON.parse(fs.readFileSync(closedPath(), 'utf8'));

function closedArchive() {
  return {
    session: { id: CLOSED, cwd, status: 'completed', title: 'T' },
    events: closedEvents,
    transcriptRef: { file: 'x.jsonl.gz' },
    durableTurns: [{ role: 'user', text: 'hello' }],
    archivedAt: '2026-01-02T00:00:00.000Z',
    status: 'completed',
    cwd,
  };
}

function writeClosed(data) {
  fs.mkdirSync(path.dirname(closedPath()), { recursive: true });
  fs.writeFileSync(closedPath(), JSON.stringify(data));
}

const tombstoned = () => writeIndex({ sessions: {}, events: {}, tombstones: { [CLOSED]: '2026-01-02T00:00:00.000Z' } });
const noWait = () => { throw new Error('must not wait'); };

test('allowArchived appends to a closed session archive, broadcasts, and keeps other fields', async () => {
  await tombstoned();
  writeClosed(closedArchive());
  const send = vi.fn();
  attachWindow({ isDestroyed: () => false, webContents: { isDestroyed: () => false, send } });
  try {
    const res = await appendResponseEventWithReason(
      cwd, CLOSED, 'late', { allowArchived: true, prdSlug: '1-foo', validation: 'verified', validator: '2-v' }, { delay: noWait },
    );
    expect(res).toEqual({ ok: true, archived: true });
  } finally {
    attachWindow(null);
  }
  const after = readClosed();
  expect(after.events).toHaveLength(2);
  const event = after.events[1];
  expect(event).toMatchObject({
    kind: 'response', promptSessionId: CLOSED, causedByEventId: 'pevt-c1', text: 'late',
    prdSlug: '1-foo', validation: 'verified', validator: '2-v',
  });
  expect('allowArchived' in event).toBe(false);
  expect({ ...after, events: closedEvents }).toEqual(closedArchive());
  expect(send).toHaveBeenCalledWith(EVENT_APPENDED_CHANNEL, { cwd, promptSessionId: CLOSED, event });
});

test('allowArchived also reaches the archive when there is no active index', async () => {
  writeClosed(closedArchive());
  expect(await appendResponseEventWithReason(cwd, CLOSED, 'late', { allowArchived: true }, { delay: noWait }))
    .toEqual({ ok: true, archived: true });
  expect(readClosed().events).toHaveLength(2);
});

test('without allowArchived a closed session is still no-session and its archive is untouched', async () => {
  await tombstoned();
  writeClosed(closedArchive());
  expect(await appendResponseEventWithReason(cwd, CLOSED, 'late')).toEqual({ ok: false, reason: 'no-session' });
  expect(await appendResponseEventWithReason(cwd, CLOSED, 'late', { allowInactive: true })).toEqual({ ok: false, reason: 'no-session' });
  expect(readClosed()).toEqual(closedArchive());
});

test('two concurrent appends to a closed session are both kept', async () => {
  await tombstoned();
  writeClosed(closedArchive());
  await Promise.all(['a', 'b'].map((t) => appendResponseEventWithReason(cwd, CLOSED, t, { allowArchived: true })));
  const { events } = readClosed();
  expect(events.slice(1).map((e) => e.text).sort()).toEqual(['a', 'b']);
  expect(events[2].causedByEventId).toBe(events[1].id);
});

test('a session being closed is retried until its archive is written', async () => {
  await tombstoned();
  writeClosed({ id: CLOSED, cwd, status: 'active', archivedAt: null });
  const delay = vi.fn(async () => { if (delay.mock.calls.length === 2) writeClosed(closedArchive()); });
  expect(await appendResponseEventWithReason(cwd, CLOSED, 'late', { allowArchived: true }, { delay }))
    .toEqual({ ok: true, archived: true });
  expect(delay).toHaveBeenCalledTimes(2);
  expect(readClosed().events[1].text).toBe('late');
});

test('a session reopened during the wait gets the event on its live chain', async () => {
  await tombstoned();
  writeClosed({ id: CLOSED, cwd, status: 'active', archivedAt: null });
  const delay = () => writeIndex({ sessions: { [CLOSED]: { id: CLOSED, cwd, status: 'active' } }, events: { [CLOSED]: closedEvents } });
  expect(await appendResponseEventWithReason(cwd, CLOSED, 'late', { allowArchived: true }, { delay })).toEqual({ ok: true });
});

test.each(['active', 'completed'])('an archive that never completes (status %s) answers error after 15 tries', async (status) => {
  await tombstoned();
  writeClosed({ id: CLOSED, cwd, status, archivedAt: null });
  const delay = vi.fn(async () => {});
  expect(await appendResponseEventWithReason(cwd, CLOSED, 'late', { allowArchived: true }, { delay }))
    .toEqual({ ok: false, reason: 'error' });
  expect(delay).toHaveBeenCalledTimes(14);
  expect(delay).toHaveBeenCalledWith(1000);
});

test('allowArchived with no tombstone and no archive, or an unsafe id, is no-session without waiting', async () => {
  await writeIndex({ sessions: {}, events: {}, tombstones: { '../evil': 'x' } });
  for (const id of ['psess-unknown', '../evil']) {
    expect(await appendResponseEventWithReason(cwd, id, 'late', { allowArchived: true }, { delay: noWait }))
      .toEqual({ ok: false, reason: 'no-session' });
  }
});
