'use strict';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const missionStore = require('../missionStore.cjs');
const { readSplitRequest } = require('../missionSplit.cjs');
const { runMissionLoop, bestMissionRound } = require('../missionLoop.cjs');

const brief = { qualities: [{ id: 'a', pass: 8 }], maxRounds: 4, noGainRounds: 2 };
const scored = (total, passed = false) => ({ ok: true, scored: { scores: { a: total }, total, passed }, fixes: [] });

function setup(o = {}) {
  const env = { saved: [], records: [], pins: [], resets: [], logs: [], progress: [], compares: [], makerCalls: 0, sha: 'base', clean: true };
  const makers = o.makers || [];
  const judges = [...(o.judges || [])];
  const evidence = o.evidence || {};
  const cmps = [...(o.cmps || [])];
  let cancelAfter = o.cancelAfter ?? Infinity;
  env.opts = {
    job: { slug: 'm', epicId: 'e1' }, brief, projectCwd: '/p', evidenceDir: '', notesPath: '/notes.md',
    state: o.state ?? null,
    runMaker: async ({ round }) => {
      env.makerCalls++;
      const m = makers[round - 1] || {};
      if (m.commit !== false) env.sha = `sha${round}`;
      return { exitCode: 0, sessionId: 's1', ...(m.run || {}) };
    },
    judge: async () => judges.shift(),
    compare: async (a) => { env.compares.push(a); return cmps.shift() || { ok: false, error: 'none' }; },
    store: {
      saveNotes: (a) => env.saved.push(a),
      collectEvidence: ({ n }) => ({ files: evidence[n] === 0 ? 0 : 1 }),
      writeMission: (_c, rec) => env.records.push(JSON.parse(JSON.stringify(rec))),
    },
    git: {
      head: () => env.sha,
      resetTo: (s) => { env.resets.push(s); env.sha = s; },
      pin: (r, s) => env.pins.push([r, s]),
      isClean: () => env.clean,
    },
    isCancelled: () => (cancelAfter-- <= 0),
    onProgress: (p) => env.progress.push(p),
    log: (m) => env.logs.push(m),
  };
  return env;
}
const last = (env) => env.records.at(-1);

describe('runMissionLoop', () => {
  it('passes in round 2 and lands', async () => {
    const env = setup({ judges: [scored(5), scored(9, true)] });
    const r = await runMissionLoop(env.opts);
    expect(r).toMatchObject({ ok: true, status: 'passed', stopReason: 'passed', land: true });
    expect(r.bestRound.n).toBe(2);
    expect(env.saved).toHaveLength(2);
    expect(env.saved[0].notesFile).toBe('/notes.md');
    expect(env.progress).toHaveLength(2);
    expect(env.resets).toEqual([]);
  });

  it('best round 2 of 4 resets; every round was pinned when it was stored', async () => {
    const env = setup({ judges: [scored(4), scored(6), scored(5), scored(5)] });
    const r = await runMissionLoop(env.opts);
    expect(r).toMatchObject({ ok: true, status: 'stopped', land: true });
    expect(r.bestRound.n).toBe(2);
    expect(env.resets).toEqual(['sha2']);
    expect(env.pins.map((p) => p[0]).sort()).toEqual([1, 2, 3, 4].map((n) => `refs/sm-mission/m/round-${n}`));
  });

  it('stops on no gain', async () => {
    const env = setup({ judges: [scored(6), scored(5), scored(5), scored(5)] });
    const r = await runMissionLoop(env.opts);
    expect(r.stopReason).toBe('no-gain');
    expect(r.bestRound.n).toBe(1);
    expect(env.makerCalls).toBe(3);
  });

  it('a tie won by the newer round', async () => {
    const env = setup({ judges: [scored(6), scored(6), scored(9, true)], cmps: [{ ok: true, closer: 'new' }] });
    const r = await runMissionLoop(env.opts);
    expect(env.compares[0]).toMatchObject({ newRound: 2, bestRound: 1, order: ['new', 'best'] });
    expect(r.stopReason).toBe('passed');
    expect(last(env).rounds[1].beatsBest).toBe(true);
  });

  it('a tie lost by the newer round; order alternates', async () => {
    const env = setup({ judges: [scored(6), scored(6), scored(6), scored(1)], cmps: [{ ok: true, closer: 'best' }, { ok: true, closer: 'best' }] });
    const r = await runMissionLoop(env.opts);
    expect(env.compares.map((c) => c.order)).toEqual([['new', 'best'], ['best', 'new']]);
    expect(r.bestRound.n).toBe(1);
    expect(env.resets).toEqual(['sha1']);
  });

  it('a failed comparison is logged and keeps the earlier round best', async () => {
    const env = setup({ judges: [scored(6), scored(6), scored(1), scored(1)] });
    const r = await runMissionLoop(env.opts);
    expect(env.logs.some((l) => l.includes('comparison failed'))).toBe(true);
    expect(r.bestRound.n).toBe(1);
  });

  it('judge failure after a scored round returns the best', async () => {
    const env = setup({ judges: [scored(6), { ok: false, error: 'bad' }] });
    const r = await runMissionLoop(env.opts);
    expect(r).toMatchObject({ ok: true, stopReason: 'judge-failed', land: true });
    expect(r.bestRound.n).toBe(1);
    expect(env.resets).toEqual(['sha1']);
  });

  it('judge failure with no scored round is ok:false', async () => {
    const env = setup({ judges: [{ ok: false, error: 'bad' }] });
    const r = await runMissionLoop(env.opts);
    expect(r).toMatchObject({ ok: false, land: false });
    expect(r.error).toBe('bad');
  });

  it('rounds used up with no scored round: the error names the mission loop', async () => {
    const env = setup({ evidence: { 1: 0 } });
    env.opts.brief = { ...brief, maxRounds: 1 };
    const r = await runMissionLoop(env.opts);
    expect(r).toMatchObject({ ok: false, status: 'failed', error: 'mission loop ended with no scored round (max-rounds)' });
  });

  it('a rate limited judge keeps the round and is judged first next dispatch', async () => {
    const env = setup({ judges: [{ ok: false, retryLater: true, error: 'limit' }] });
    const r = await runMissionLoop(env.opts);
    expect(r).toMatchObject({ ok: false, status: 'running', land: false });
    const rec = last(env);
    expect(rec.status).toBe('running');
    expect(rec.rounds[0]).toMatchObject({ n: 1, status: 'judge-pending', sha: 'sha1' });

    const env2 = setup({ state: rec, judges: [scored(9, true)] });
    const r2 = await runMissionLoop(env2.opts);
    expect(env2.makerCalls).toBe(0);
    expect(r2).toMatchObject({ ok: true, status: 'passed', land: true });
  });

  it('no evidence twice stops; once continues', async () => {
    const env = setup({ judges: [scored(9, true)], evidence: { 1: 0 } });
    expect((await runMissionLoop(env.opts)).stopReason).toBe('passed');
    const env2 = setup({ evidence: { 1: 0, 2: 0 } });
    const r = await runMissionLoop(env2.opts);
    expect(r).toMatchObject({ ok: false, stopReason: 'no-evidence', land: false });
    expect(env2.makerCalls).toBe(2);
    const env3 = setup({ makers: [{ commit: false }, { commit: false }] });
    expect((await runMissionLoop(env3.opts)).stopReason).toBe('no-evidence');
  });

  it('a cancel during judging leaves the round judge-pending, whatever the judge answered', async () => {
    for (const answer of [scored(9, true), { ok: false, error: 'exit 1' }, { ok: false, retryLater: true }]) {
      const env = setup({ judges: [answer], cancelAfter: 2 });
      const r = await runMissionLoop(env.opts);
      expect(r).toMatchObject({ ok: false, status: 'running', stopReason: 'cancelled', land: false });
      expect(last(env)).toMatchObject({ status: 'running', bestRound: null, rounds: [{ n: 1, status: 'judge-pending' }] });
      expect(last(env).rounds[0].scores).toBeUndefined();
    }
  });

  it('a cancelled comparison leaves the newer round judge-pending', async () => {
    const env = setup({ judges: [scored(6), scored(6)], cmps: [{ ok: false, cancelled: true, error: 'cancelled' }] });
    const r = await runMissionLoop(env.opts);
    expect(r).toMatchObject({ stopReason: 'cancelled', land: false });
    expect(r.bestRound.n).toBe(1);
    expect(last(env).rounds.map((x) => x.status)).toEqual(['scored', 'judge-pending']);
  });

  it('cancel between rounds keeps the record running', async () => {
    const env = setup({ judges: [scored(4), scored(5)], cancelAfter: 1 });
    const r = await runMissionLoop(env.opts);
    expect(r).toMatchObject({ ok: false, status: 'running', stopReason: 'cancelled', land: false });
    expect(env.makerCalls).toBe(1);
    expect(last(env).status).toBe('running');
  });

  it('a rate limited maker leaves the record resumable', async () => {
    const env = setup({ judges: [scored(4)], makers: [{}, { run: { rateLimited: true, exitCode: 1 } }] });
    const r = await runMissionLoop(env.opts);
    expect(r).toMatchObject({ ok: false, status: 'running', stopReason: 'rate-limited', land: false });
    expect(last(env).status).toBe('running');
    expect(last(env).rounds).toHaveLength(1);
  });

  it('a failed maker stops with the best round', async () => {
    const env = setup({ judges: [scored(4)], makers: [{}, { run: { exitCode: 2 } }] });
    const r = await runMissionLoop(env.opts);
    expect(r).toMatchObject({ ok: true, status: 'stopped', stopReason: 'maker-failed', land: true });
    expect(r.bestRound.n).toBe(1);
    expect(r.makerStopped).toBe(undefined);
    expect(last(env)).toMatchObject({ status: 'stopped', stopReason: 'maker-failed', bestRound: 1 });
  });

  it.each([
    ['the time limit', { exitCode: 143, killedByWatchdog: 'budget', budgetKillReason: 'wall-clock budget exceeded: ran 90m' }, 'maker run failed: exit 143'],
    ['the memory cap', { exitCode: 137, error: 'job hit its memory cap', memoryCapReason: 'job hit its memory cap' }, 'maker run failed: job hit its memory cap'],
    ['a crash', { exitCode: 2 }, 'maker run failed: exit 2'],
  ])('a first maker ended by %s pauses the mission, and the next dispatch starts a maker', async (_name, run, error) => {
    const env = setup({ makers: [{ run }] });
    const r = await runMissionLoop(env.opts);
    expect(r).toMatchObject({ ok: false, status: 'running', stopReason: 'maker-failed', bestRound: null, land: false, error });
    const { error: _error, ...stop } = run;
    expect(r.makerStopped).toEqual(stop);
    expect(last(env)).toMatchObject({ status: 'running', stopReason: 'maker-failed', rounds: [] });

    const env2 = setup({ state: last(env), judges: [scored(9, true)] });
    expect(await runMissionLoop(env2.opts)).toMatchObject({ ok: true, status: 'passed' });
    expect(env2.makerCalls).toBe(1);
  });

  it('a failed maker after an unscored round pauses too, and the round stays counted', async () => {
    const env = setup({ evidence: { 1: 0 }, makers: [{}, { run: { exitCode: 2 } }] });
    expect(await runMissionLoop(env.opts)).toMatchObject({ ok: false, status: 'running', stopReason: 'maker-failed' });
    expect(last(env)).toMatchObject({ status: 'running', rounds: [{ n: 1, status: 'no-evidence' }] });
  });

  it.each([
    ['a network error', { exitCode: 1, networkError: true }, { networkError: true }],
    ['an outside SIGTERM', { exitCode: 143 }, { networkError: false, exitCode: 143 }],
    ['an outside SIGKILL', { exitCode: 137, error: 'out of memory' }, { networkError: false, exitCode: 137 }],
  ])('a maker ended by %s pauses the mission, and the next dispatch goes on', async (_name, run, interrupted) => {
    const env = setup({ judges: [scored(4)], makers: [{}, { run }] });
    env.opts.isTransientKill = () => true;
    const r = await runMissionLoop(env.opts);
    expect(r).toMatchObject({ ok: false, status: 'running', stopReason: 'interrupted', land: false, interrupted });
    expect(last(env)).toMatchObject({ status: 'running', stopReason: 'interrupted', sessionId: 's1' });
    expect(last(env).rounds.map((x) => x.n)).toEqual([1]);
    expect(env.resets).toEqual([]);

    const env2 = setup({ state: last(env), judges: [scored(9, true)] });
    expect(await runMissionLoop(env2.opts)).toMatchObject({ ok: true, status: 'passed' });
    expect(env2.makerCalls).toBe(1);
    expect(last(env2).rounds.map((x) => x.n)).toEqual([1, 2]);
  });

  it('a kill the retry rule does not call transient, or an ordinary failure, still ends the mission', async () => {
    for (const exitCode of [143, 137, 2]) {
      const env = setup({ judges: [scored(4)], makers: [{}, { run: { exitCode } }] });
      // Only a kill is asked about: an ordinary exit code is never a pause.
      env.opts.isTransientKill = () => exitCode === 2;
      expect(await runMissionLoop(env.opts)).toMatchObject({ ok: true, status: 'stopped', stopReason: 'maker-failed' });
    }
  });

  it('a judge ended by a network error keeps its round, judged first next dispatch', async () => {
    const env = setup({ judges: [scored(4), { ok: false, networkError: true, error: 'ENOTFOUND' }] });
    const r = await runMissionLoop(env.opts);
    expect(r).toMatchObject({ ok: false, status: 'running', stopReason: 'interrupted', land: false, interrupted: { networkError: true }, error: 'ENOTFOUND' });
    expect(last(env)).toMatchObject({ status: 'running', stopReason: 'interrupted', rounds: [{ n: 1, status: 'scored' }, { n: 2, status: 'judge-pending' }] });

    const env2 = setup({ state: last(env), judges: [scored(9, true)] });
    expect(await runMissionLoop(env2.opts)).toMatchObject({ ok: true, status: 'passed' });
    expect(env2.makerCalls).toBe(0);
  });

  describe('a comparison ended by a network error', () => {
    const down = { ok: false, networkError: true, error: 'ENOTFOUND' };
    /** Rounds 6, 5, 6: were the tie of round 3 counted as lost, no-gain would end the mission here. */
    const paused = async () => {
      const env = setup({ judges: [scored(6), scored(5), scored(6)], cmps: [down] });
      const r = await runMissionLoop(env.opts);
      return { env, r, rec: last(env) };
    };

    it('pauses the mission and keeps the scores', async () => {
      const { env, r, rec } = await paused();
      expect(r).toMatchObject({ ok: false, status: 'running', stopReason: 'interrupted', land: false, interrupted: { networkError: true }, error: 'ENOTFOUND' });
      expect(rec).toMatchObject({ status: 'running', stopReason: 'interrupted', bestRound: 1 });
      expect(rec.rounds[2]).toMatchObject({ n: 3, status: 'scored', total: 6, scores: { a: 6 } });
      expect(rec.rounds[2].beatsBest).toBeUndefined();
      expect(env.makerCalls).toBe(3);
      expect(env.resets).toEqual([]);
    });

    it('is made first on the next dispatch; a win lets the mission go on', async () => {
      const { rec } = await paused();
      const env = setup({ state: rec, judges: [scored(9, true)], cmps: [{ ok: true, closer: 'new' }] });
      const { compare, runMaker } = env.opts;
      const steps = [];
      env.opts.compare = (a) => { steps.push('compare'); return compare(a); };
      env.opts.runMaker = (a) => { steps.push('make'); return runMaker(a); };
      expect(await runMissionLoop(env.opts)).toMatchObject({ ok: true, status: 'passed' });
      expect(steps).toEqual(['compare', 'make']);
      expect(env.compares[0]).toMatchObject({ newRound: 3, bestRound: 1, order: ['new', 'best'] });
      expect(last(env).rounds[2].beatsBest).toBe(true);
    });

    it('a loss, or another failure, then counts for the no-gain rule with no maker run', async () => {
      for (const cmp of [{ ok: true, closer: 'best' }, { ok: false, error: 'bad' }]) {
        const { rec } = await paused();
        const env = setup({ state: rec, cmps: [cmp] });
        env.sha = 'sha3';
        expect(await runMissionLoop(env.opts)).toMatchObject({ ok: true, stopReason: 'no-gain', bestRound: { n: 1 } });
        expect(env.makerCalls).toBe(0);
        expect(env.resets).toEqual(['sha1']);
      }
    });

    it('pauses again while the network is down, and a cancel keeps it owed', async () => {
      for (const [cmp, stopReason] of [[down, 'interrupted'], [{ ok: false, cancelled: true }, 'cancelled']]) {
        const { rec } = await paused();
        const env = setup({ state: rec, cmps: [cmp] });
        expect(await runMissionLoop(env.opts)).toMatchObject({ status: 'running', stopReason });
        expect(env.makerCalls).toBe(0);
        expect(last(env).rounds).toEqual(rec.rounds);
      }
    });

    it('a comparison that failed for another reason is not tried again', async () => {
      const env = setup({ judges: [scored(6), scored(6)], makers: [{}, {}, { run: { rateLimited: true, exitCode: 1 } }] });
      expect(await runMissionLoop(env.opts)).toMatchObject({ stopReason: 'rate-limited' });
      expect(env.compares).toHaveLength(1);
      const env2 = setup({ state: last(env), judges: [scored(9, true)] });
      expect(await runMissionLoop(env2.opts)).toMatchObject({ status: 'passed' });
      expect(env2.compares).toEqual([]);
    });
  });

  it('a dirty tree at reset is not reset', async () => {
    const env = setup({ judges: [scored(6), scored(5), scored(5)] });
    env.clean = false;
    const r = await runMissionLoop(env.opts);
    expect(r.ok).toBe(false);
    expect(r.land).toBe(false);
    expect(r.error).toMatch(/uncommitted/);
    expect(env.resets).toEqual([]);
    expect(env.logs.length).toBeGreaterThan(0);
  });

  it('restart after round 2 starts round 3', async () => {
    const state = { slug: 'm', epicId: 'e1', status: 'running', rounds: [
      { n: 1, status: 'scored', sha: 'sha1', scores: { a: 4 }, total: 4, passed: false },
      { n: 2, status: 'scored', sha: 'sha2', scores: { a: 5 }, total: 5, passed: false }] };
    const env = setup({ state, judges: [scored(9, true)] });
    env.sha = 'sha2';
    const r = await runMissionLoop(env.opts);
    expect(env.makerCalls).toBe(1);
    expect(last(env).rounds.map((x) => x.n)).toEqual([1, 2, 3]);
    expect(r.status).toBe('passed');
  });

  it('restart after a stored passing round runs no maker', async () => {
    const state = { slug: 'm', epicId: 'e1', status: 'running', rounds: [
      { n: 1, status: 'scored', sha: 'sha1', scores: { a: 9 }, total: 9, passed: true }] };
    const env = setup({ state });
    env.sha = 'sha1';
    const r = await runMissionLoop(env.opts);
    expect(env.makerCalls).toBe(0);
    expect(r).toMatchObject({ ok: true, status: 'passed', land: true });
  });

  it('pins a round before its record is written, also one without evidence', async () => {
    const env = setup({ judges: [scored(9, true)], evidence: { 1: 0 } });
    const order = [];
    env.opts.git.pin = (r) => order.push(r);
    const write = env.opts.store.writeMission;
    env.opts.store.writeMission = (c, rec) => { order.push(`${rec.rounds.length} stored`); write(c, rec); };
    await runMissionLoop({ ...env.opts, runId: 'run-7' });
    expect(order.slice(0, 4)).toEqual(['refs/sm-mission/m/round-1', '1 stored', 'refs/sm-mission/m/round-2', '2 stored']);
    expect(last(env).rounds.map((r) => r.runId)).toEqual(['run-7', 'run-7']);
  });

  it('a maker that never started uses no round; the note and session stay in the record', async () => {
    const state = { sessionId: 's0', note: 'started over', rounds: [{ n: 1, status: 'scored', sha: 'sha1', scores: { a: 4 }, total: 4, passed: false }] };
    const env = setup({ state, makers: [{}, { commit: false, run: { exitCode: 1, notStarted: true, sessionId: 's0' } }] });
    const r = await runMissionLoop(env.opts);
    expect(r).toMatchObject({ ok: false, status: 'running', stopReason: 'not-started', land: false });
    expect(last(env)).toMatchObject({ status: 'running', sessionId: 's0', note: 'started over' });
    expect(last(env).rounds).toHaveLength(1);
  });

  it('a round whose commit is missing counts, but is never the best', async () => {
    const state = { rounds: [
      { n: 1, status: 'scored', sha: 'sha1', scores: { a: 4 }, total: 4, passed: false },
      { n: 2, status: 'commit-missing', sha: 'sha2', scores: { a: 7 }, total: 7, passed: false },
      { n: 3, status: 'scored', sha: 'sha3', scores: { a: 5 }, total: 5, passed: false }] };
    const env = setup({ state, judges: [scored(4)] });
    const r = await runMissionLoop(env.opts);
    expect(env.makerCalls).toBe(1);
    expect(r).toMatchObject({ ok: true, stopReason: 'max-rounds' });
    expect(r.bestRound.n).toBe(3);
  });
});

describe('splits', () => {
  const request = { children: [{ slug: 'tree' }] };
  const created = (parentRounds) => ({ ok: true, requestHash: 'h', slugs: ['m-tree'], children: [{ slug: 'm-tree', title: 'Tree' }], parentRounds });
  /** `asks` = { round: what take() returns }, `answers` = what apply() returns in turn. */
  function splitting(o) {
    const env = setup(o);
    const answers = [...(o.answers || [])];
    Object.assign(env, { applied: [], made: [], steps: [] });
    const make = env.opts.runMaker;
    env.opts.runMaker = (a) => { env.made.push(a); env.steps.push('make'); return make(a); };
    env.opts.split = {
      clear: () => { env.steps.push('clear'); },
      take: () => { env.steps.push('take'); return o.asks?.[env.made.at(-1).round] ?? null; },
      apply: async (a) => {
        env.applied.push(a);
        const res = answers.shift();
        if (res instanceof Error) throw res;
        return res;
      },
    };
    return env;
  }
  /** The record as the scheduler hands it back once the children have ended. */
  const woken = (env) => {
    const rec = last(env);
    return { ...rec, forkSha: 'merged', waits: rec.waits.map((w) => ({ ...w, state: 'done' })) };
  };
  const old = (n, total, more = {}) => ({ n, status: 'scored', sha: `sha${n}`, scores: { a: total }, total, passed: false, forkSha: 'base', ...more });

  it('an allowed split ends the dispatch as waiting, with the round stored and pinned and nothing to land', async () => {
    const env = splitting({ state: { forkSha: 'base', rounds: [] }, judges: [scored(5)], asks: { 1: { request } }, answers: [created(2)] });
    const r = await runMissionLoop(env.opts);
    expect(r).toMatchObject({ ok: false, status: 'waiting', land: false, bestRound: { n: 1 } });
    expect(env.applied).toMatchObject([{ n: 1, request, roundLimit: 4, rounds: [{ n: 1, status: 'scored' }] }]);
    expect(env.pins).toEqual([['refs/sm-mission/m/round-1', 'sha1']]);
    expect(env.resets).toEqual([]);
    expect(last(env)).toMatchObject({
      status: 'running', roundLimit: 3, pendingSplit: null, rounds: [{ n: 1, forkSha: 'base' }],
      waits: [{ state: 'waiting', afterRound: 1, requestHash: 'h', slugs: ['m-tree'], linked: false }],
    });
  });

  it('a split after a stalled round: a round still runs after the wake, then the new limit ends it', async () => {
    const env = splitting({ judges: [scored(6), scored(5), scored(5)], asks: { 3: { request } }, answers: [created(1)] });
    expect((await runMissionLoop(env.opts)).status).toBe('waiting');
    const env2 = splitting({ state: woken(env), judges: [scored(4)] });
    const r = await runMissionLoop(env2.opts);
    expect(env2.made.map((m) => [m.round, m.roundLimit])).toEqual([[4, 4]]);
    // Round 1 scored higher, but on a tree without the children's work.
    expect(r).toMatchObject({ ok: true, stopReason: 'max-rounds', bestRound: { n: 4, forkSha: 'merged' } });
  });

  it('no gain and ties count only the rounds after the split', async () => {
    const state = { roundLimit: 7, rounds: [old(1, 6), old(2, 5), old(3, 5)], waits: [{ state: 'done', afterRound: 3, slugs: [] }] };
    const env = splitting({ state, judges: [scored(6), scored(5), scored(5)] });
    const r = await runMissionLoop(env.opts);
    expect(env.compares).toEqual([]);
    expect(r).toMatchObject({ stopReason: 'no-gain', bestRound: { n: 4 } });
  });

  it('the best round falls back to before the split only when none was scored after it', () => {
    const waits = [{ afterRound: 1 }, { afterRound: 2 }];
    const lost = { n: 3, status: 'no-evidence', sha: null };
    expect(bestMissionRound([old(1, 9), old(2, 4), lost], waits).n).toBe(2);
    expect(bestMissionRound([old(1, 9), old(2, 4), old(3, 1)], waits).n).toBe(3);
    expect(bestMissionRound([old(1, 9), { ...lost, n: 2 }, lost], waits).n).toBe(1);
    expect(bestMissionRound([old(1, 9), old(2, 4)], []).n).toBe(1);
  });

  it.each([
    ['refused', { request }, [{ ok: false, reason: 'too many' }], 1],
    ['unreadable', { error: 'too many' }, [], 0],
  ])('a %s split costs no round and its reason reaches the next maker once', async (_n, ask, answers, applied) => {
    const env = splitting({ judges: [scored(4), scored(5), scored(9, true)], asks: { 1: ask }, answers });
    expect((await runMissionLoop(env.opts)).status).toBe('passed');
    expect(env.applied).toHaveLength(applied);
    expect(env.made.map((m) => [m.splitNote, m.roundLimit])).toEqual([[null, 4], ['too many', 4], [null, 4]]);
    // The file is deleted before every round and read after it.
    expect(env.steps.slice(0, 6)).toEqual(['clear', 'make', 'take', 'clear', 'make', 'take']);
  });

  it.each([
    ['passing', { judges: [scored(9, true)], asks: { 1: { request } } }, 'passed'],
    ['judge-failed', { judges: [{ ok: false, error: 'bad' }], asks: { 1: { request } } }, 'judge-failed'],
    ['last', { judges: [scored(1), scored(2), scored(3), scored(4)], asks: { 4: { request } } }, 'max-rounds'],
  ])('a split of a %s round is ignored', async (_n, o, stopReason) => {
    const env = splitting(o);
    expect((await runMissionLoop(env.opts)).stopReason).toBe(stopReason);
    expect(env.applied).toEqual([]);
  });

  it('a split of a no-evidence round is allowed, also after a second one in a row', async () => {
    const env = splitting({ evidence: { 1: 0, 2: 0 }, asks: { 2: { request } }, answers: [created(1)] });
    expect((await runMissionLoop(env.opts)).status).toBe('waiting');
    expect(last(env)).toMatchObject({ roundLimit: 3, rounds: [{ n: 1 }, { n: 2, status: 'no-evidence' }] });
  });

  it('a rate limited judge keeps the request; it is applied after the judging, with no maker run', async () => {
    const env = splitting({ judges: [{ ok: false, retryLater: true, error: 'limit' }], asks: { 1: { request } } });
    await runMissionLoop(env.opts);
    expect(env.applied).toEqual([]);
    expect(last(env).pendingSplit).toEqual({ n: 1, request });
    const env2 = splitting({ state: last(env), judges: [scored(5)], answers: [created(2)] });
    expect((await runMissionLoop(env2.opts)).status).toBe('waiting');
    expect(env2.made).toEqual([]);
    expect(env2.applied).toMatchObject([{ n: 1, rounds: [{ status: 'scored' }] }]);
  });

  it('an unsettled split is asked again on the next dispatch, before any maker run', async () => {
    const env = splitting({ judges: [scored(5)], asks: { 1: { request } }, answers: [new Error('disk full')] });
    const r = await runMissionLoop(env.opts);
    expect(r).toMatchObject({ ok: false, status: 'running', stopReason: 'split-unfinished', land: false });
    expect(r.error).toContain('disk full');
    const env2 = splitting({ state: last(env), answers: [created(2)] });
    expect((await runMissionLoop(env2.opts)).status).toBe('waiting');
    expect(env2.made).toEqual([]);
  });
});

describe('files the maker writes', () => {
  it('logs why notes were not saved, or that they were cut; a missing file is silent', async () => {
    const answers = [{ saved: false, reason: 'symlink' }, { saved: true, cutFrom: 70_000 }, { saved: false }];
    const env = setup({ judges: [scored(1), scored(2), scored(9, true)] });
    env.opts.store.saveNotes = () => answers.shift();
    await runMissionLoop(env.opts);
    const logs = env.logs.filter((l) => l.includes('notes'));
    expect(logs).toHaveLength(2);
    expect(logs[0]).toMatch(/round 1 .*not saved: symlink/);
    expect(logs[1]).toMatch(/round 2 .*70000/);
  });

  it('logs how many evidence files were skipped and why', async () => {
    const env = setup({ judges: [scored(9, true)] });
    env.opts.store.collectEvidence = () => ({
      files: 1, skipped: [{ path: 'a', reason: 'symlink' }, { path: 'b', reason: 'file cap reached (200)' }, { path: 'c', reason: 'symlink' }],
    });
    await runMissionLoop(env.opts);
    expect(env.logs).toContain('round 1: 3 evidence file(s) skipped: 2 × symlink; 1 × file cap reached (200)');
  });

  describe('with a real folder', () => {
    let tmp; let files; let outside; let env;
    const names = () => fs.readdirSync(outside, { recursive: true }).sort();
    const link = () => { fs.rmSync(files, { recursive: true, force: true }); fs.symlinkSync(outside, files); };

    beforeEach(() => {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mloop-'));
      const cwd = path.join(tmp, 'project');
      const top = path.join(tmp, 'wt');
      files = path.join(top, '.sm-mission');
      outside = path.join(tmp, 'outside');
      fs.mkdirSync(cwd);
      fs.mkdirSync(top);
      fs.mkdirSync(path.join(outside, 'evidence'), { recursive: true });
      fs.writeFileSync(path.join(outside, 'split.json'), '{"children":[]}');
      fs.writeFileSync(path.join(outside, 'notes.md'), 'secret');
      fs.writeFileSync(path.join(outside, 'evidence', 'x'), 'secret');
      env = setup({ judges: [scored(9, true)] });
      env.asked = [];
      const clear = () => { missionStore.openMissionFolder(files); fs.rmSync(path.join(files, 'split.json'), { force: true }); };
      Object.assign(env.opts, {
        projectCwd: cwd, store: missionStore, missionFolder: files,
        evidenceDir: path.join(files, 'evidence'), notesPath: path.join(files, 'notes.md'),
        split: { clear, take: () => { const r = readSplitRequest(top); clear(); env.asked.push(r); return r; }, apply: async () => { throw new Error('not expected'); } },
      });
    });
    afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const untouched = () => {
      expect(names()).toEqual(['evidence', path.join('evidence', 'x'), 'notes.md', 'split.json']);
      expect(fs.lstatSync(files).isDirectory()).toBe(true);
      const record = missionStore.missionDir(env.opts.projectCwd, 'e1', 'm');
      const texts = fs.readdirSync(record, { recursive: true }).map((f) => path.join(record, f))
        .filter((f) => fs.statSync(f).isFile()).map((f) => fs.readFileSync(f, 'utf8'));
      expect(texts.join()).not.toContain('secret');
    };

    it('a link that is there before the round is replaced before anything is cleared', async () => {
      link();
      env.opts.runMaker = async () => { fs.writeFileSync(path.join(files, 'evidence', 'shot'), 'ok'); env.sha = 'sha1'; return { exitCode: 0 }; };
      expect((await runMissionLoop(env.opts)).status).toBe('passed');
      untouched();
      expect(env.logs.some((l) => /\.sm-mission was a symlink/.test(l))).toBe(true);
    });

    it('a link the maker leaves is not read, and the round has no evidence', async () => {
      env.opts.runMaker = async ({ round }) => { link(); env.sha = `sha${round}`; return { exitCode: 0 }; };
      expect((await runMissionLoop(env.opts)).stopReason).toBe('no-evidence');
      untouched();
      expect(env.asked).toEqual([null, null]);
    });

    it('a folder that cannot be made refuses the round with the reason', async () => {
      env.opts.missionFolder = path.join(tmp, 'gone', '.sm-mission');
      const r = await runMissionLoop(env.opts);
      expect(env.makerCalls).toBe(0);
      expect(r).toMatchObject({ ok: false, land: false });
      expect(r.error).toMatch(/round 1 refused.*ENOENT/);
    });
  });
});
