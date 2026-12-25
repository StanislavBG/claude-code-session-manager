/**
 * planRecordRetention-wiring.test.cjs — runLogRetention's boot/periodic sweep prunes
 * plan-records/ per scheduler project with planRecordsDays + an epicStatus built from
 * the prompt-sessions store (active-index rows, then per-Epic archive files).
 *
 * Run: timeout 300 npx vitest run src/main/lib/scheduler/__tests__/planRecordRetention-wiring.test.cjs
 */
'use strict';

import { test, expect, beforeEach, afterEach, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const runLogRetention = require('../runLogRetention.cjs');
const queueStore = require('../queueStore.cjs');
const settings = require('../../opsRetentionSettings.cjs');

const DAY = 86400000;
let home;
let proj;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-prwire-'));
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  proj = path.join(home, 'proj');
  fs.mkdirSync(path.join(proj, 'session-manager-operations', 'prompt-sessions'), { recursive: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

function ops(...p) { return path.join(proj, 'session-manager-operations', ...p); }
function record(id) {
  fs.mkdirSync(ops('plan-records', id), { recursive: true });
  fs.writeFileSync(ops('plan-records', id, 'plan.json'), '{}');
}

test('runPlanRecordSweep passes planRecordsDays and an epicStatus function per project', () => {
  const calls = [];
  const out = runLogRetention.runPlanRecordSweep({
    cwds: ['/a', '/b', '/a'],
    readSettings: () => ({ planRecordsDays: 7 }),
    epicStatusFor: () => () => null,
    prune: (o) => { calls.push(o); return { removed: ['x'], kept: 0 }; },
  });
  expect(calls.map((c) => c.projectRoot)).toEqual(['/a', '/b']);
  for (const c of calls) {
    expect(c.days).toBe(7);
    expect(typeof c.epicStatus).toBe('function');
  }
  expect(out).toEqual({ projects: 2, removed: 2, errors: 0 });
});

test('a throwing project is non-fatal', () => {
  const out = runLogRetention.runPlanRecordSweep({
    cwds: ['/a', '/b'],
    readSettings: () => ({ planRecordsDays: 7 }),
    prune: (o) => { if (o.projectRoot === '/a') throw new Error('boom'); return { removed: [], kept: 1 }; },
    epicStatusFor: () => () => null,
  });
  expect(out).toEqual({ projects: 1, removed: 0, errors: 1 });
});

test('epicStatusFor reads active-index rows first, then per-Epic archives', () => {
  const done = new Date(Date.now() - 30 * DAY).toISOString();
  fs.writeFileSync(ops('prompt-sessions', 'active-index.json'), JSON.stringify({ sessions: { live: { id: 'live', status: 'active' } } }));
  fs.writeFileSync(ops('prompt-sessions', 'old.json'), JSON.stringify({ session: { id: 'old', status: 'completed', completedAt: done } }));
  const st = runLogRetention.epicStatusFor(proj);
  expect(st('live')).toEqual({ status: 'active', completedAt: null });
  expect(st('old')).toEqual({ status: 'completed', completedAt: done });
  expect(st('missing')).toBeNull();
});

test('runBootSweep prunes completed Epics for the projects readMergedSync swept, keeps active', () => {
  const done = new Date(Date.now() - 30 * DAY).toISOString();
  fs.writeFileSync(ops('prompt-sessions', 'active-index.json'), JSON.stringify({ sessions: { live: { id: 'live', status: 'active' } } }));
  fs.writeFileSync(ops('prompt-sessions', 'old.json'), JSON.stringify({ session: { id: 'old', status: 'completed', completedAt: done } }));
  record('live');
  record('old');
  fs.mkdirSync(path.dirname(settings.storePath()), { recursive: true });
  fs.writeFileSync(settings.storePath(), JSON.stringify({ planRecordsDays: 14 }));
  const state = { config: {}, jobs: [] };
  Object.defineProperty(state, 'sourceCwds', { value: [proj], enumerable: false });
  vi.spyOn(queueStore, 'readMergedSync').mockReturnValue(state);
  const runsDir = path.join(home, 'runs');
  const result = runLogRetention.runBootSweep({ runsDir });
  expect(result.planRecords).toEqual({ projects: 1, removed: 1, errors: 0 });
  expect(fs.existsSync(ops('plan-records', 'old'))).toBe(false);
  expect(fs.existsSync(ops('plan-records', 'live'))).toBe(true);
});

function missionSweep(stateExtra) {
  const done = new Date(Date.now() - 30 * DAY).toISOString();
  for (const id of ['old', 'busy']) {
    fs.writeFileSync(ops('prompt-sessions', `${id}.json`), JSON.stringify({ session: { id, status: 'completed', completedAt: done } }));
    fs.mkdirSync(ops('scheduler', 'missions', id, `1-${id}`), { recursive: true });
    fs.writeFileSync(ops('scheduler', 'missions', id, `1-${id}`, 'mission.json'), '{"status":"running"}');
  }
  const state = { config: {}, jobs: [], unreadableCwds: [], ...stateExtra };
  Object.defineProperty(state, 'sourceCwds', { value: [proj], enumerable: false });
  vi.spyOn(queueStore, 'readMergedSync').mockReturnValue(state);
  const result = runLogRetention.runBootSweep({ runsDir: path.join(home, 'runs') });
  return { result, left: fs.readdirSync(ops('scheduler', 'missions')).sort() };
}
const row = (status, extra) => ({ slug: '1-busy', epicId: 'busy', cwd: proj, status, mission: { text: 'x' }, ...extra });

test('runBootSweep removes an old mission folder', () => {
  const { result, left } = missionSweep({ jobs: [row('completed')] });
  expect(left).toEqual([]);
  expect(result.planRecords).toEqual({ projects: 1, removed: 0, errors: 0, missionsRemoved: 2 });
});

test.each(['pending', 'running', 'investigating'])('runBootSweep keeps the missions of an Epic with a %s mission row', (status) => {
  expect(missionSweep({ jobs: [row(status)] }).left).toEqual(['busy']);
});

test('an active row without a mission does not hold the folder; an invalid row of the Epic does', () => {
  expect(missionSweep({ jobs: [row('running', { mission: null })], invalidJobs: [{ slug: 'x', row: { epicId: 'old' } }] }).left).toEqual(['old']);
});

test('unreadable rows keep every mission folder', () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect(missionSweep({ unreadableCwds: [{ cwd: proj, file: 'q', error: 'torn' }] }).left).toEqual(['busy', 'old']);
  expect(missionSweep({ unreadablePath: '/machine.json' }).left).toEqual(['busy', 'old']);
  expect(missionSweep({ jobs: undefined }).left).toEqual(['busy', 'old']);
});

test('another project being unreadable does not hold this one', () => {
  expect(missionSweep({ unreadableCwds: [{ cwd: '/other', file: 'q', error: 'torn' }] }).left).toEqual([]);
});
