/**
 * macPermissions.test.cjs — Mac permission report and prompt request, with a fake execFile.
 * Run: timeout 120 npx vitest run src/main/lib/desktop/__tests__/macPermissions.test.cjs
 */
'use strict';

import { test, expect, describe } from 'vitest';
const { createMacPermissions, problemsFor } = require('../macPermissions.cjs');

const CLIENT = '/fx/sm client';
const RAW = { screen_recording: true, accessibility: true, post_events: true, listen_input: true };
const line = (o = {}) => `${JSON.stringify({ ...RAW, ...o })}\n`;
const GRANTED = { ok: true, screenRecording: true, accessibility: true, inputMonitoring: true };

/** Fake execFile; answers with `reply` at once, or holds callbacks in `calls` when reply is null. */
function harness(reply = { stdout: line() }) {
  const h = { calls: [], reply, t: 1000 };
  const execFile = (file, args, options, cb) => {
    h.calls.push({ file, args, options, cb });
    if (h.reply) cb(h.reply.err || null, h.reply.stdout || '', '');
  };
  h.perms = createMacPermissions({ execFile, now: () => h.t });
  return h;
}

describe('argv and options', () => {
  test('read runs doctor --json, request runs permissions --request', async () => {
    const h = harness();
    const env = { HOME: '/fx' };
    expect(await h.perms.read({ clientPath: CLIENT, env })).toEqual(GRANTED);
    expect(await h.perms.request({ clientPath: CLIENT, env })).toEqual(GRANTED);
    expect(h.calls.map((c) => [c.file, c.args])).toEqual([
      [CLIENT, ['doctor', '--json']],
      [CLIENT, ['permissions', '--request']],
    ]);
    for (const c of h.calls) {
      expect(c.options.timeout).toBe(5000);
      expect(c.options.shell).toBeFalsy();
      expect(c.options.env).toEqual(env);
    }
  });

  test('a missing env is empty, never this process env', async () => {
    const h = harness();
    await h.perms.read({ clientPath: CLIENT });
    expect(h.calls[0].options.env).toEqual({});
  });
});

describe('report', () => {
  test.each([
    ['screen_recording', { screenRecording: false }],
    ['accessibility', { accessibility: false }],
    ['post_events', { accessibility: false }],
    ['listen_input', { inputMonitoring: false }],
  ])('%s false', async (key, want) => {
    const h = harness({ stdout: line({ [key]: false }) });
    expect(await h.perms.read({ clientPath: CLIENT })).toEqual({ ...GRANTED, ...want });
  });

  test('uses the last non-empty stdout line', async () => {
    const h = harness({ stdout: `starting\n${line()}\n  \n` });
    expect(await h.perms.read({ clientPath: CLIENT })).toEqual(GRANTED);
  });

  test.each([
    ['failed run', { err: Object.assign(new Error('exit 1'), { code: 1 }), stdout: line() }],
    ['timeout', { err: Object.assign(new Error('timeout'), { killed: true, signal: 'SIGKILL' }) }],
    ['empty output', { stdout: '' }],
    ['bad JSON', { stdout: '{nope' }],
    ['JSON null', { stdout: 'null' }],
    ['missing key', { stdout: line({ post_events: undefined }) }],
    ['non-boolean key', { stdout: line({ listen_input: 'true' }) }],
  ])('%s gives ok:false for read and request', async (_name, reply) => {
    const h = harness(reply);
    expect(await h.perms.read({ clientPath: CLIENT })).toEqual({ ok: false });
    expect(await h.perms.request({ clientPath: CLIENT })).toEqual({ ok: false });
  });

  test('never throws: execFile throws, or no arguments', async () => {
    const perms = createMacPermissions({ execFile: () => { throw new Error('bad path'); } });
    expect(await perms.read({ clientPath: CLIENT })).toEqual({ ok: false });
    expect(await perms.request()).toEqual({ ok: false });
  });
});

describe('cache', () => {
  test('5 seconds, per clientPath', async () => {
    const h = harness();
    await h.perms.read({ clientPath: CLIENT });
    h.t += 4999;
    await h.perms.read({ clientPath: CLIENT });
    expect(h.calls).toHaveLength(1);
    await h.perms.read({ clientPath: '/fx/other' });
    expect(h.calls).toHaveLength(2);
    h.t += 1;
    await h.perms.read({ clientPath: CLIENT });
    expect(h.calls).toHaveLength(3);
  });

  test('parallel reads share one child', async () => {
    const h = harness(null);
    const both = [h.perms.read({ clientPath: CLIENT }), h.perms.read({ clientPath: CLIENT })];
    expect(h.calls).toHaveLength(1);
    h.calls[0].cb(null, line(), '');
    expect(await Promise.all(both)).toEqual([GRANTED, GRANTED]);
  });

  test('request clears the cache', async () => {
    const h = harness({ stdout: line({ accessibility: false }) });
    await h.perms.read({ clientPath: CLIENT });
    await h.perms.request({ clientPath: CLIENT });
    h.reply = { stdout: line() };
    expect(await h.perms.read({ clientPath: CLIENT })).toEqual(GRANTED);
    expect(h.calls).toHaveLength(3);
  });

  test('a read overtaken by a request does not refill the cache', async () => {
    const h = harness(null);
    const stale = h.perms.read({ clientPath: CLIENT });
    const asked = h.perms.request({ clientPath: CLIENT });
    h.calls[1].cb(null, line(), '');
    await asked;
    h.calls[0].cb(null, line({ accessibility: false }), '');
    await stale;
    h.reply = { stdout: line() };
    expect(await h.perms.read({ clientPath: CLIENT })).toEqual(GRANTED);
    expect(h.calls).toHaveLength(3);
  });
});

describe('problemsFor', () => {
  const NONE = { ok: true, screenRecording: false, accessibility: false, inputMonitoring: false };
  test.each([
    ['dry-run', ['screen-recording-off']],
    ['guide', ['screen-recording-off']],
    ['background', ['screen-recording-off', 'accessibility-off']],
    ['drive', ['screen-recording-off', 'accessibility-off', 'input-monitoring-off']],
  ])('%s', (mode, all) => {
    expect(problemsFor(GRANTED, mode)).toEqual([]);
    expect(problemsFor(NONE, mode)).toEqual(all);
    expect(problemsFor({ ok: false }, mode)).toEqual(['mac-permissions-unreadable']);
  });

  test('each missing permission alone, in drive', () => {
    expect(problemsFor({ ...GRANTED, screenRecording: false }, 'drive')).toEqual(['screen-recording-off']);
    expect(problemsFor({ ...GRANTED, accessibility: false }, 'drive')).toEqual(['accessibility-off']);
    expect(problemsFor({ ...GRANTED, inputMonitoring: false }, 'drive')).toEqual(['input-monitoring-off']);
  });

  test('post_events false alone gives accessibility-off', async () => {
    const h = harness({ stdout: line({ post_events: false }) });
    const report = await h.perms.read({ clientPath: CLIENT });
    expect(problemsFor(report, 'background')).toEqual(['accessibility-off']);
    expect(problemsFor(report, 'drive')).toEqual(['accessibility-off']);
    expect(problemsFor(report, 'guide')).toEqual([]);
  });
});
