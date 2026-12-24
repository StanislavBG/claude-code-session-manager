'use strict';

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { hasPendingTasks, createTurnTracker } = require('../pendingBackgroundTasks.cjs');

const sys = (subtype, extra = {}) => ({ type: 'system', subtype, ...extra });
const started = (id) => sys('task_started', { task_id: id });
const done = (id) => sys('task_notification', { task_id: id, status: 'completed' });
const changed = (...ids) => sys('background_tasks_changed', { tasks: ids.map((task_id) => ({ task_id })) });
const result = (subtype = 'success') => ({ type: 'result', subtype });
const log = (...events) => events.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n') + '\n';

describe('hasPendingTasks', () => {
  test.each([
    ['an empty log', '', false],
    ['a start with no notification', log(started('a')), true],
    ['a matched start', log(started('a'), done('a')), false],
    ['two starts, one finished', log(started('a'), started('b'), done('a')), true],
    ['a notification whose start is outside the tail', log(started('b'), done('a')), true],
    ['a non-empty last change event', log(changed('a')), true],
    ['an empty last change event', log(changed('a'), changed()), false],
    ['the observed finish order', log(changed('a'), started('a'), done('a'), changed(), result()), false],
    ['a start the change list no longer names', log(started('a'), changed()), true],
    ['a start on an unterminated last line', JSON.stringify(started('a')), true],
  ])('%s', (_name, text, want) => {
    expect(hasPendingTasks(text)).toBe(want);
  });

  test.each(['task_id', 'taskId', 'id'])('matches by %s', (key) => {
    const start = (v) => sys('task_started', { [key]: v });
    const end = (v) => sys('task_notification', { [key]: v });
    expect(hasPendingTasks(log(start('a'), start('b'), end('a')))).toBe(true);
    expect(hasPendingTasks(log(start('a'), start('b'), end('a'), end('b')))).toBe(false);
  });

  test('counts when ids are missing on either side', () => {
    const s = sys('task_started');
    const n = sys('task_notification');
    expect(hasPendingTasks(log(s, s, n))).toBe(true);
    expect(hasPendingTasks(log(s, s, n, n))).toBe(false);
    expect(hasPendingTasks(log(started('a'), n))).toBe(false);
    expect(hasPendingTasks(log(s, done('a')))).toBe(false);
  });

  test('ignores torn and foreign lines and never throws', () => {
    const foreign = ['ask_started","task_id":"x"}', '{"type":"system","subtype":"task_sta', '[scheduler] "system" note',
      'null', '"system"', '["system"]', '{"type":"system"}', '{"type":"system","subtype":"background_tasks_changed"}',
      JSON.stringify({ type: 'user', message: { content: JSON.stringify(started('x')) } })];
    expect(hasPendingTasks(log(...foreign))).toBe(false);
    expect(hasPendingTasks(log(started('a'), ...foreign))).toBe(true);
    for (const v of [null, undefined, 42, {}]) expect(hasPendingTasks(v)).toBe(false);
  });
});

describe('createTurnTracker', () => {
  let dir;
  let file;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-turn-tracker-'));
    file = path.join(dir, 'run.log');
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  test('settles only on a result with no pending task and no newer turn', () => {
    const t = createTurnTracker(file);
    expect(t.poll().settled).toBe(false); // no file yet
    const step = (...e) => { fs.appendFileSync(file, log(...e)); return t.poll(); };
    expect(step(sys('init'), started('a'))).toMatchObject({ pending: true, settled: false });
    expect(step(result('error_max_turns'))).toMatchObject({ resultSubtype: 'error_max_turns', settled: false });
    const first = step(done('a'), changed());
    expect(first.settled).toBe(true);
    const second = step(sys('init'));
    expect(second.settled).toBe(false);
    expect(second.activity).toBeGreaterThan(first.activity);
    expect(step(result())).toMatchObject({ resultSubtype: 'success', settled: true });
  });

  test('remembers a start pushed far back in the log, and joins lines split between polls', () => {
    const t = createTurnTracker(file);
    fs.writeFileSync(file, log(started('é')));
    t.poll();
    fs.appendFileSync(file, `${'x'.repeat(3 * 1024 * 1024)}\n${log(result())}`);
    expect(t.poll()).toMatchObject({ pending: true, settled: false });
    const line = Buffer.from(log(done('é')));
    const cut = line.indexOf(0xc3) + 1; // inside the two-byte character
    fs.appendFileSync(file, line.subarray(0, cut));
    expect(t.poll().pending).toBe(true);
    fs.appendFileSync(file, line.subarray(cut));
    expect(t.poll()).toMatchObject({ pending: false, settled: true });
  });

  test('finish() reads an unterminated last line', () => {
    const t = createTurnTracker(file);
    fs.writeFileSync(file, JSON.stringify(result()));
    expect(t.poll().settled).toBe(false);
    expect(t.finish()).toMatchObject({ resultSubtype: 'success', settled: true });
  });
});
