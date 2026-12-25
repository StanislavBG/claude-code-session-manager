'use strict';
import { describe, it, expect } from 'vitest';
const { macroJobStatuses, HISTORY_TAIL_BYTES, REASON_MAX } = require('../macroJobStatus.cjs');

const builtins = [{ id: 'a', job: {} }, { id: 'b', job: {} }, { id: 'c' }];
const CWD = '/p';
const hist = (...rows) => rows.map((r) => JSON.stringify(r)).join('\n');

describe('macroJobStatuses', () => {
  it('maps statuses to states, exact shape, omits macros without rows or job', async () => {
    const cases = { pending: 'queued', held: 'queued', blocked: 'queued', deferred: 'queued', running: 'running', investigating: 'running', completed: 'done', failed: 'failed', needs_review: 'failed', skipped: 'failed', cancelled: 'failed' };
    for (const [status, state] of Object.entries(cases)) {
      const res = await macroJobStatuses({ cwd: CWD }, {
        loadJobs: async () => [{ cwd: CWD, macroId: 'a', slug: 's', status, epicId: 'e', startedAt: 't1', finishedAt: null }],
        readHistoryTail: async () => '',
        builtins,
      });
      expect(res).toHaveLength(1);
      expect(Object.keys(res[0]).sort()).toEqual(['epicId', 'finishedAt', 'macroId', 'reason', 'slug', 'startedAt', 'state', 'status']);
      expect(res[0].state).toBe(state);
      expect(res[0].macroId).toBe('a');
      if (state !== 'failed') expect(res[0].reason).toBeNull();
    }
    const nullStatus = await macroJobStatuses({ cwd: CWD }, { loadJobs: async () => [{ cwd: CWD, macroId: 'a', status: null }], readHistoryTail: async () => '', builtins });
    expect(nullStatus[0].state).toBe('queued');
  });

  it('builds failure reasons', async () => {
    const run = (row) => macroJobStatuses({ cwd: CWD }, { loadJobs: async () => [{ cwd: CWD, macroId: 'a', status: 'failed', ...row }], readHistoryTail: async () => '', builtins }).then((r) => r[0].reason);
    expect(await run({ verifierVerdict: 'budget_exceeded', budgetMinutes: 30 })).toBe('Timed out at the 30-minute job budget');
    expect(await run({ verifierVerdict: 'budget_exceeded' })).toBe('Timed out at the job budget');
    expect(await run({ error: 'boom' })).toBe('boom');
    expect(await run({ finalizeReason: 'fin' })).toBe('fin');
    expect(await run({})).toBe('Ended as failed');
  });

  it('a macro that makes no videos reads history only without a live row, bounded, tolerating torn data', async () => {
    let calls = 0;
    const readHistoryTail = async () => { calls++; return hist({ cwd: CWD, macroId: 'b', slug: 'old', status: 'completed', finishedAt: '2026-01-01T00:00:00Z' }, { cwd: CWD, macroId: 'b', slug: 'new', status: 'failed', finishedAt: '2026-02-01T00:00:00Z' }) + '\n{"torn'; };
    const res = await macroJobStatuses({ cwd: CWD }, { loadJobs: async () => [{ cwd: CWD, macroId: 'a', status: 'running' }], readHistoryTail, builtins });
    expect(calls).toBe(1);
    expect(res.map((r) => r.macroId)).toEqual(['a', 'b']);
    expect(res[1].slug).toBe('new');

    calls = 0;
    await macroJobStatuses({ cwd: CWD }, { loadJobs: async () => [{ cwd: CWD, macroId: 'a', status: 'running' }, { cwd: CWD, macroId: 'b', status: 'pending' }], readHistoryTail, builtins });
    expect(calls).toBe(0);

    for (const bad of [async () => '', async () => '{"torn', async () => { throw new Error('x'); }]) {
      expect(await macroJobStatuses({ cwd: CWD }, { loadJobs: async () => [], readHistoryTail: bad, builtins })).toEqual([]);
    }
    expect(HISTORY_TAIL_BYTES).toBe(524288);
  });
});

describe('macroJobStatuses — project Video tools', () => {
  const tool = (over = {}) => ({ id: 't1', surface: 'project-video', projects: [CWD], job: { review: true }, ...over });
  const review = (entryId, slug, stage, status) => ({ entryId, dispatch: { slug, stage }, status });
  const run = (rows, { macros = [tool()], reviews = [], hist: h = '' } = {}) => macroJobStatuses({ cwd: CWD }, {
    loadJobs: async () => rows, readHistoryTail: async () => h, builtins, macros, listReviews: async () => reviews,
  });

  it('reports a tool like a built-in with entryId matched by slug; other tools are left out', async () => {
    const macros = [tool(), tool({ id: 't2', projects: ['/other'] }), tool({ id: 't3', surface: 'project-home' }), tool({ id: 't4', job: undefined })];
    const rows = ['t1', 't2', 't3', 't4'].map((id) => ({ cwd: CWD, macroId: id, slug: `s-${id}`, status: 'running', epicId: 'e' }));
    const res = await run(rows, { macros, reviews: [review('vid-x', 'other'), review('vid-1', 's-t1', 'review', 'building')] });
    expect(res).toEqual([{ macroId: 't1', epicId: 'e', slug: 's-t1', state: 'running', status: 'running', reason: null, startedAt: null, finishedAt: null, entryId: 'vid-1', runs: [{ slug: 's-t1', epicId: 'e', entryId: 'vid-1', state: 'running', status: 'running', reason: null, startedAt: null, finishedAt: null }] }]);
    expect((await run([{ cwd: CWD, macroId: 't1', slug: 'nope', status: 'pending' }]))[0].entryId).toBeNull();
    // history fallback works for a tool too
    expect((await run([], { hist: hist({ cwd: CWD, macroId: 't1', slug: 'h', status: 'completed' }) }))[0]).toMatchObject({ slug: 'h', state: 'done' });
  });

  it("a failed or needs_review run carries a one-line reason of at most 200 chars", async () => {
    for (const status of ['failed', 'needs_review']) {
      const [r] = await run([{ cwd: CWD, macroId: 't1', slug: 's', status, error: `\n  first line ${'y'.repeat(300)}\nsecond line` }]);
      expect(r.state).toBe('failed');
      expect(r.reason.startsWith('first line')).toBe(true);
      expect(r.reason).not.toContain('second');
      expect(r.reason.length).toBe(REASON_MAX);
      expect(REASON_MAX).toBe(200);
    }
    const [b] = await macroJobStatuses({ cwd: CWD }, { loadJobs: async () => [{ cwd: CWD, macroId: 'a', status: 'needs_review', error: 'one\ntwo' }], readHistoryTail: async () => '', builtins });
    expect(b.reason).toBe('one');
  });

  it("a completed review-stage run whose entry is 'waiting' reports awaiting_review", async () => {
    const row = { cwd: CWD, macroId: 't1', slug: 's', status: 'completed' };
    expect((await run([row], { reviews: [review('vid-1', 's', 'review', 'waiting')] }))[0]).toMatchObject({ status: 'awaiting_review', entryId: 'vid-1' });
    expect((await run([row], { reviews: [review('vid-1', 's', 'review', 'approved')] }))[0].status).toBe('completed');
    expect((await run([row], { reviews: [review('vid-1', 's', 'final', 'waiting')] }))[0].status).toBe('completed');
    expect((await run([{ ...row, status: 'running' }], { reviews: [review('vid-1', 's', 'review', 'waiting')] }))[0].status).toBe('running');
  });

  it('a throwing listReviews yields entryId null; a built-in that makes no videos never reads reviews', async () => {
    const [r] = await macroJobStatuses({ cwd: CWD }, { loadJobs: async () => [{ cwd: CWD, macroId: 't1', slug: 's', status: 'running' }], readHistoryTail: async () => '', builtins, macros: [tool()], listReviews: async () => { throw new Error('x'); } });
    expect(r.entryId).toBeNull();
    let called = 0;
    await macroJobStatuses({ cwd: CWD }, { loadJobs: async () => [{ cwd: CWD, macroId: 'a', status: 'running' }], readHistoryTail: async () => '', builtins, listReviews: async () => { called++; return []; } });
    expect(called).toBe(0);
  });
});

describe('macroJobStatuses — runs of the macros that make videos', () => {
  const VIDEO = 'builtin-demo-video';
  const TOOL = { id: 't1', surface: 'project-video', projects: [CWD], job: { review: true } };
  const boom = async () => { throw new Error('x'); };
  const row = (slug, status, over = {}) => ({ cwd: CWD, macroId: VIDEO, slug, status, epicId: `e-${slug}`, ...over });
  const day = (n) => new Date(Date.UTC(2026, 0, n)).toISOString();
  const material = (id) => [`session-manager-operations/project-pages/videos/${id}/review/material.json`];
  const run = async (live, { h = [], ...deps } = {}) => (await macroJobStatuses({ cwd: CWD }, {
    loadJobs: async () => live, readHistoryTail: async () => hist(...h), listReviews: async () => [], ...deps,
  }))[0];
  const slugs = (st) => st.runs.map((r) => r.slug);

  it('lists two running and one queued video by queue number, then finished ones newest first', async () => {
    const st = await run([
      row('8-old', 'completed', { finishedAt: day(1) }),
      row('9-a', 'running', { startedAt: day(9) }),
      row('100-c', 'pending'),
      row('10-b', 'running', { startedAt: day(3) }),
      row('7-new', 'failed', { finishedAt: day(2), error: 'boom' }),
      row('200-other', 'running', { cwd: '/other' }),
    ]);
    expect(slugs(st)).toEqual(['100-c', '10-b', '9-a', '7-new', '8-old']);
    expect(st.runs[3]).toEqual({ slug: '7-new', epicId: 'e-7-new', entryId: null, state: 'failed', status: 'failed', reason: 'boom', startedAt: null, finishedAt: day(2) });
    expect(st).toMatchObject({ slug: '9-a', state: 'running' });
    expect(st).not.toHaveProperty('entryId');
  });

  it('adds a finished run found only in history, reading history once for all video macros', async () => {
    let calls = 0;
    const res = await macroJobStatuses({ cwd: CWD }, {
      loadJobs: async () => [row('2-a', 'running'), row('3-t', 'running', { macroId: 't1' })],
      readHistoryTail: async () => { calls++; return hist(row('1-h', 'completed', { finishedAt: day(1) }), row('0-stale', 'running')); },
      macros: [TOOL], listReviews: async () => [],
    });
    expect(calls).toBe(1);
    expect(slugs(res.find((s) => s.macroId === VIDEO))).toEqual(['2-a', '1-h']);
    expect(slugs(res.find((s) => s.macroId === 't1'))).toEqual(['3-t']);
  });

  it('a slug live and in history is one run, the live one', async () => {
    const st = await run([row('2-a', 'running'), row('3-b', 'completed', { finishedAt: day(1) })], {
      h: [row('a', 'failed', { finishedAt: day(5) }), row('3-b', 'failed', { finishedAt: day(6) })],
    });
    expect(st.runs.map((r) => [r.slug, r.status])).toEqual([['2-a', 'running'], ['3-b', 'completed']]);
  });

  it('keeps every active run and only the newest 20 finished ones', async () => {
    const st = await run(Array.from({ length: 25 }, (_, i) => row(`${i + 1}-q`, 'pending')), {
      h: Array.from({ length: 25 }, (_, i) => row(`${i + 1}-f${i + 1}`, 'completed', { finishedAt: day(i + 1) })),
    });
    expect(st.runs.filter((r) => r.state === 'queued')).toHaveLength(25);
    expect(slugs(st).slice(25)).toEqual(Array.from({ length: 20 }, (_, i) => `${25 - i}-f${25 - i}`));
  });

  it('a failing history read leaves the live runs', async () => {
    const st = await run([row('2-a', 'running'), row('1-b', 'completed')], { readHistoryTail: boom });
    expect(slugs(st)).toEqual(['2-a', '1-b']);
  });

  it('a failing reviews read leaves entryId from the path, else null, and never awaiting_review', async () => {
    const st = await run([row('2-a', 'completed', { artifactPaths: material('vid-a'), finishedAt: day(2) }), row('1-b', 'completed', { finishedAt: day(1) })], { listReviews: boom });
    expect(st.runs.map((r) => [r.entryId, r.status])).toEqual([['vid-a', 'completed'], [null, 'completed']]);
  });

  it("a completed run is awaiting_review only when it is its entry's latest dispatch, at the review stage", async () => {
    const live = [row('2-a', 'completed', { artifactPaths: material('vid-a'), finishedAt: day(2) }), row('1-b', 'completed', { artifactPaths: material('vid-a'), finishedAt: day(1) })];
    const go = async (over) => (await run(live, { listReviews: async () => [{ entryId: 'vid-a', status: 'waiting', dispatch: { slug: 'a', stage: 'review' }, ...over }] }));
    const st = await go({});
    expect(st.runs.map((r) => [r.entryId, r.status])).toEqual([['vid-a', 'awaiting_review'], ['vid-a', 'completed']]);
    expect(st.status).toBe('completed');
    expect((await go({ status: 'approved' })).runs[0].status).toBe('completed');
    expect((await go({ dispatch: { slug: 'a', stage: 'final' } })).runs[0].status).toBe('completed');
  });

  it.each([[VIDEO, []], ['t1', [TOOL]]])('%s: a completed review run whose draft was cancelled is cancelled, in runs and at the top', async (macroId, macros) => {
    const done = { macroId, finishedAt: day(2) };
    const go = (over = {}, live = [row('2-a', 'completed', done)]) => run(live, {
      macros, listReviews: async () => [{ entryId: 'vid-a', status: 'cancelled', dispatch: { slug: 'a', stage: 'review' }, ...over }],
    });
    const st = await go();
    expect(st).toMatchObject({ macroId, state: 'done', status: 'cancelled', reason: null });
    expect(st.runs).toMatchObject([{ entryId: 'vid-a', state: 'done', status: 'cancelled', reason: null }]);
    for (const over of [{ dispatch: { slug: 'newer', stage: 'review' } }, { dispatch: { slug: 'a', stage: 'final' } }, { status: 'superseded' }]) {
      const other = await go(over);
      expect([other.status, other.runs[0].status]).toEqual(['completed', 'completed']);
    }
    const running = await go({}, [row('2-a', 'running', { macroId })]);
    expect([running.status, running.runs[0].status]).toEqual(['running', 'running']);
  });

  it('autoApproves is set only on runs shown awaiting_review, from one lookup', async () => {
    const calls = [];
    const listed = ['a', 'b'].map((s) => ({ entryId: `vid-${s}`, status: 'waiting', dispatch: { slug: s, stage: 'review' } }));
    const deps = {
      macros: [TOOL], listReviews: async () => listed,
      autoApprovingIds: async (cwd, reviews) => { calls.push([cwd, reviews]); return new Set(['vid-a']); },
    };
    const live = (macroId) => ['a', 'b'].map((s) => row(`1-${s}`, 'completed', { macroId, artifactPaths: material(`vid-${s}`) }));
    const st = await run([...live(VIDEO), row('9-c', 'running')], deps);
    expect(st.runs.map((r) => [r.slug, r.autoApproves]).sort()).toEqual([['1-a', true], ['1-b', false], ['9-c', undefined]]);
    expect(calls).toEqual([[CWD, listed]]);
    expect(await run([live('t1')[0]], deps)).toMatchObject({ entryId: 'vid-a', status: 'awaiting_review', autoApproves: true });
    calls.length = 0;
    await run([row('9-c', 'running')], deps);
    expect(calls).toEqual([]);
  });

  it('a page macro has no runs', async () => {
    const pages = [{ id: 'page', job: { entryKind: 'knowledge' } }];
    const st = await run([row('1-p', 'running', { macroId: 'page' })], { builtins: pages });
    expect(st.macroId).toBe('page');
    expect(st).not.toHaveProperty('runs');
  });
});

describe('jobStatusesBySlug', () => {
  const { jobStatusesBySlug } = require('../macroJobStatus.cjs');
  const KEYS = ['finishedAt', 'reason', 'slug', 'startedAt', 'state', 'status'];
  const run = (slugs, rows, h = '') => jobStatusesBySlug({ cwd: CWD, slugs }, { loadJobs: async () => rows, readHistoryTail: async () => h });

  it('a failed live row gives state failed with its reason, exact shape', async () => {
    const res = await run(['s1'], [{ cwd: CWD, slug: 's1', status: 'failed', error: 'boom\nmore', macroId: 'm', epicId: 'e', startedAt: 't1', finishedAt: 't2' }]);
    expect(Object.keys(res)).toEqual(['s1']);
    expect(Object.keys(res.s1).sort()).toEqual(KEYS);
    expect(res.s1).toEqual({ slug: 's1', state: 'failed', status: 'failed', reason: 'boom', startedAt: 't1', finishedAt: 't2' });
  });

  it('a needs_review row gives failed; a running row gives running', async () => {
    const res = await run(['a', 'b'], [{ cwd: CWD, slug: 'a', status: 'needs_review' }, { cwd: CWD, slug: 'b', status: 'running' }]);
    expect(res.a.state).toBe('failed');
    expect(res.a.reason).toBe('Ended as needs_review');
    expect(res.b).toMatchObject({ state: 'running', reason: null });
  });

  it('finds a row only in history, reading the tail once', async () => {
    let calls = 0;
    const h = hist({ cwd: CWD, slug: 'h1', status: 'completed', finishedAt: '2026-01-01T00:00:00Z' }, { cwd: CWD, slug: 'h2', status: 'failed', error: 'x' }, { cwd: '/other', slug: 'h3', status: 'completed' }) + '\n{"torn';
    const res = await jobStatusesBySlug({ cwd: CWD, slugs: ['h1', 'h2', 'h3'] }, { loadJobs: async () => [], readHistoryTail: async () => { calls++; return h; } });
    expect(calls).toBe(1);
    expect(res.h1).toMatchObject({ state: 'done', status: 'completed' });
    expect(res.h2).toMatchObject({ state: 'failed', reason: 'x' });
    expect(res.h3).toBeNull();
  });

  it('a live row beats a history row; history is not read when every slug is live', async () => {
    let calls = 0;
    const res = await jobStatusesBySlug({ cwd: CWD, slugs: ['s'] }, {
      loadJobs: async () => [{ cwd: CWD, slug: 's', status: 'running' }, { cwd: '/other', slug: 's', status: 'failed' }],
      readHistoryTail: async () => { calls++; return hist({ cwd: CWD, slug: 's', status: 'failed', finishedAt: '2030-01-01T00:00:00Z' }); },
    });
    expect(res.s.state).toBe('running');
    expect(calls).toBe(0);
  });

  it('several rows for one slug resolve to the newest', async () => {
    const res = await run(['s'], [{ cwd: CWD, slug: 's', status: 'completed', finishedAt: '2026-02-01T00:00:00Z' }, { cwd: CWD, slug: 's', status: 'failed', finishedAt: '2026-01-01T00:00:00Z' }]);
    expect(res.s.state).toBe('done');
  });

  it('an unnumbered slug finds its numbered live and history rows', async () => {
    const res = await run(['a', 'b'], [{ cwd: CWD, slug: '12-a', status: 'failed', error: 'x' }], hist({ cwd: CWD, slug: '13-b', status: 'completed' }));
    expect(res.a).toMatchObject({ slug: 'a', state: 'failed' });
    expect(res.b).toMatchObject({ slug: 'b', state: 'done' });
  });

  it('an unknown slug gives null', async () => {
    expect(await run(['nope'], [{ cwd: CWD, slug: 's', status: 'running' }])).toEqual({ nope: null });
  });

  it('empty or missing slugs return {} without loading jobs', async () => {
    let called = 0;
    const loadJobs = async () => { called++; return []; };
    expect(await jobStatusesBySlug({ cwd: CWD, slugs: [] }, { loadJobs })).toEqual({});
    expect(await jobStatusesBySlug({ cwd: CWD }, { loadJobs })).toEqual({});
    expect(await jobStatusesBySlug()).toEqual({});
    expect(called).toBe(0);
  });

  it('a loadJobs or readHistoryTail throw gives null values, never a throw', async () => {
    const boom = async () => { throw new Error('x'); };
    expect(await jobStatusesBySlug({ cwd: CWD, slugs: ['a', 'b'] }, { loadJobs: boom, readHistoryTail: boom })).toEqual({ a: null, b: null });
    expect(await jobStatusesBySlug({ cwd: CWD, slugs: ['a'] }, { loadJobs: async () => [], readHistoryTail: boom })).toEqual({ a: null });
  });
});
