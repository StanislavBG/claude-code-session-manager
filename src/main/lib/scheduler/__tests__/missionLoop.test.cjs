'use strict';
import { describe, it, expect } from 'vitest';
const { runMissionLoop } = require('../missionLoop.cjs');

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
    expect(r).toMatchObject({ ok: true, stopReason: 'maker-failed' });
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
