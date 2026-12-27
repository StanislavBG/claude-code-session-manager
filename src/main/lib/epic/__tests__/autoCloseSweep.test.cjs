import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { runAutoCloseSweep, defaultReaders, _resetForTests } = require('../autoCloseSweep.cjs');
const { appendEpicEvent } = require('../epicEventLog.cjs');

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const A = '/projects/a';
const B = '/projects/b';
const at = (ms) => new Date(ms).toISOString();

const done = (cwd, epicId, slug) => ({ slug, cwd, epicId, status: 'completed', dependsOn: [] });
const held = (cwd, epicId, slug, over = {}) => ({
  slug, cwd, epicId, status: 'pending', agentType: 'validator', dependsOn: [], preflightHold: { since: at(NOW - HOUR) }, ...over,
});
const session = (cwd, id, over = {}) => ({ id, cwd, status: 'active', claudeSessionId: `sid-${id}`, ...over });
const verified = () => ({ state: 'verified', blocked: null, refuted: [], unvalidated: [] });

/** One world: `sessions`/`events` keyed by epic id, readers that allow a close. */
function world({ jobs, sessions, events = {}, readers = {}, ...over }) {
  const sent = [];
  const logs = [];
  const recordJobs = [];
  const indexReads = [];
  const deps = {
    loadJobs: () => jobs,
    sendToRenderer: (channel, payload) => { sent.push({ channel, payload }); },
    isTabBusy: () => false,
    now: () => NOW,
    env: {},
    log: (msg) => logs.push(msg),
    ...over,
    readers: {
      index: (cwd) => {
        indexReads.push(cwd);
        return { sessions: Object.fromEntries(sessions.filter((s) => s.cwd === cwd).map((s) => [s.id, s])), events };
      },
      record: (cwd, { id, listJobs }) => { recordJobs.push({ cwd, id, slugs: listJobs().map((j) => j.slug) }); return verified(); },
      links: () => [],
      awaitingInput: () => new Set(),
      openNotes: () => 0,
      reportsInFlight: () => 0,
      waitingScripts: () => 0,
      transcriptMtime: () => NOW - HOUR,
      statusChanges: () => [],
      worktreeClean: () => true,
      ...readers,
    },
  };
  return { deps, sent, logs, recordJobs, indexReads, ids: () => sent.map((s) => s.payload.epicId) };
}

const one = (over = {}) => world({
  jobs: [done(A, 'e1', '01-work'), held(A, 'e1', '02-validate-live')],
  sessions: [session(A, 'e1')],
  ...over,
});

beforeEach(() => _resetForTests());

describe('runAutoCloseSweep', () => {
  it('asks the window to complete each session with only waits left, in two projects', async () => {
    const w = world({
      jobs: [
        done(A, 'e1', '01-work'), held(A, 'e1', '02-validate-live'),
        held(B, 'e2', '02-validate-store'),
        // Other work left, and no wait at all.
        held(B, 'e3', '03-validate-x'), { slug: '04-more', cwd: B, epicId: 'e3', status: 'running' },
        done(B, 'e4', '05-work'),
      ],
      sessions: [session(A, 'e1'), session(B, 'e2'), session(B, 'e3'), session(B, 'e4')],
    });
    await runAutoCloseSweep(w.deps);
    expect(w.sent).toEqual([
      { channel: 'promptSessions:agentRequest', payload: { action: 'complete-waiting', cwd: A, epicId: 'e1', claudeSessionId: 'sid-e1', note: expect.stringContaining('02-validate-live') } },
      { channel: 'promptSessions:agentRequest', payload: { action: 'complete-waiting', cwd: B, epicId: 'e2', claudeSessionId: 'sid-e2', note: expect.stringContaining('02-validate-store') } },
    ]);
    expect(w.logs).toEqual([]);
  });

  it('reads only projects that have a waiting row, and leaves the waits out of the record', async () => {
    const w = one({ jobs: [done(A, 'e1', '01-work'), held(A, 'e1', '02-validate-live'), done(B, 'e2', '01-other')] });
    await runAutoCloseSweep(w.deps);
    expect(w.indexReads).toEqual([A]);
    expect(w.recordJobs).toEqual([{ cwd: A, id: 'e1', slugs: ['01-work', '01-other'] }]);
  });

  it.each([
    ['proposed', { sessions: [session(A, 'e1', { status: 'proposed' })] }],
    ['closed', { sessions: [] }],
    ['a busy chat', { isTabBusy: (id) => id === 'e1' }],
    ['an open question', { readers: { awaitingInput: () => new Set(['sid-e1']) } }],
    ['an open note', { readers: { openNotes: () => 1 } }],
    ['a report on its way', { readers: { reportsInFlight: () => 1 } }],
    ['a waiting script', { readers: { waitingScripts: () => 1 } }],
    ['a dirty worktree', { readers: { worktreeClean: () => false } }],
    ['no transcript', { readers: { transcriptMtime: () => null } }],
    ['no record', { readers: { record: () => null } }],
  ])('leaves the session open: %s', async (_name, over) => {
    const w = one(over);
    await runAutoCloseSweep(w.deps);
    expect(w.sent).toEqual([]);
  });

  it('passes finished work, links and waiting validators to the decision', async () => {
    const readers = { record: () => ({ ...verified(), state: 'in_review', unvalidated: ['fix'] }) };
    const checkin = { kind: 'response', prdSlug: '03-fix', validation: 'unvalidated', outcome: 'completed', at: at(NOW - 40 * HOUR) };
    const refuted = { slug: 'work', reason: 'x' };
    const blocked = { record: () => ({ state: 'blocked', blocked: { kind: 'refuted', prds: [refuted] }, refuted: [refuted], unvalidated: ['fix'] }) };
    const links = () => [{ slug: '03-fix', fixes: ['work'], dependsOn: [] }, { slug: '02-validate-live', fixes: [], dependsOn: ['03-fix'] }];

    const uncovered = one({ readers });
    await runAutoCloseSweep(uncovered.deps);
    expect(uncovered.sent).toEqual([]);

    const notFinished = one({ readers: { ...blocked, links } });
    await runAutoCloseSweep(notFinished.deps);
    expect(notFinished.sent).toEqual([]);

    const repaired = one({ readers: { ...blocked, links }, events: { e1: [checkin] } });
    await runAutoCloseSweep(repaired.deps);
    expect(repaired.ids()).toEqual(['e1']);
  });

  describe('reopen', () => {
    const notice = (t, reopenedBy) => ({ kind: 'response', notice: 'session-reopened', reopenedBy, at: at(t) });
    const digest = (t) => ({ kind: 'response', outcome: 'digest', digestKey: 'k', at: at(t) });
    const change = (t) => ({ kind: 'epic.status_changed', from: 'completed', to: 'active', time: at(t) });
    const run = async (events, changes = [], turnAt = NOW - 5 * HOUR) => {
      _resetForTests();
      const w = one({ events: { e1: events }, readers: { statusChanges: () => changes, transcriptMtime: () => turnAt } });
      await runAutoCloseSweep(w.deps);
      return w.sent.length;
    };

    it('a scheduler reopen is settled by a later digest or turn', async () => {
      expect(await run([notice(NOW - 3 * HOUR, 'scheduler')])).toBe(0);
      expect(await run([notice(NOW - 3 * HOUR, 'scheduler'), digest(NOW - 2 * HOUR)])).toBe(1);
      expect(await run([digest(NOW - 4 * HOUR), notice(NOW - 3 * HOUR, 'scheduler')])).toBe(0);
      expect(await run([notice(NOW - 3 * HOUR, 'scheduler')], [], NOW - 2 * HOUR)).toBe(1);
    });

    it('the newest reopen notice says who did it', async () => {
      const d = digest(NOW - 2 * HOUR);
      expect(await run([notice(NOW - 4 * HOUR, 'scheduler'), notice(NOW - 3 * HOUR, 'user'), d])).toBe(0);
      expect(await run([notice(NOW - 4 * HOUR, 'user'), notice(NOW - 3 * HOUR, 'scheduler'), d])).toBe(1);
    });

    it('a newer status change with no notice is a user reopen', async () => {
      const chain = [notice(NOW - 4 * HOUR, 'scheduler'), digest(NOW - 2 * HOUR)];
      expect(await run(chain, [change(NOW - 3 * HOUR)])).toBe(0);
      // The log line of the notice's own reopen may land a moment after it.
      expect(await run(chain, [change(NOW - 4 * HOUR + 200)])).toBe(1);
      expect(await run(chain, [{ ...change(NOW - 3 * HOUR), from: 'proposed' }])).toBe(1);
    });
  });

  describe('results delivered', () => {
    const checkin = (t) => ({ kind: 'response', prdSlug: '01-work', validation: 'unvalidated', outcome: 'completed', at: at(t) });
    const verdict = (t, validator) => ({ kind: 'response', prdSlug: '01-work', validation: 'verified', validator, at: at(t) });
    const run = async (chain) => {
      _resetForTests();
      const w = one({ events: { e1: chain } });
      await runAutoCloseSweep(w.deps);
      return w.sent.length;
    };

    it('undelivered results hold back the close until the digest', async () => {
      const chain = [checkin(NOW - 3 * HOUR), verdict(NOW - 2 * HOUR, 'validate-a')];
      expect(await run(chain)).toBe(0);
      expect(await run([...chain, { kind: 'response', outcome: 'digest', digestKey: 'x', at: at(NOW - HOUR) }])).toBe(1);
    });

    it('a result the owner accepted does not, but a later run of it does', async () => {
      expect(await run([checkin(NOW - 3 * HOUR), verdict(NOW - 2 * HOUR, 'owner')])).toBe(1);
      expect(await run([verdict(NOW - 3 * HOUR, 'owner'), checkin(NOW - 2 * HOUR)])).toBe(0);
    });
  });

  it('uses the newest chain event for a session on another agent CLI', async () => {
    const run = async (eventAt) => {
      _resetForTests();
      const w = one({
        sessions: [session(A, 'e1', { agentCli: 'codex' })],
        events: { e1: [{ kind: 'prompt', at: at(eventAt) }, { kind: 'response', at: at(eventAt - HOUR) }] },
        readers: { transcriptMtime: () => { throw new Error('no Claude transcript'); } },
      });
      await runAutoCloseSweep(w.deps);
      expect(w.logs).toEqual([]);
      return w.sent.length;
    };
    expect(await run(NOW - HOUR)).toBe(1);
    expect(await run(NOW - 5 * MIN)).toBe(0);
  });

  describe('limits', () => {
    it('asks again only after 6 hours, or once the session was closed and reopened', async () => {
      let now = NOW;
      let changes = [];
      const w = one({ now: () => now, readers: { transcriptMtime: () => now - HOUR, statusChanges: () => changes } });
      const pass = async (t) => { now = t; await runAutoCloseSweep(w.deps); return w.sent.length; };
      expect(await pass(NOW)).toBe(1);
      expect(await pass(NOW + 5 * HOUR)).toBe(1);
      expect(await pass(NOW + 6 * HOUR)).toBe(2);
      changes = [{ from: 'completed', to: 'active', time: at(NOW + 7 * HOUR) }];
      expect(await pass(NOW + 9 * HOUR)).toBe(3);
    });

    it('sends at most 3 requests per pass and reaches the rest next time', async () => {
      const ids = ['e1', 'e2', 'e3', 'e4', 'e5'];
      const w = world({ jobs: ids.map((id, i) => held(A, id, `0${i}-validate-${id}`)), sessions: ids.map((id) => session(A, id)) });
      await runAutoCloseSweep(w.deps);
      expect(w.sent).toHaveLength(3);
      await runAutoCloseSweep(w.deps);
      expect(w.ids().sort()).toEqual(ids);
    });

    it('does not count a request the window could not take', async () => {
      const w = one({ sendToRenderer: () => false });
      expect((await runAutoCloseSweep(w.deps)).asked).toEqual([]);
      const ok = one();
      await runAutoCloseSweep(ok.deps);
      expect(ok.sent).toHaveLength(1);
    });

    it('never runs two passes at once', async () => {
      let release;
      const w = one();
      const slow = { ...w.deps, loadJobs: () => new Promise((r) => { release = () => r(w.deps.loadJobs()); }) };
      const first = runAutoCloseSweep(slow);
      expect(await runAutoCloseSweep(w.deps)).toMatchObject({ skipped: 'running' });
      expect(w.sent).toEqual([]);
      release();
      await first;
      expect(w.sent).toHaveLength(1);
    });
  });

  it('SM_AUTO_CLOSE=0 turns it off', async () => {
    const w = one({ env: { SM_AUTO_CLOSE: '0' }, loadJobs: () => { throw new Error('must not be read'); } });
    expect(await runAutoCloseSweep(w.deps)).toMatchObject({ skipped: 'off' });
    expect(w.logs).toEqual([]);
  });

  it.each([
    [undefined, 29, 0], [undefined, 31, 1], ['90', 60, 0], ['5', 6, 1], ['junk', 29, 0], ['', 29, 0],
  ])('SM_AUTO_CLOSE_IDLE_MINUTES=%s, quiet for %i min -> %i request(s)', async (value, quiet, count) => {
    const w = one({ env: { SM_AUTO_CLOSE_IDLE_MINUTES: value }, readers: { transcriptMtime: () => NOW - quiet * MIN } });
    await runAutoCloseSweep(w.deps);
    expect(w.sent).toHaveLength(count);
  });

  it.each(['record', 'links', 'awaitingInput', 'openNotes', 'reportsInFlight', 'waitingScripts', 'transcriptMtime', 'statusChanges', 'worktreeClean'])(
    'a %s reader that throws keeps only that session open, with one log line', async (name) => {
      const w = world({
        jobs: [held(A, 'e1', '01-validate-a'), held(B, 'e2', '01-validate-b')],
        sessions: [session(A, 'e1'), session(B, 'e2')],
      });
      const good = w.deps.readers[name];
      let calls = 0;
      w.deps.readers[name] = (...args) => { calls += 1; if (calls === 1) throw new Error('boom'); return good(...args); };
      await runAutoCloseSweep(w.deps);
      expect(w.ids()).toEqual(['e2']);
      expect(w.logs).toEqual([expect.stringMatching(/e1.*boom/)]);
    });

  it('a queue that cannot be read ends the pass with one log line', async () => {
    const w = one({ loadJobs: () => { throw new Error('locked'); } });
    await expect(runAutoCloseSweep(w.deps)).resolves.toMatchObject({ asked: [] });
    expect(w.logs).toEqual([expect.stringContaining('locked')]);
  });
});

describe('defaultReaders', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-close-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('worktreeClean looks at the checkout of an active worktree only', async () => {
    const wt = (status) => ({ worktree: { dir, status } });
    expect(await defaultReaders.worktreeClean({})).toBe(true);
    expect(await defaultReaders.worktreeClean(wt('merged'))).toBe(true);
    expect(await defaultReaders.worktreeClean(wt('needs_merge_resolution'))).toBe(false);
    execFileSync('git', ['init', '-q', dir]);
    expect(await defaultReaders.worktreeClean(wt('active'))).toBe(true);
    fs.writeFileSync(path.join(dir, 'new.txt'), 'x');
    expect(await defaultReaders.worktreeClean(wt('active'))).toBe(false);
    await expect(defaultReaders.worktreeClean({ worktree: { dir: path.join(dir, 'gone'), status: 'active' } })).rejects.toThrow();
  });

  it('statusChanges reads only status changes from the event log', async () => {
    const change = { kind: 'epic.status_changed', from: 'completed', to: 'active' };
    await appendEpicEvent(dir, 'e1', change);
    await appendEpicEvent(dir, 'e1', { kind: 'human.message', text: 'hi' });
    await appendEpicEvent(dir, 'e1', change);
    const rows = await defaultReaders.statusChanges(dir, 'e1');
    expect(rows.map((r) => r.seq)).toEqual([1, 3]);
  });

  it('transcriptMtime is null without a transcript', () => {
    expect(defaultReaders.transcriptMtime(dir, session(dir, 'none'))).toBeNull();
  });
});
