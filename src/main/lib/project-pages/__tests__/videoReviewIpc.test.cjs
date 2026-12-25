/**
 * videoReviewIpc.test.cjs — project-videos:review-list / review-decide over the
 * real runToolJob + dispatchMacroJob + videoReview store, in a temp cwd.
 *
 * Run: timeout 120 npx vitest run src/main/lib/project-pages/__tests__/videoReviewIpc.test.cjs
 */

'use strict';

import { test, expect, vi, afterEach } from 'vitest';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { registerVideoReviewIpc, formatLocalAt, replaceEntryInstructions, buildPassInstructions, retryable, INACTIVE_ERROR, NOT_RETRYABLE_ERROR } = require('../videoReviewIpc.cjs');
const videoReview = require('../videoReview.cjs');
const { schemas } = require('../../../ipcSchemas.cjs');

const tmpDirs = [];
afterEach(async () => {
  while (tmpDirs.length) await fsp.rm(tmpDirs.pop(), { recursive: true, force: true });
});

async function mkTmpCwd() {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'sm-video-review-ipc-')));
  fs.mkdirSync(path.join(dir, 'session-manager-operations'), { recursive: true });
  tmpDirs.push(dir);
  return dir;
}

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
const ENTRY = 'vid-abc';

const tool = (cwd) => ({
  id: 'tool-v', label: 'Short video', surface: 'project-video', projects: [cwd],
  agentName: 'demo-video-builder', tag: 'feature', prompt: 'Make {{topic}}',
  inputs: [{ name: 'topic', label: 'Topic', required: true }],
  job: { estimateMinutes: 10, review: true },
});

async function setup({ epicStatus = 'active', createPrd, macroId = 'tool-v', ...over } = {}) {
  const cwd = await mkTmpCwd();
  expect((await videoReview.recordDispatch(cwd, ENTRY, {
    macroId, epicId: 'e1', slug: 'short-video-build-1', stage: 'review',
    inputValues: { topic: 'cats' }, extraInstructions: 'keep it short\nReplace entry: vid-old',
  })).ok).toBe(true);
  expect((await videoReview.writeMaterial(cwd, ENTRY, { text: 'script', images: [{ bytes: PNG }] })).ok).toBe(true);
  const handlers = {};
  const ipcMain = { handle: (ch, fn) => { handlers[ch] = fn; } };
  const deps = {
    schemas,
    validatePath: vi.fn((p) => p),
    readActiveIndex: vi.fn(() => ({ sessions: { e1: { status: epicStatus } } })),
    createPrd: createPrd || vi.fn(async () => ({ ok: true })),
    loadJobs: vi.fn(async () => []),
    archivePrd: vi.fn(async () => ({})),
    listMacros: vi.fn(async () => [tool(cwd)]),
    appendResponseEventWithReason: vi.fn(async () => ({ ok: true })),
    checkProjectVideoToolRunnable: vi.fn(async () => ({ ok: true })),
    ...over,
  };
  registerVideoReviewIpc(ipcMain, deps);
  const decide = (p) => handlers['project-videos:review-decide']({}, { cwd, entryId: ENTRY, ...p });
  const retry = () => handlers['project-videos:review-retry']({}, { cwd, entryId: ENTRY });
  return { cwd, handlers, deps, decide, retry };
}

/** An approved entry whose final run's job row has `status` (null = no row). */
async function approvedWithJob(status, over = {}) {
  const ctx = await setup(over);
  expect((await ctx.decide({ decision: 'approve' })).ok).toBe(true);
  const rev = await videoReview.readReview(ctx.cwd, ENTRY);
  const finalSlug = rev.dispatch.slug;
  const rows = status ? [{ slug: finalSlug, cwd: ctx.cwd, status, finishedAt: new Date().toISOString() }] : [];
  ctx.deps.loadJobs.mockImplementation(async () => rows);
  ctx.deps.readHistoryTail = vi.fn(async () => '');
  ctx.deps.createPrd.mockClear();
  return { ...ctx, rev, finalSlug, rows };
}

const decisionPath = (cwd) => path.join(cwd, 'session-manager-operations', 'project-pages', 'videos', ENTRY, 'review', 'decision.json');

test('registers exactly the four renderer channels', async () => {
  const { handlers } = await setup();
  expect(Object.keys(handlers).sort()).toEqual(['project-videos:rebuild-with-script', 'project-videos:review-decide', 'project-videos:review-list', 'project-videos:review-retry']);
});

test('review-list returns listReviews for a validatePath-checked cwd', async () => {
  const { cwd, handlers, deps } = await setup();
  const r = await handlers['project-videos:review-list']({}, { cwd });
  expect(deps.validatePath).toHaveBeenCalledWith(cwd);
  expect(r).toEqual((await videoReview.listReviews(cwd)).map((e) => ({ ...e, job: null, canRetry: false, autoApproves: false })));
  expect(r[0]).toMatchObject({ entryId: ENTRY, status: 'waiting' });
});

test('a superseded entry leaves review-list, stays in the store, and cannot be decided', async () => {
  const { cwd, handlers, deps, decide } = await setup();
  await videoReview.recordDispatch(cwd, 'vid-keep', { macroId: 'tool-v', epicId: 'e1', slug: 'short-video-build-2', stage: 'review' });
  await videoReview.writeMaterial(cwd, 'vid-keep', { text: 'script', images: [{ bytes: PNG }] });
  expect((await videoReview.writeSuperseded(cwd, ENTRY, { supersededBy: 'vid-keep', by: { via: 'script' } })).ok).toBe(true);
  const listed = await handlers['project-videos:review-list']({}, { cwd });
  expect(listed.map((e) => e.entryId)).toEqual(['vid-keep']);
  expect((await videoReview.listReviews(cwd)).map((e) => e.entryId).sort()).toEqual([ENTRY, 'vid-keep']);
  const files = fs.readdirSync(path.dirname(decisionPath(cwd))).sort();
  expect(files).toEqual(['decision.json', 'dispatch.json', 'image-1.png', 'material.json']);
  for (const p of [{ decision: 'approve' }, { decision: 'changes', note: 'x' }]) {
    const r = await decide(p);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/not waiting for review \(superseded\)/);
  }
  expect(deps.createPrd).not.toHaveBeenCalled();
  expect((await videoReview.readReview(cwd, ENTRY)).status).toBe('superseded');
});

// ── cancel
const entryDir = (cwd) => path.join(cwd, 'session-manager-operations', 'project-pages', 'videos', ENTRY);
const filesOf = (dir) => Object.fromEntries(fs.readdirSync(dir, { recursive: true })
  .filter((f) => fs.statSync(path.join(dir, f)).isFile()).sort()
  .map((f) => [f, fs.readFileSync(path.join(dir, f), 'base64')]));

test('cancel writes decision.json only: no run, every other file unchanged, a saved video included', async () => {
  const { cwd, deps, decide } = await setup();
  fs.writeFileSync(path.join(entryDir(cwd), 'index.html'), '<p>v</p>');
  fs.writeFileSync(path.join(entryDir(cwd), 'meta.json'), '{}');
  const before = filesOf(entryDir(cwd));
  const r = await decide({ decision: 'cancel' });
  const decision = { entryId: ENTRY, decision: 'cancel', by: { via: 'human' }, decidedAt: expect.any(String) };
  expect(r).toEqual({ ok: true, decision });
  const { [path.join('review', 'decision.json')]: written, ...rest } = filesOf(entryDir(cwd));
  expect(JSON.parse(Buffer.from(written, 'base64'))).toEqual(r.decision);
  expect(rest).toEqual(before);
  expect(deps.createPrd).not.toHaveBeenCalled();
  expect(deps.appendResponseEventWithReason).not.toHaveBeenCalled();
});

test('cancel works with a closed session and without dispatch.json', async () => {
  const closed = await setup({ epicStatus: 'completed' });
  expect((await closed.decide({ decision: 'cancel' })).ok).toBe(true);
  const bare = await setup();
  fs.rmSync(path.join(entryDir(bare.cwd), 'review', 'dispatch.json'));
  expect((await bare.decide({ decision: 'cancel' })).ok).toBe(true);
  expect((await videoReview.readReview(bare.cwd, ENTRY)).status).toBe('cancelled');
});

test('cancel is refused when the entry is not waiting or a decide is in flight', async () => {
  let release;
  const gate = new Promise((res) => { release = res; });
  const { cwd, decide, retry } = await setup({ createPrd: vi.fn(async () => { await gate; return { ok: true }; }) });
  const first = decide({ decision: 'approve' });
  expect(await decide({ decision: 'cancel' })).toEqual({ ok: false, error: 'a decision or retry for this entry is already in progress' });
  release();
  expect((await first).ok).toBe(true);
  expect(await decide({ decision: 'cancel' })).toEqual({ ok: false, error: `entry ${ENTRY} is not waiting for review (approved)` });
  expect((await videoReview.readReview(cwd, ENTRY)).status).toBe('approved');
  const again = await setup();
  expect((await again.decide({ decision: 'cancel' })).ok).toBe(true);
  for (const p of [{ decision: 'cancel' }, { decision: 'approve' }]) {
    expect(await again.decide(p)).toEqual({ ok: false, error: `entry ${ENTRY} is not waiting for review (cancelled)` });
  }
  expect(await retry()).toEqual({ ok: false, error: NOT_RETRYABLE_ERROR });
});

test('review-list and video.reviews: a cancelled entry is left out, unless it has a saved video', async () => {
  const { cwd, handlers, decide } = await setup();
  require('../../../config.cjs').addAllowedRoot(cwd);
  const op = require('../../agentOps/ops/media.cjs').find((o) => o.name === 'video.reviews');
  const lists = async () => [await handlers['project-videos:review-list']({}, { cwd }), await op.run({ cwd }, {})];
  expect((await decide({ decision: 'cancel' })).ok).toBe(true);
  expect(await lists()).toEqual([[], []]);
  expect(await videoReview.listReviews(cwd)).toHaveLength(1);
  fs.writeFileSync(path.join(entryDir(cwd), 'meta.json'), '{}');
  for (const list of await lists()) expect(list).toMatchObject([{ entryId: ENTRY, status: 'cancelled', canRetry: false }]);
});

test('schemas are strict; entryId matches ENTRY_ID_RE; note at most 2000 chars', () => {
  const ok = { cwd: '/p', entryId: 'vid-1', decision: 'approve' };
  expect(schemas.projectVideosReviewDecide.parse(ok)).toEqual(ok);
  expect(schemas.projectVideosReviewDecide.safeParse({ ...ok, decision: 'cancel' }).success).toBe(true);
  expect(schemas.projectVideosReviewDecide.safeParse({ ...ok, extra: 1 }).success).toBe(false);
  expect(schemas.projectVideosReviewDecide.safeParse({ ...ok, entryId: '_character' }).success).toBe(false);
  expect(schemas.projectVideosReviewDecide.safeParse({ ...ok, decision: 'approved' }).success).toBe(false);
  expect(schemas.projectVideosReviewDecide.safeParse({ ...ok, decision: 'superseded' }).success).toBe(false);
  expect(schemas.projectVideosReviewDecide.safeParse({ ...ok, note: 'x'.repeat(2000) }).success).toBe(true);
  expect(schemas.projectVideosReviewDecide.safeParse({ ...ok, note: 'x'.repeat(2001) }).success).toBe(false);
  expect(schemas.projectVideosReviewList.safeParse({ cwd: '/p', x: 1 }).success).toBe(false);
});

test('approve: final run carries the approval and Replace entry; decision.json keeps the same at', async () => {
  const { cwd, deps, decide } = await setup();
  const r = await decide({ decision: 'approve' });
  expect(r.ok).toBe(true);
  expect(r.stage).toBe('final');
  expect(deps.createPrd).toHaveBeenCalledTimes(1);
  const goal = deps.createPrd.mock.calls[0][0].goal;
  expect(goal).toContain('Make cats');
  expect(goal).toContain('keep it short');
  expect(goal).toContain(`Replace entry: ${ENTRY}`);
  expect(goal).not.toContain('vid-old');
  const m = /Review: approved by the owner at (.+)/.exec(goal);
  expect(m).not.toBeNull();
  const decision = JSON.parse(fs.readFileSync(decisionPath(cwd), 'utf8'));
  expect(decision).toMatchObject({ entryId: ENTRY, decision: 'approve' });
  expect(m[1].trim()).toBe(decision.at);
  expect(decision.at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} \S+$/);
  expect((await videoReview.readReview(cwd, ENTRY)).status).toBe('approved');
});

test('changes: the note is carried and the review stage runs again', async () => {
  const { cwd, deps, decide } = await setup();
  const r = await decide({ decision: 'changes', note: 'brighter colors' });
  expect(r.ok).toBe(true);
  expect(r.stage).toBe('review');
  const input = deps.createPrd.mock.calls[0][0];
  expect(input.goal).toContain('Review: changes requested: brighter colors');
  expect(input.goal).toContain('Review stage:');
  expect(input.goal).toContain(`Replace entry: ${ENTRY}`);
  const decision = JSON.parse(fs.readFileSync(decisionPath(cwd), 'utf8'));
  expect(decision).toMatchObject({ decision: 'changes', note: 'brighter colors' });
  const rev = await videoReview.readReview(cwd, ENTRY);
  expect(rev.dispatch.stage).toBe('review');
  expect(rev.status).toBe('changes-requested');
});

test('changes without a note is refused before any dispatch', async () => {
  const { cwd, deps, decide } = await setup();
  expect((await decide({ decision: 'changes' })).ok).toBe(false);
  expect(deps.createPrd).not.toHaveBeenCalled();
  expect(fs.existsSync(decisionPath(cwd))).toBe(false);
});

test('a closed session with no window open: the click is refused and writes nothing', async () => {
  expect(INACTIVE_ERROR).not.toContain('press the tool again');
  for (const readActiveIndex of [() => ({ sessions: { e1: { status: 'completed' } } }), () => ({ sessions: {} })]) {
    const { cwd, deps, decide } = await setup({ readActiveIndex: vi.fn(readActiveIndex), startExternalNewSession: async () => ({ ok: false, reason: 'no-window' }) });
    expect(await decide({ decision: 'approve' })).toEqual({ ok: false, error: 'the Session Manager window is not open' });
    expect(deps.createPrd).not.toHaveBeenCalled();
    expect(deps.appendResponseEventWithReason).not.toHaveBeenCalled();
    expect(fs.existsSync(decisionPath(cwd))).toBe(false);
  }
});

test('a second decide after the first is refused', async () => {
  const { deps, decide } = await setup();
  expect((await decide({ decision: 'approve' })).ok).toBe(true);
  const again = await decide({ decision: 'changes', note: 'x' });
  expect(again.ok).toBe(false);
  expect(again.error).toMatch(/not waiting/);
  expect(deps.createPrd).toHaveBeenCalledTimes(1);
});

test('two concurrent decides dispatch once', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const createPrd = vi.fn(async () => { await gate; return { ok: true }; });
  const { decide } = await setup({ createPrd });
  const first = decide({ decision: 'approve' });
  const second = await decide({ decision: 'approve' });
  expect(second.ok).toBe(false);
  expect(second.error).toBe('a decision or retry for this entry is already in progress');
  release();
  expect((await first).ok).toBe(true);
  expect(createPrd).toHaveBeenCalledTimes(1);
});

test('a failed dispatch writes no decision and returns its error; the entry stays decidable', async () => {
  const createPrd = vi.fn(async () => ({ ok: false, error: 'queue full' }));
  const { cwd, decide } = await setup({ createPrd });
  expect(await decide({ decision: 'approve' })).toEqual({ ok: false, error: 'queue full' });
  expect(fs.existsSync(decisionPath(cwd))).toBe(false);
  expect((await videoReview.readReview(cwd, ENTRY)).status).toBe('waiting');
});

test('formatLocalAt and replaceEntryInstructions', () => {
  expect(formatLocalAt(new Date())).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} \S+$/);
  expect(replaceEntryInstructions('a\n  replace entry: x\nb', 'vid-1')).toBe('a\nb\nReplace entry: vid-1');
  expect(replaceEntryInstructions(undefined, 'vid-1')).toBe('Replace entry: vid-1');
});

test('review-list: canRetry only for approved + final + failed', async () => {
  for (const [status, want] of [['failed', true], ['needs_review', true], ['running', false], ['completed', false], ['pending', false], [null, false]]) {
    const { cwd, handlers, finalSlug } = await approvedWithJob(status);
    const [e] = await handlers['project-videos:review-list']({}, { cwd });
    expect(e.status).toBe('approved');
    expect(e.canRetry).toBe(want);
    if (status) expect(e.job).toMatchObject({ slug: finalSlug });
    else expect(e.job).toBeNull();
  }
  // a waiting entry whose review-stage run failed is not retryable
  const { cwd, handlers, deps } = await setup();
  deps.loadJobs.mockImplementation(async () => [{ slug: 'short-video-build-1', cwd, status: 'failed' }]);
  const [e] = await handlers['project-videos:review-list']({}, { cwd });
  expect(e.job).toMatchObject({ state: 'failed' });
  expect(e.canRetry).toBe(false);
});

test('retryable is pure and strict about the decision', () => {
  const rev = { status: 'approved', decision: { decision: 'approve', at: '2026-11-22 13:05 PST' }, dispatch: { stage: 'final' } };
  expect(retryable(rev, { state: 'failed' })).toBe(true);
  expect(retryable(rev, null)).toBe(false);
  expect(retryable({ ...rev, decision: { decision: 'approve', at: '' } }, { state: 'failed' })).toBe(false);
  expect(retryable({ ...rev, dispatch: { stage: 'review' } }, { state: 'failed' })).toBe(false);
  expect(retryable({ ...rev, status: 'waiting' }, { state: 'failed' })).toBe(false);
});

test('retry: final run carries the stored at and Replace entry, archives the old slug, writes no decision', async () => {
  const { cwd, deps, retry, finalSlug } = await approvedWithJob('failed');
  const before = fs.readFileSync(decisionPath(cwd), 'utf8');
  const r = await retry();
  expect(r.ok).toBe(true);
  expect(r.stage).toBe('final');
  expect(r.slug).not.toBe(finalSlug);
  expect(deps.createPrd).toHaveBeenCalledTimes(1);
  const goal = deps.createPrd.mock.calls[0][0].goal;
  expect(goal).toContain('Make cats');
  expect(goal).toContain('keep it short');
  expect(goal).toContain(`Replace entry: ${ENTRY}`);
  expect(goal.match(/Replace entry:/g)).toHaveLength(1);
  const at = JSON.parse(before).at;
  expect(/Review: approved by the owner at (.+)/.exec(goal)[1].trim()).toBe(at);
  expect(goal).not.toContain('Review stage:');
  expect(fs.readFileSync(decisionPath(cwd), 'utf8')).toBe(before);
  expect(deps.archivePrd).toHaveBeenCalledWith(finalSlug, cwd);
  const rev = await videoReview.readReview(cwd, ENTRY);
  expect(rev.status).toBe('approved');
  expect(rev.dispatch).toMatchObject({ stage: 'final', slug: r.slug });
  // the new run has no row yet -> not failed -> a second retry is refused
  const again = await retry();
  expect(again).toEqual({ ok: false, error: NOT_RETRYABLE_ERROR });
  expect(deps.createPrd).toHaveBeenCalledTimes(1);
});

test('retry of a not-retryable entry is refused and dispatches nothing', async () => {
  for (const status of ['running', 'completed', null]) {
    const { deps, retry } = await approvedWithJob(status);
    expect(await retry()).toEqual({ ok: false, error: NOT_RETRYABLE_ERROR });
    expect(deps.createPrd).not.toHaveBeenCalled();
    expect(deps.archivePrd).not.toHaveBeenCalled();
  }
  const { deps, retry } = await setup();
  expect(await retry()).toEqual({ ok: false, error: NOT_RETRYABLE_ERROR });
  expect(deps.createPrd).not.toHaveBeenCalled();
});

test('retry with a closed session and no window open is refused', async () => {
  const { deps, retry } = await approvedWithJob('failed', { startExternalNewSession: async () => ({ ok: false, reason: 'no-window' }) });
  deps.readActiveIndex.mockImplementation(() => ({ sessions: { e1: { status: 'completed' } } }));
  const r = await retry();
  expect(r).toEqual({ ok: false, error: 'the Session Manager window is not open' });
  expect(deps.createPrd).not.toHaveBeenCalled();
  expect(deps.archivePrd).not.toHaveBeenCalled();
});

test('two concurrent retries dispatch once', async () => {
  const { deps, retry } = await approvedWithJob('failed');
  let release;
  const gate = new Promise((res) => { release = res; });
  deps.createPrd.mockImplementation(async () => { await gate; return { ok: true }; });
  const first = retry();
  const second = await retry();
  expect(second.ok).toBe(false);
  expect(second.error).toBe('a decision or retry for this entry is already in progress');
  release();
  expect((await first).ok).toBe(true);
  expect(deps.createPrd).toHaveBeenCalledTimes(1);
});

test('a tool whose persona cannot run it: approve and retry return the refusal, dispatch nothing, keep the entry state', async () => {
  const refusal = { ok: false, error: 'persona demo-video-builder is not installed for this project' };
  const { cwd, deps, decide } = await setup({ checkProjectVideoToolRunnable: vi.fn(async () => refusal) });
  expect(await decide({ decision: 'approve' })).toEqual({ ok: false, error: refusal.error });
  expect(deps.checkProjectVideoToolRunnable).toHaveBeenCalled();
  expect(deps.createPrd).not.toHaveBeenCalled();
  expect(fs.existsSync(decisionPath(cwd))).toBe(false);
  expect((await videoReview.readReview(cwd, ENTRY)).status).toBe('waiting');

  const ctx = await approvedWithJob('failed');
  const before = fs.readFileSync(decisionPath(ctx.cwd), 'utf8');
  ctx.deps.checkProjectVideoToolRunnable.mockImplementation(async () => refusal);
  expect(await ctx.retry()).toEqual({ ok: false, error: refusal.error });
  expect(ctx.deps.createPrd).not.toHaveBeenCalled();
  expect(ctx.deps.archivePrd).not.toHaveBeenCalled();
  expect(fs.readFileSync(decisionPath(ctx.cwd), 'utf8')).toBe(before);
  const [e] = await ctx.handlers['project-videos:review-list']({}, { cwd: ctx.cwd });
  expect(e.status).toBe('approved');
  expect(e.canRetry).toBe(true);
});

test('retry schema is strict; entryId matches ENTRY_ID_RE', () => {
  const ok = { cwd: '/p', entryId: 'vid-1' };
  expect(schemas.projectVideosReviewRetry.parse(ok)).toEqual(ok);
  expect(schemas.projectVideosReviewRetry.safeParse({ ...ok, x: 1 }).success).toBe(false);
  expect(schemas.projectVideosReviewRetry.safeParse({ ...ok, entryId: '_character' }).success).toBe(false);
});

test('builtin-demo-video entry: approve dispatches the final stage with the recorded extraInstructions and records it', async () => {
  const { cwd, deps, decide } = await setup({ macroId: 'builtin-demo-video' });
  const r = await decide({ decision: 'approve' });
  expect(r).toMatchObject({ ok: true, stage: 'final' });
  expect(deps.createPrd).toHaveBeenCalledTimes(1);
  const input = deps.createPrd.mock.calls[0][0];
  expect(input.goal).toContain('keep it short');
  expect(input.goal).toContain(`Replace entry: ${ENTRY}`);
  expect(input.goal).not.toContain('vid-old');
  expect(input.goal).toMatch(/Review: approved by the owner at /);
  expect(input.goal).not.toContain('Review stage:');
  expect(input.artifactPaths).toEqual([`session-manager-operations/project-pages/videos/${ENTRY}/index.html`]);
  const rev = await videoReview.readReview(cwd, ENTRY);
  expect(rev.status).toBe('approved');
  expect(rev.dispatch).toMatchObject({ macroId: 'builtin-demo-video', stage: 'final', slug: r.slug });
});

test('builtin-demo-video entry: changes re-runs the review stage with the note', async () => {
  const { cwd, deps, decide } = await setup({ macroId: 'builtin-demo-video' });
  const r = await decide({ decision: 'changes', note: 'slower pace' });
  expect(r).toMatchObject({ ok: true, stage: 'review' });
  const goal = deps.createPrd.mock.calls[0][0].goal;
  expect(goal).toContain('Review: changes requested: slower pace');
  expect(goal).toContain('Review stage:');
  const rev = await videoReview.readReview(cwd, ENTRY);
  expect(rev.status).toBe('changes-requested');
  expect(rev.dispatch).toMatchObject({ macroId: 'builtin-demo-video', stage: 'review', slug: r.slug });
});

test('builtin-demo-video entry: retry of a failed final run dispatches the final stage again', async () => {
  const { cwd, deps, retry, finalSlug } = await approvedWithJob('failed', { macroId: 'builtin-demo-video' });
  const r = await retry();
  expect(r).toMatchObject({ ok: true, stage: 'final' });
  expect(r.slug).not.toBe(finalSlug);
  expect(deps.createPrd).toHaveBeenCalledTimes(1);
  expect(deps.createPrd.mock.calls[0][0].goal).toContain(`Replace entry: ${ENTRY}`);
  expect(deps.archivePrd).toHaveBeenCalledWith(finalSlug, cwd);
  expect((await videoReview.readReview(cwd, ENTRY)).dispatch).toMatchObject({ macroId: 'builtin-demo-video', stage: 'final', slug: r.slug });
});

test('builtin-demo-video entry: a failed launch and an in-flight click are refused', async () => {
  const a = await setup({ macroId: 'builtin-demo-video', epicStatus: 'completed', startExternalNewSession: async () => ({ ok: false, reason: 'launch-failed', error: 'no disk' }) });
  expect(await a.decide({ decision: 'approve' })).toEqual({ ok: false, error: 'no disk' });
  expect(fs.existsSync(decisionPath(a.cwd))).toBe(false);
  expect(a.deps.createPrd).not.toHaveBeenCalled();
  let release;
  const gate = new Promise((res) => { release = res; });
  const createPrd = vi.fn(async () => { await gate; return { ok: true }; });
  const b = await setup({ macroId: 'builtin-demo-video', createPrd });
  const first = b.decide({ decision: 'approve' });
  expect((await b.decide({ decision: 'approve' })).error).toBe('a decision or retry for this entry is already in progress');
  release();
  expect((await first).ok).toBe(true);
  expect(createPrd).toHaveBeenCalledTimes(1);
});

// ── Video Studio approve: the owner's edited script and the build-pass Look / Voice picks

const STUDIO_SCRIPT = JSON.stringify({
  contract: 'video-script/v1',
  claims: [{ id: 'c1', text: 'It runs sessions', source: 'README.md', ref: '' }],
  lines: [
    { id: 'l1', text: 'One window.', claimId: 'c1', keystone: 'Hook', seconds: 1 },
    { id: 'h1', text: 'My own line.', claimId: null, keystone: 'Hook', seconds: 2 },
    { id: 'h2', text: '   ', claimId: null, keystone: 'Hook', seconds: 1 },
  ],
});

test('studio approve with an edited script saves review/script.json and names it to the final run', async () => {
  const { cwd, deps, decide } = await setup({ macroId: 'builtin-demo-video' });
  const r = await decide({ decision: 'approve', script: STUDIO_SCRIPT, style: 'Fun', voice: 'af_heart' });
  expect(r).toMatchObject({ ok: true, stage: 'final' });
  const saved = JSON.parse(fs.readFileSync(path.join(path.dirname(decisionPath(cwd)), 'script.json'), 'utf8'));
  expect(saved).toMatchObject({ contract: 'video-script/v1', entryId: ENTRY, by: { via: 'human' } });
  expect(saved.lines.map((l) => l.text)).toEqual(['One window.', 'My own line.']);
  const goal = deps.createPrd.mock.calls[0][0].goal;
  expect(goal).toContain(`Approved script: session-manager-operations/project-pages/videos/${ENTRY}/review/script.json`);
  expect(goal).toContain('Video style: Fun');
  expect(goal).toContain('Voice: af_heart');
  expect(goal).toContain('keep it short');
});

test('studio approve refuses a script that is not video-script/v1 and dispatches nothing', async () => {
  const { deps, decide } = await setup({ macroId: 'builtin-demo-video' });
  const r = await decide({ decision: 'approve', script: '{"lines":[]}' });
  expect(r.ok).toBe(false);
  expect(deps.createPrd).not.toHaveBeenCalled();
});

test('decide schema accepts script / style / voice and keeps them bounded', () => {
  const ok = schemas.projectVideosReviewDecide.safeParse({ cwd: '/x', entryId: ENTRY, decision: 'approve', script: STUDIO_SCRIPT, style: 'Fun', voice: '' });
  expect(ok.success).toBe(true);
  const big = schemas.projectVideosReviewDecide.safeParse({ cwd: '/x', entryId: ENTRY, decision: 'approve', script: 'x'.repeat(32001) });
  expect(big.success).toBe(false);
});

test('buildPassInstructions replaces style and voice lines, Default drops Voice, and names the script once', () => {
  const extra = 'Video kind: TikTok\nVideo style: Auto\nVoice: old\nVideo length: 30\nApproved script: stale';
  expect(buildPassInstructions(extra, { style: 'Fun', voice: '', scriptRel: 'a/script.json' })).toBe(
    'Video kind: TikTok\nVideo style: Fun\nVideo length: 30\nApproved script: a/script.json',
  );
  expect(buildPassInstructions('Video kind: Feature\nVideo style: Auto', { voice: 'v1' })).toBe('Video kind: Feature\nVideo style: Auto\nVoice: v1');
});

test('buildPassInstructions adds one Saved style line, replacing an earlier one', () => {
  const rel = 'session-manager-operations/project-pages/videos/_styles/s1.json';
  expect(buildPassInstructions('Video style: Auto', { savedStyleRel: rel })).toBe(`Video style: Auto\nSaved style: ${rel}`);
  expect(buildPassInstructions('Saved style: old.json\nVideo style: Auto', { style: 'Fun', savedStyleRel: rel }))
    .toBe(`Video style: Fun\nSaved style: ${rel}`);
});

test('approve with a saved style names its file to the final run; a missing style is refused', async () => {
  const { cwd, deps, decide } = await setup({ macroId: 'builtin-demo-video' });
  const missing = await decide({ decision: 'approve', savedStyle: 'nope' });
  expect(missing).toMatchObject({ ok: false });
  expect(deps.createPrd).not.toHaveBeenCalled();
  const id = 'calm';
  const dir = path.join(cwd, 'session-manager-operations/project-pages/videos/_styles');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, name: 'Calm', base: 'Fun', referenceEntryId: ENTRY, createdAt: '2026-12-13' }));
  const r = await decide({ decision: 'approve', style: 'Fun', savedStyle: id });
  expect(r).toMatchObject({ ok: true });
  const goal = deps.createPrd.mock.calls[0][0].goal;
  expect(goal.match(/Saved style:/g)).toHaveLength(1);
  expect(goal).toContain(`Saved style: session-manager-operations/project-pages/videos/_styles/${id}.json`);
  expect(schemas.projectVideosReviewDecide.safeParse({ cwd: '/x', entryId: ENTRY, decision: 'approve', savedStyle: 'Bad Id' }).success).toBe(false);
});

// ── autoApproveScripted (scripted press auto-approval) ──
const { autoApproveScripted } = require('../videoReviewIpc.cjs');
const SCRIPT_JSON = JSON.stringify({ contract: 'video-script/v1', claims: [], lines: [{ id: 'l1', text: 'Hello there' }] });
const scriptPath = (cwd) => path.join(cwd, 'session-manager-operations/project-pages/videos', ENTRY, 'review/script.json');
const caller = { pipeline: 'p1', runId: 'r1', attempt: 2 };

test('validBy keeps caller.attempt with CallerSchema semantics (non-negative integer, no cap)', () => {
  expect(videoReview.validBy({ via: 'script', caller: { attempt: 5000 } })).toEqual({ via: 'script', caller: { attempt: 5000 } });
  expect(videoReview.validBy({ via: 'script', caller: { attempt: 0 } })).toEqual({ via: 'script', caller: { attempt: 0 } });
  expect(videoReview.validBy({ via: 'script', caller: { attempt: 1.5 } })).toBeNull();
  expect(videoReview.validBy({ via: 'script', caller: { attempt: -1 } })).toBeNull();
});

test('autoApproveScripted: video-script/v1 material dispatches one final run with Approved script', async () => {
  const ctx = await setup();
  expect((await videoReview.writeMaterial(ctx.cwd, ENTRY, { text: SCRIPT_JSON, images: [{ bytes: PNG }] })).ok).toBe(true);
  const r = await autoApproveScripted(ctx.cwd, ENTRY, { caller });
  expect(r).toMatchObject({ ok: true, stage: 'final' });
  expect(ctx.deps.createPrd).toHaveBeenCalledTimes(1);
  expect(ctx.deps.createPrd.mock.calls[0][0].goal).toContain('Approved script:');
  const saved = JSON.parse(fs.readFileSync(scriptPath(ctx.cwd), 'utf8'));
  expect(saved.by).toEqual({ via: 'script', caller });
  const rev = await videoReview.readReview(ctx.cwd, ENTRY);
  expect(rev.decision).toMatchObject({ decision: 'approve', by: { via: 'script', caller } });
});

test('autoApproveScripted: a second call while in flight is refused', async () => {
  let release;
  const gate = new Promise((res) => { release = res; });
  const ctx = await setup({ createPrd: vi.fn(async () => { await gate; return { ok: true }; }) });
  const first = autoApproveScripted(ctx.cwd, ENTRY, { caller });
  await new Promise((res) => setTimeout(res, 20));
  const second = await autoApproveScripted(ctx.cwd, ENTRY, { caller });
  expect(second.ok).toBe(false);
  release();
  expect((await first).ok).toBe(true);
});

test('autoApproveScripted: an entry with no material is refused', async () => {
  const ctx = await setup();
  await fsp.rm(path.join(ctx.cwd, 'session-manager-operations/project-pages/videos', ENTRY, 'review/material.json'));
  const r = await autoApproveScripted(ctx.cwd, ENTRY, { caller });
  expect(r.ok).toBe(false);
  expect(ctx.deps.createPrd).not.toHaveBeenCalled();
});

test('autoApproveScripted: legacy free-text material approves without script.json', async () => {
  const ctx = await setup();
  const r = await autoApproveScripted(ctx.cwd, ENTRY, { caller });
  expect(r).toMatchObject({ ok: true, stage: 'final' });
  expect(ctx.deps.createPrd.mock.calls[0][0].goal).not.toContain('Approved script:');
  expect(fs.existsSync(scriptPath(ctx.cwd))).toBe(false);
});

const SCRIPT = JSON.stringify({ contract: 'video-script/v1', claims: [], lines: [{ id: 'l1', text: 'New opening line' }] });
const metaPath = (cwd) => path.join(cwd, 'session-manager-operations', 'project-pages', 'videos', ENTRY, 'meta.json');

async function finished(over) {
  const ctx = await approvedWithJob('completed', over);
  fs.writeFileSync(metaPath(ctx.cwd), '{}');
  const rebuild = (p) => ctx.handlers['project-videos:rebuild-with-script']({}, { cwd: ctx.cwd, entryId: ENTRY, ...p });
  return { ...ctx, rebuild };
}

test('rebuild-with-script: one final run with Approved script + Replace entry; readReview returns the script', async () => {
  const { cwd, deps, rebuild } = await finished();
  const r = await rebuild({ script: SCRIPT, voice: '' });
  expect(r).toMatchObject({ ok: true, stage: 'final' });
  expect(deps.createPrd).toHaveBeenCalledTimes(1);
  const goal = deps.createPrd.mock.calls[0][0].goal;
  expect(goal).toContain('Approved script: session-manager-operations/project-pages/videos/vid-abc/review/script.json');
  expect(goal).toContain(`Replace entry: ${ENTRY}`);
  expect(goal).toMatch(/Review: approved by the owner at /);
  const rev = await videoReview.readReview(cwd, ENTRY);
  expect(rev.script).toMatchObject({ contract: 'video-script/v1', entryId: ENTRY, by: { via: 'human' } });
  expect(rev.script.lines[0].text).toBe('New opening line');
});

test('rebuild-with-script refusals dispatch nothing', async () => {
  const a = await finished();
  fs.rmSync(metaPath(a.cwd));
  expect((await a.rebuild({ script: SCRIPT })).ok).toBe(false);
  const b = await finished();
  expect((await b.rebuild({ script: '{"contract":"nope"}' })).ok).toBe(false);
  const c = await finished();
  fs.rmSync(path.join(c.cwd, 'session-manager-operations', 'project-pages', 'videos', ENTRY, 'review', 'dispatch.json'));
  expect((await c.rebuild({ script: SCRIPT })).ok).toBe(false);
  const d = await finished();
  let release;
  d.deps.createPrd.mockImplementationOnce(() => new Promise((res) => { release = () => res({ ok: true }); }));
  const first = d.rebuild({ script: SCRIPT });
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  expect((await d.rebuild({ script: SCRIPT })).error).toMatch(/already in progress/);
  release(); await first;
  for (const x of [a, b, c]) expect(x.deps.createPrd).not.toHaveBeenCalled();
  expect(d.deps.createPrd).toHaveBeenCalledTimes(1);
});

/** A finished entry whose redraft waits for review, then gets `decision`. */
async function finishedRedraft(decision) {
  const ctx = await finished();
  const { macroId, epicId, inputValues, extraInstructions } = ctx.rev.dispatch;
  await videoReview.recordDispatch(ctx.cwd, ENTRY, { macroId, epicId, inputValues, extraInstructions, slug: 'short-video-build-2', stage: 'review' });
  expect((await videoReview.writeMaterial(ctx.cwd, ENTRY, { text: 'redraft', images: [{ bytes: PNG }] })).ok).toBe(true);
  expect((await ctx.decide(decision)).ok).toBe(true);
  ctx.deps.createPrd.mockClear();
  return ctx;
}

async function expectRebuildApprovedAndRetryable(ctx) {
  const { cwd, deps, handlers, rebuild, retry } = ctx;
  const listed = async () => (await handlers['project-videos:review-list']({}, { cwd })).find((e) => e.entryId === ENTRY);
  const r = await rebuild({ script: SCRIPT });
  expect(r).toMatchObject({ ok: true, stage: 'final' });
  expect(await listed()).toMatchObject({ status: 'approved', canRetry: false });
  const goal = deps.createPrd.mock.calls[0][0].goal;
  const { decision } = await videoReview.readReview(cwd, ENTRY);
  expect(decision).toMatchObject({ entryId: ENTRY, decision: 'approve', by: { via: 'human' } });
  expect(/Review: approved by the owner at (.+)/.exec(goal)[1].trim()).toBe(decision.at);

  deps.loadJobs.mockImplementation(async () => [{ slug: r.slug, cwd, status: 'failed', finishedAt: new Date().toISOString() }]);
  expect(await listed()).toMatchObject({ status: 'approved', canRetry: true });
  const again = await retry();
  expect(again).toMatchObject({ ok: true, stage: 'final' });
  expect(again.slug).not.toBe(r.slug);
  expect(deps.createPrd).toHaveBeenCalledTimes(2);
}

test.each([
  ['cancelled', { decision: 'cancel' }],
  ['changes-requested', { decision: 'changes', note: 'slower' }],
])('rebuild after a %s redraft reads approved; a failed final run can be retried', async (status, decision) => {
  const ctx = await finishedRedraft(decision);
  expect((await videoReview.readReview(ctx.cwd, ENTRY)).status).toBe(status);
  await expectRebuildApprovedAndRetryable(ctx);
});

test('rebuild of an approved finished video stays approved and keeps Retry; the approval is the new one', async () => {
  const ctx = await finished({ now: vi.fn(() => new Date('2026-11-22T12:00:00Z')) });
  const before = JSON.parse(fs.readFileSync(decisionPath(ctx.cwd), 'utf8'));
  ctx.deps.now.mockImplementation(() => new Date('2026-11-23T12:00:00Z'));
  await expectRebuildApprovedAndRetryable(ctx);
  expect(JSON.parse(fs.readFileSync(decisionPath(ctx.cwd), 'utf8')).at).not.toBe(before.at);
});

test('rebuild: a refused dispatch leaves decision.json unchanged', async () => {
  const ctx = await finishedRedraft({ decision: 'cancel' });
  const before = fs.readFileSync(decisionPath(ctx.cwd), 'utf8');
  ctx.deps.createPrd.mockImplementation(async () => ({ ok: false, error: 'nope' }));
  expect(await ctx.rebuild({ script: SCRIPT })).toEqual({ ok: false, error: 'nope' });
  expect(fs.readFileSync(decisionPath(ctx.cwd), 'utf8')).toBe(before);
});

test.each([
  ['refused', async () => ({ ok: false, error: 'disk full' })],
  ['thrown', async () => { throw new Error('disk full'); }],
])('rebuild: a %s approval write answers ok: false and names the queued slug', async (_kind, writeRebuildApproval) => {
  const ctx = await finished({ videoReview: { ...videoReview, writeRebuildApproval } });
  const r = await ctx.rebuild({ script: SCRIPT });
  const { slug } = ctx.deps.createPrd.mock.calls[0][0];
  expect(r).toEqual({ ok: false, error: `run queued (${slug}) but the decision was not recorded: disk full` });
});

test('writeApprovedScript allowFinished needs meta.json', async () => {
  const cwd = await mkTmpCwd();
  await videoReview.recordDispatch(cwd, ENTRY, { macroId: 'm', stage: 'final' });
  expect((await videoReview.writeApprovedScript(cwd, ENTRY, SCRIPT, { allowFinished: true })).ok).toBe(false);
  fs.writeFileSync(metaPath(cwd), '{}');
  expect((await videoReview.writeApprovedScript(cwd, ENTRY, SCRIPT, { allowFinished: true })).ok).toBe(true);
  expect((await videoReview.readReview(cwd, ENTRY)).script.lines).toHaveLength(1);
});

test('autoApproveScripted: its own running review row does not block the final dispatch', async () => {
  const ctx = await setup();
  ctx.deps.loadJobs.mockImplementation(async () => [{ slug: 'short-video-build-1', macroId: 'tool-v', cwd: ctx.cwd, status: 'running' }]);
  const r = await autoApproveScripted(ctx.cwd, ENTRY, { caller });
  expect(r).toMatchObject({ ok: true, stage: 'final' });
  expect(ctx.deps.createPrd).toHaveBeenCalledTimes(1);
});

test("autoApproveScripted: another video's running row does not block", async () => {
  const ctx = await setup();
  ctx.deps.loadJobs.mockImplementation(async () => [{ slug: 'short-video-build-9', macroId: 'tool-v', cwd: ctx.cwd, status: 'running', artifactPaths: [videoReview.REVIEW_MATERIAL_REL.replace('{id}', 'vid-other')] }]);
  expect(await autoApproveScripted(ctx.cwd, ENTRY, { caller })).toMatchObject({ ok: true, stage: 'final' });
});

test('autoApproveScripted: another running row of the same video still refuses', async () => {
  const ctx = await setup();
  ctx.deps.loadJobs.mockImplementation(async () => [{ slug: 'short-video-build-other', macroId: 'tool-v', cwd: ctx.cwd, status: 'running', artifactPaths: [videoReview.REVIEW_MATERIAL_REL.replace('{id}', ENTRY)] }]);
  const r = await autoApproveScripted(ctx.cwd, ENTRY, { caller });
  expect(r.ok).toBe(false);
  expect(r.error).toMatch(/already building this video/);
  expect(ctx.deps.createPrd).not.toHaveBeenCalled();
  expect(fs.existsSync(decisionPath(ctx.cwd))).toBe(false);
});

test('autoApproveScripted: its own running review row, numbered as in the real queue, does not block', async () => {
  const ctx = await setup();
  ctx.deps.loadJobs.mockImplementation(async () => [{ slug: '3452-short-video-build-1', macroId: 'tool-v', cwd: ctx.cwd, status: 'running' }]);
  expect(await autoApproveScripted(ctx.cwd, ENTRY, { caller })).toMatchObject({ ok: true, stage: 'final' });
});

// ── scriptedApprovalRetry ──
const { settleScriptedEntry, retryScriptedApprovals, MAX_FAILURES, _resetForTests } = require('../scriptedApprovalRetry.cjs');

function retryDeps(ctx, over = {}) {
  _resetForTests();
  return {
    videoScriptPress: {
      listScriptRuns: () => ({ [ctx.cwd]: [{ entryId: ENTRY, epicId: 'e1', caller }] }),
      listSwitchedOnProjects: () => [ctx.cwd],
    },
    readActiveIndex: ctx.deps.readActiveIndex,
    appendAuditEvent: vi.fn(),
    ...over,
  };
}

test('retry: a refused approval waits while another run of the same video builds, then dispatches exactly one final run', async () => {
  const ctx = await setup();
  const deps = retryDeps(ctx);
  ctx.deps.loadJobs.mockImplementation(async () => [{ slug: '9-short-video-build-other', macroId: 'tool-v', cwd: ctx.cwd, status: 'running', artifactPaths: [videoReview.REVIEW_MATERIAL_REL.replace('{id}', ENTRY)] }]);
  for (let i = 0; i <= MAX_FAILURES; i++) expect(await retryScriptedApprovals(deps)).toEqual({ approved: [], failed: [] });
  expect(deps.appendAuditEvent).not.toHaveBeenCalled();
  ctx.deps.loadJobs.mockImplementation(async () => []);
  expect(await retryScriptedApprovals(deps)).toEqual({ approved: [ENTRY], failed: [] });
  expect(await retryScriptedApprovals(deps)).toEqual({ approved: [], failed: [] });
  expect(ctx.deps.createPrd).toHaveBeenCalledTimes(1);
  expect(deps.appendAuditEvent).toHaveBeenCalledTimes(1);
  expect((await videoReview.readReview(ctx.cwd, ENTRY)).decision.by).toEqual({ via: 'script', caller });
});

test('retry: switch off or a completed session is left alone', async () => {
  const off = await setup();
  const press = retryDeps(off).videoScriptPress;
  await retryScriptedApprovals(retryDeps(off, { videoScriptPress: { ...press, listSwitchedOnProjects: () => [] } }));
  expect(off.deps.createPrd).not.toHaveBeenCalled();
  const closed = await setup({ epicStatus: 'completed' });
  expect(await retryScriptedApprovals(retryDeps(closed))).toEqual({ approved: [], failed: [] });
  expect(closed.deps.createPrd).not.toHaveBeenCalled();
});

test('retry: every waiting video is approved in one pass, and other errors stop after MAX_FAILURES', async () => {
  const ctx = await setup();
  const listScriptRuns = () => ({ [ctx.cwd]: ['vid-1', 'vid-2'].map((entryId) => ({ entryId, epicId: 'e1' })) });
  const review = { listReviews: async () => ['vid-1', 'vid-2'].map((entryId) => ({ entryId, status: 'waiting', dispatch: { epicId: 'e1' } })) };
  const base = { videoScriptPress: { listScriptRuns, listSwitchedOnProjects: () => [ctx.cwd] }, videoReview: review };
  expect(await retryScriptedApprovals(retryDeps(ctx, { ...base, autoApproveScripted: async () => ({ ok: true }) }))).toEqual({ approved: ['vid-1', 'vid-2'], failed: [] });
  const bad = vi.fn(async () => { throw new Error('boom'); });
  const deps = retryDeps(ctx, { ...base, autoApproveScripted: bad });
  for (let i = 0; i < MAX_FAILURES + 2; i++) await retryScriptedApprovals(deps);
  expect(bad).toHaveBeenCalledTimes(MAX_FAILURES * 2);
});

// ── scriptedApprovalRetry: entries the run record misses, and duplicates ──
const videoScriptPress = require('../videoScriptPress.cjs');
const DEMO = 'builtin-demo-video';
const BLOG = 'Video kind: Blog post\nVideo target: posts/a.md';

/**
 * A project whose switch is on, over the real switch and run-record files.
 * add(id, { ref, source, extra }) makes a waiting entry with its own Epic `e-<id>`.
 */
async function scriptedProject() {
  vi.stubEnv('SM_SCHEDULER_HOME', await mkTmpCwd());
  videoScriptPress._resetForTests();
  _resetForTests();
  const cwd = await mkTmpCwd();
  videoScriptPress.setVideoScriptSwitch(cwd, true, { via: 'ui' });
  const sessions = {};
  const readActiveIndex = () => ({ sessions });
  const jobs = [];
  const createPrd = vi.fn(async () => ({ ok: true }));
  const handlers = {};
  const ipcDeps = {
    schemas, validatePath: (p) => p, readActiveIndex, createPrd,
    loadJobs: async () => jobs, readHistoryTail: async () => '',
    archivePrd: async () => ({}), listMacros: async () => [],
    appendResponseEventWithReason: async () => ({ ok: true }),
    checkProjectVideoToolRunnable: async () => ({ ok: true }),
  };
  registerVideoReviewIpc({ handle: (ch, fn) => { handlers[ch] = fn; } }, ipcDeps);
  const deps = { readActiveIndex, appendAuditEvent: vi.fn(), writeLog: vi.fn() };
  const dispatch = async (id, { ref, source, extra = BLOG } = {}) => {
    sessions[`e-${id}`] = {
      status: 'active',
      source: source || { macroId: DEMO, startedBy: { kind: 'script', route: '/admin/project-home/videos/run', caller }, ...(ref ? { externalRef: ref } : {}) },
    };
    expect((await videoReview.recordDispatch(cwd, id, { macroId: DEMO, epicId: `e-${id}`, slug: `draft-${id}`, stage: 'review', extraInstructions: extra })).ok).toBe(true);
  };
  const add = async (id, opts) => {
    await dispatch(id, opts);
    expect((await videoReview.writeMaterial(cwd, id, { text: SCRIPT_JSON, images: [{ bytes: PNG }] })).ok).toBe(true);
  };
  const review = (id) => videoReview.readReview(cwd, id);
  const status = async (id) => (await review(id)).status;
  /** The queue row of an approved entry's final run. */
  const finalJob = async (id, state) => {
    const { slug } = (await review(id)).dispatch;
    jobs.splice(0, jobs.length, { slug, macroId: DEMO, cwd, status: state, finishedAt: new Date().toISOString() });
  };
  return { cwd, sessions, jobs, handlers, ipcDeps, createPrd, deps, dispatch, add, review, status, finalJob, run: (over) => retryScriptedApprovals({ ...deps, ...over }) };
}
afterEach(() => { vi.unstubAllEnvs(); videoScriptPress._resetForTests(); });

test('retry: an entry the run record misses is approved, then recorded', async () => {
  const p = await scriptedProject();
  await p.add('vid-u', { ref: 'post:a' });
  expect(await p.run()).toEqual({ approved: ['vid-u'], failed: [] });
  expect(p.createPrd).toHaveBeenCalledTimes(1);
  expect(videoScriptPress.findScriptRun(p.cwd, { entryId: 'vid-u' })).toMatchObject({
    epicId: 'e-vid-u', slug: 'draft-vid-u', kind: 'Blog post', externalRef: 'post:a', caller,
  });
  expect(p.deps.appendAuditEvent).toHaveBeenCalledWith('admin_video_script_auto_approve', expect.objectContaining({ route: 'retry', entryId: 'vid-u', ok: true, stage: 'final' }));
});

test('composed: a timed-out launch, its draft written through the route, exactly one final build', async () => {
  const p = await scriptedProject();
  const routes = {};
  require('../../../config.cjs').addAllowedRoot(p.cwd);
  require('../../feedback-remote/projectHomeAdminRoutes.cjs')
    .registerAdminRoute({ registerRoute: (m, url, fn) => { routes[url] = fn; } }, p.deps);
  const writeDraft = async (videoId) => {
    const raw = Buffer.from(JSON.stringify({ cwd: p.cwd, videoId, text: SCRIPT_JSON, images: [{ base64: PNG.toString('base64') }] }));
    const req = { on(ev, cb) { if (ev === 'data') cb(raw); if (ev === 'end') cb(); return req; }, destroy() {} };
    let body;
    await routes['/admin/project-home/videos/review/write'](req, { writeHead() {}, end(b) { body = JSON.parse(b); } }, new URLSearchParams());
    return body;
  };
  await p.dispatch('vid-late', { ref: 'post:a' });
  await p.dispatch('vid-mine', { source: { macroId: DEMO, producer: 'new-epic-ui' } });
  expect(videoScriptPress.findScriptRun(p.cwd, { entryId: 'vid-late' })).toBeNull();
  expect(await writeDraft('vid-late')).toMatchObject({ ok: true, status: 'approved', autoApproved: true });
  expect(await writeDraft('vid-mine')).toEqual({ ok: true, entryId: 'vid-mine', status: 'waiting' });
  expect(await p.run()).toEqual({ approved: [], failed: [] });
  expect(p.createPrd).toHaveBeenCalledTimes(1);
  expect(p.createPrd.mock.calls[0][0].goal).toContain('Replace entry: vid-late');
  expect(await p.status('vid-mine')).toBe('waiting');
});

for (const ref of ['post:a', undefined]) {
  const name = ref ? 'with an externalRef' : 'without an externalRef';

  test(`retry ${name}: a duplicate is closed only after its winner builds`, async () => {
    const p = await scriptedProject();
    await p.add('vid-old', { ref });
    await p.add('vid-new', { ref });
    p.jobs.push({ slug: 'other-run', macroId: DEMO, cwd: p.cwd, status: 'running', artifactPaths: [videoReview.REVIEW_MATERIAL_REL.replace('{id}', 'vid-new')] });
    expect(await p.run()).toEqual({ approved: [], failed: [] });
    expect([await p.status('vid-old'), await p.status('vid-new')]).toEqual(['waiting', 'waiting']);
    p.jobs.length = 0;
    expect(await p.run()).toEqual({ approved: ['vid-new'], failed: [] });
    expect((await p.review('vid-old')).decision).toMatchObject({ decision: 'superseded', supersededBy: 'vid-new', by: { via: 'script', caller } });
    expect(p.createPrd).toHaveBeenCalledTimes(1);
    expect(p.deps.appendAuditEvent.mock.calls.map((c) => c[1].supersededBy)).toEqual([undefined, 'vid-new']);
  });

  test(`retry ${name}: a cancelled draft is never approved, and its waiting duplicates are closed, a closed session's too`, async () => {
    const p = await scriptedProject();
    for (const id of ['vid-1', 'vid-2', 'vid-3']) await p.add(id, { ref });
    p.sessions['e-vid-1'].status = 'completed';
    expect((await p.handlers['project-videos:review-decide']({}, { cwd: p.cwd, entryId: 'vid-3', decision: 'cancel' })).ok).toBe(true);
    for (let i = 0; i < 2; i++) expect(await p.run()).toEqual({ approved: [], failed: [] });
    expect(await Promise.all(['vid-1', 'vid-2', 'vid-3'].map(p.status))).toEqual(['superseded', 'superseded', 'cancelled']);
    expect((await p.review('vid-2')).decision).toMatchObject({ supersededBy: 'vid-3', by: { via: 'script', caller } });
    expect(p.createPrd).not.toHaveBeenCalled();
    if (ref) expect((await require('../scriptedEntries.cjs').findScriptedByRef(p.cwd, ref, p.deps)).entry.entryId).toBe('vid-3');
  });

  test(`retry ${name}: a draft saved after the cancel is ${ref ? 'closed' : 'a new request and is built'}`, async () => {
    const p = await scriptedProject();
    await p.add('vid-old', { ref });
    expect((await videoReview.writeDecision(p.cwd, 'vid-old', { decision: 'cancel' })).ok).toBe(true);
    await p.add('vid-later', { ref });
    expect((await p.run()).approved).toEqual(ref ? [] : ['vid-later']);
    expect(await p.status('vid-later')).toBe(ref ? 'superseded' : 'approved');
    expect(await p.status('vid-old')).toBe('cancelled');
  });

  test(`retry ${name}: a winner whose final job failed hands over to the waiting duplicate`, async () => {
    const p = await scriptedProject();
    await p.add('vid-old', { ref });
    await p.add('vid-new', { ref });
    expect((await autoApproveScripted(p.cwd, 'vid-new')).ok).toBe(true);
    await p.finalJob('vid-new', 'failed');
    expect(await p.run()).toEqual({ approved: ['vid-old'], failed: [] });
    expect(p.createPrd).toHaveBeenCalledTimes(2);
  });

  test(`retry ${name}: a winner whose approval keeps failing hands over, and is closed once that one builds`, async () => {
    const p = await scriptedProject();
    for (const id of ['vid-1', 'vid-2', 'vid-3']) await p.add(id, { ref });
    const autoApprove = vi.fn(async (cwd, id, o) => (id === 'vid-3' ? { ok: false, error: 'boom' } : autoApproveScripted(cwd, id, o)));
    for (let i = 0; i < MAX_FAILURES - 1; i++) expect(await p.run({ autoApproveScripted: autoApprove })).toEqual({ approved: [], failed: ['vid-3'] });
    expect(await p.status('vid-2')).toBe('waiting');
    await p.run({ autoApproveScripted: autoApprove });
    await p.run({ autoApproveScripted: autoApprove });
    expect(await Promise.all(['vid-1', 'vid-2', 'vid-3'].map(p.status))).toEqual(['superseded', 'approved', 'superseded']);
    expect(p.createPrd).toHaveBeenCalledTimes(1);
  });
}

test('retry: while one video builds, its duplicates are closed (a closed session\'s too) and another video is queued', async () => {
  const p = await scriptedProject();
  await p.add('vid-dup', { ref: 'post:a' });
  await p.add('vid-win', { ref: 'post:a' });
  await p.add('vid-other', { ref: 'post:b' });
  expect((await autoApproveScripted(p.cwd, 'vid-win')).ok).toBe(true);
  await p.finalJob('vid-win', 'running');
  p.sessions['e-vid-dup'].status = 'completed';
  expect(await p.run()).toEqual({ approved: ['vid-other'], failed: [] });
  expect(await p.status('vid-dup')).toBe('superseded');
  expect(await p.status('vid-other')).toBe('approved');
  expect(p.createPrd).toHaveBeenCalledTimes(2);
});

test('two duplicates settled at the same moment start one build', async () => {
  const p = await scriptedProject();
  await p.add('vid-old', { ref: 'post:a' });
  await p.add('vid-new', { ref: 'post:a' });
  const settle = (entryId) => settleScriptedEntry(p.cwd, { entryId }, { ...p.deps, route: 'retry' });
  const [won, lost] = await Promise.all([settle('vid-new'), settle('vid-old')]);
  expect(won).toMatchObject({ ok: true, stage: 'final' });
  expect(lost).toEqual({ ok: true, supersededBy: 'vid-new' });
  expect(p.createPrd).toHaveBeenCalledTimes(1);
});

test('retry: different videos are all approved in one pass', async () => {
  const p = await scriptedProject();
  await p.add('vid-a', { ref: 'post:a' });
  await p.add('vid-b', { ref: 'post:b' });
  expect((await p.run()).approved.sort()).toEqual(['vid-a', 'vid-b']);
  expect(p.createPrd).toHaveBeenCalledTimes(2);
});

test('retry: a video refused because it is already building does not hold back another one', async () => {
  const p = await scriptedProject();
  await p.add('vid-a', { ref: 'post:a' });
  await p.add('vid-b', { ref: 'post:b' });
  const autoApprove = vi.fn(async (cwd, id, o) => (id === 'vid-b' ? { ok: false, error: 'busy', activeSlug: 's' } : autoApproveScripted(cwd, id, o)));
  expect(await p.run({ autoApproveScripted: autoApprove })).toEqual({ approved: ['vid-a'], failed: [] });
  expect(autoApprove.mock.calls[0][1]).toBe('vid-b');
  for (let i = 0; i < MAX_FAILURES; i++) await p.run({ autoApproveScripted: autoApprove });
  expect(await p.run()).toEqual({ approved: ['vid-b'], failed: [] });
});

test('retry: an entry that failed is tried once per pass, also when another one was approved', async () => {
  const p = await scriptedProject();
  await p.add('vid-a', { ref: 'post:a' });
  await p.add('vid-b', { ref: 'post:b' });
  const autoApprove = vi.fn(async (cwd, id, o) => (id === 'vid-a' ? { ok: false, error: 'boom' } : autoApproveScripted(cwd, id, o)));
  expect(await p.run({ autoApproveScripted: autoApprove })).toEqual({ approved: ['vid-b'], failed: ['vid-a'] });
  expect(autoApprove.mock.calls.filter((c) => c[1] === 'vid-a')).toHaveLength(1);
});

test('retry without an externalRef: presses that differ only in focus are both approved', async () => {
  const p = await scriptedProject();
  await p.add('vid-a', { extra: `${BLOG}\nFocus: speed` });
  await p.add('vid-b', { extra: `${BLOG}\nFocus: price` });
  expect((await p.run()).approved.sort()).toEqual(['vid-a', 'vid-b']);
  expect(await p.run()).toEqual({ approved: [], failed: [] });
  expect(p.createPrd).toHaveBeenCalledTimes(2);
});

test('retry without an externalRef: identical drafts side by side build once, a later identical draft is built', async () => {
  const p = await scriptedProject();
  const extra = `${BLOG}\nFocus: speed`;
  await p.add('vid-old', { extra });
  await p.add('vid-new', { extra });
  expect((await p.run()).approved).toEqual(['vid-new']);
  expect(await p.status('vid-old')).toBe('superseded');
  expect((await p.review('vid-new')).dispatch.extraInstructions).toContain('Approved script:');
  await new Promise((r) => { setTimeout(r, 5); }); // saved strictly after that approval
  await p.add('vid-later', { extra });
  expect((await p.run()).approved).toEqual(['vid-later']);
  expect(p.createPrd).toHaveBeenCalledTimes(2);
});

test('retry: a project that cannot be listed is logged and the next one is still handled', async () => {
  const p = await scriptedProject();
  await p.add('vid-u');
  const broken = await mkTmpCwd();
  fs.mkdirSync(path.join(broken, 'session-manager-operations/project-pages'));
  fs.writeFileSync(path.join(broken, 'session-manager-operations/project-pages/videos'), 'not a folder');
  const press = { ...videoScriptPress, listSwitchedOnProjects: () => [broken, p.cwd] };
  expect(await p.run({ videoScriptPress: press })).toEqual({ approved: ['vid-u'], failed: [] });
  expect(p.deps.writeLog).toHaveBeenCalledTimes(1);
  expect(p.deps.writeLog.mock.calls[0][0].meta.cwd).toBe(broken);
});

test('retry: switch off, or an entry a person started, stays waiting', async () => {
  const p = await scriptedProject();
  await p.add('vid-mine', { source: { macroId: DEMO, producer: 'new-epic-ui' } });
  expect(await p.run()).toEqual({ approved: [], failed: [] });
  await p.add('vid-u');
  videoScriptPress.setVideoScriptSwitch(p.cwd, false, { via: 'ui' });
  expect(await p.run()).toEqual({ approved: [], failed: [] });
  expect([await p.status('vid-mine'), await p.status('vid-u')]).toEqual(['waiting', 'waiting']);
  expect(p.createPrd).not.toHaveBeenCalled();
});

// ── a closed session's entry is built in a fresh one ──
test('autoApproveScripted: epicId names an active Epic to build in; a human decide ignores one', async () => {
  const p = await scriptedProject();
  p.ipcDeps.startExternalNewSession = async () => ({ ok: false, reason: 'no-window' });
  await p.add('vid-c', { ref: 'post:a' });
  p.sessions['e-vid-c'].status = 'completed';
  p.sessions.fresh = { status: 'proposed' };
  expect(await autoApproveScripted(p.cwd, 'vid-c', { caller })).toEqual({ ok: false, error: INACTIVE_ERROR });
  expect(await autoApproveScripted(p.cwd, 'vid-c', { caller, epicId: 'fresh' })).toEqual({ ok: false, error: INACTIVE_ERROR });
  p.sessions.fresh.status = 'active';
  const human = p.handlers['project-videos:review-decide'];
  const press = { cwd: p.cwd, entryId: 'vid-c', decision: 'approve' };
  expect(await human({}, press)).toEqual({ ok: false, error: 'the Session Manager window is not open' });
  const smuggled = await human({}, { ...press, epicId: 'fresh' }).catch((e) => e);
  expect(smuggled.ok).not.toBe(true);
  expect(p.createPrd).not.toHaveBeenCalled();
  expect(await autoApproveScripted(p.cwd, 'vid-c', { caller, epicId: 'fresh' })).toMatchObject({ ok: true, stage: 'final' });
  expect((await p.review('vid-c')).dispatch.epicId).toBe('fresh');
  const { goal } = p.createPrd.mock.calls[0][0];
  expect(goal).toContain('Replace entry: vid-c');
  expect(goal).toContain('Approved script: session-manager-operations/project-pages/videos/vid-c/review/script.json');
});

/** A scriptedProject with closed-Epic entries and a launcher that opens an Epic as the window would. */
async function closedProject(...ids) {
  const p = await scriptedProject();
  for (const id of ids) {
    await p.add(id, { ref: `post:${id}` });
    delete p.sessions[`e-${id}`];
    videoScriptPress.recordScriptRun(p.cwd, { entryId: id, epicId: `e-${id}`, slug: `run-${id}`, kind: 'Blog post', at: '2026-12-20T00:00:00.000Z', externalRef: `post:${id}`, caller });
  }
  let n = 0;
  const open = (payload, status = 'active', createdAt = new Date().toISOString()) => {
    n += 1;
    p.sessions[`fresh-${n}`] = { status, createdAt, source: { macroId: payload.macroId, startedBy: payload.startedBy, externalRef: payload.externalRef } };
    return `fresh-${n}`;
  };
  const launch = vi.fn(async (payload) => ({ ok: true, epicId: open(payload) }));
  return { ...p, open, launch, run: (over) => p.run({ startExternalNewSession: launch, ...over }) };
}

test('closed session: built once in a fresh one, same entry id and original externalRef', async () => {
  const p = await closedProject('vid-c');
  expect(await p.run()).toEqual({ approved: ['vid-c'], failed: [] });
  expect(p.launch).toHaveBeenCalledTimes(1);
  const [payload, opts] = p.launch.mock.calls[0];
  expect(payload).toMatchObject({
    cwd: p.cwd, macroId: DEMO, agentName: 'sm', tag: 'project-home-builder', title: 'Demo Video',
    via: 'script', mintOnly: true, externalRef: 'rebuild:vid-c',
    startedBy: { kind: 'script', route: '/admin/project-home/videos/run', caller },
  });
  expect(payload).not.toHaveProperty('reviewStage');
  expect(payload.prompt.endsWith(`\n\nAdditional instructions: ${BLOG}\nReplace entry: vid-c`)).toBe(true);
  expect(opts.onLateResult).toBeTypeOf('function');
  expect(p.createPrd).toHaveBeenCalledTimes(1);
  expect(p.createPrd.mock.calls[0][0].goal).toContain('Replace entry: vid-c');
  expect((await p.review('vid-c')).dispatch).toMatchObject({ epicId: 'fresh-1', stage: 'final' });
  expect(videoScriptPress.findScriptRun(p.cwd, { entryId: 'vid-c' })).toEqual({
    entryId: 'vid-c', epicId: 'fresh-1', slug: 'run-vid-c', kind: 'Blog post', at: '2026-12-20T00:00:00.000Z', externalRef: 'post:vid-c', caller,
  });
  expect(await p.run()).toEqual({ approved: [], failed: [] });
  expect(p.launch).toHaveBeenCalledTimes(1);
});

test('closed session: an entry the run record misses is recorded with its original externalRef', async () => {
  const p = await closedProject();
  await p.add('vid-u', { ref: 'post:u' });
  p.sessions['e-vid-u'].status = 'completed';
  expect((await p.run()).approved).toEqual(['vid-u']);
  expect(videoScriptPress.findScriptRun(p.cwd, { entryId: 'vid-u' })).toMatchObject({ epicId: 'fresh-1', externalRef: 'post:u' });
});

test('closed sessions: two entries are built in one pass, each in its own session', async () => {
  const p = await closedProject('vid-a', 'vid-b');
  expect((await p.run()).approved.sort()).toEqual(['vid-a', 'vid-b']);
  expect(p.launch).toHaveBeenCalledTimes(2);
  expect(p.createPrd).toHaveBeenCalledTimes(2);
  const epics = await Promise.all(['vid-a', 'vid-b'].map(async (id) => (await p.review(id)).dispatch.epicId));
  expect(epics.sort()).toEqual(['fresh-1', 'fresh-2']);
});

test('closed session: a failed dispatch reuses the active rebuild session, after a restart too', async () => {
  const p = await closedProject('vid-c');
  p.createPrd.mockImplementationOnce(async () => ({ ok: false, error: 'boom' }));
  expect(await p.run()).toEqual({ approved: [], failed: ['vid-c'] });
  _resetForTests();
  expect(await p.run()).toEqual({ approved: ['vid-c'], failed: [] });
  expect(p.launch).toHaveBeenCalledTimes(1);
  expect((await p.review('vid-c')).dispatch.epicId).toBe('fresh-1');
});

test('closed session: a rebuild session stuck as proposed is a failure, replaced up to MAX_FAILURES', async () => {
  const p = await closedProject('vid-c');
  const saved = Date.parse((await p.review('vid-c')).material.savedAt);
  let now = saved + 1000;
  p.launch.mockImplementation(async (payload) => {
    p.open(payload, 'proposed', new Date(now).toISOString());
    return { ok: false, reason: 'no-window', error: 'closed' };
  });
  const run = () => p.run({ now: () => now });
  for (let i = 1; i <= MAX_FAILURES; i++) {
    await run();
    now += 14 * 60000;
    await run();
    expect(p.launch).toHaveBeenCalledTimes(i);
    now += 60000;
  }
  for (let i = 0; i < 2; i++) await run();
  _resetForTests(); // the stuck sessions themselves are the count after a restart
  await run();
  expect(p.launch).toHaveBeenCalledTimes(MAX_FAILURES);
  expect(p.createPrd).not.toHaveBeenCalled();
});

test('closed session: a timed-out launch is waited for, never doubled, never a failure, and blocks only its own entry', async () => {
  const p = await closedProject('vid-c', 'vid-d');
  p.launch.mockImplementationOnce(async () => ({ ok: false, reason: 'timeout', error: 'late' }));
  expect((await p.run()).approved).toHaveLength(1);
  for (let i = 0; i < MAX_FAILURES + 2; i++) expect(await p.run()).toEqual({ approved: [], failed: [] });
  expect(p.launch).toHaveBeenCalledTimes(2);
  const [payload, { onLateResult }] = p.launch.mock.calls[0];
  // An old proposed session is not a failure while its launch is unanswered.
  const epicId = p.open(payload, 'proposed', new Date(Date.now() + 1000).toISOString());
  await p.run({ now: () => Date.now() + 20 * 60000 });
  expect(p.launch).toHaveBeenCalledTimes(2);
  p.sessions[epicId].status = 'active';
  onLateResult({ ok: true, epicId });
  expect((await p.run()).approved).toEqual([payload.externalRef.slice('rebuild:'.length)]);
  expect(p.launch).toHaveBeenCalledTimes(2);
});

test('closed session: no-window never counts, any other launch failure does', async () => {
  const p = await closedProject('vid-c');
  p.launch.mockImplementation(async () => ({ ok: false, reason: 'no-window', error: 'x' }));
  for (let i = 0; i < MAX_FAILURES + 1; i++) expect(await p.run()).toEqual({ approved: [], failed: [] });
  expect(p.launch).toHaveBeenCalledTimes(MAX_FAILURES + 1);
  p.launch.mockClear();
  p.launch.mockImplementationOnce(async () => { throw new Error('boom'); });
  p.launch.mockImplementation(async () => ({ ok: false, reason: 'launch-failed', error: 'x' }));
  for (let i = 0; i < MAX_FAILURES + 2; i++) await p.run();
  expect(p.launch).toHaveBeenCalledTimes(MAX_FAILURES);
});

test('closed session: nothing opens while the switch is off; another queued or running video does not matter', async () => {
  const p = await closedProject('vid-c');
  const quiet = { approved: [], failed: [] };
  p.jobs.push(...['pending', 'held', 'running'].map((status) => (
    { slug: `other-${status}`, macroId: DEMO, cwd: p.cwd, status, artifactPaths: [videoReview.REVIEW_MATERIAL_REL.replace('{id}', `vid-${status}`)] })));
  videoScriptPress.setVideoScriptSwitch(p.cwd, false, { via: 'ui' });
  expect(await p.run()).toEqual(quiet);
  // The review-write route settles without the pass's own switch check.
  expect(await settleScriptedEntry(p.cwd, { entryId: 'vid-c' }, { ...p.deps, startExternalNewSession: p.launch }))
    .toEqual({ ok: false, waiting: 'switch-off' });
  expect(p.launch).not.toHaveBeenCalled();
  videoScriptPress.setVideoScriptSwitch(p.cwd, true, { via: 'ui' });
  expect((await p.run()).approved).toEqual(['vid-c']);
});

test('closed session: the default launcher passes the payload and onLateResult to chatRunner', async () => {
  const p = await closedProject('vid-c');
  const chatRunner = require('../../../chatRunner.cjs');
  const spy = vi.spyOn(chatRunner, 'startExternalNewSession').mockImplementation(p.launch);
  try {
    expect((await p.run({ startExternalNewSession: undefined })).approved).toEqual(['vid-c']);
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ externalRef: 'rebuild:vid-c' }), { onLateResult: expect.any(Function) });
  } finally {
    spy.mockRestore();
  }
});

// ── a person's click on a closed session's entry runs in a fresh one ──
const STILL_OPENING = 'a new session for this video is still opening, try again in a minute';

/** closedProject whose IPC uses the launcher; press(channel, payload) is a person's click on vid-c. */
async function clickedProject() {
  const p = await closedProject('vid-c');
  p.ipcDeps.startExternalNewSession = p.launch;
  const press = (channel, payload = {}) => p.handlers[`project-videos:${channel}`]({}, { cwd: p.cwd, entryId: 'vid-c', ...payload });
  const approve = (payload) => press('review-decide', { decision: 'approve', ...payload });
  const untouched = async () => {
    expect(await p.status('vid-c')).toBe('waiting');
    expect(p.createPrd).not.toHaveBeenCalled();
  };
  const runRecord = () => videoScriptPress.findScriptRun(p.cwd, { entryId: 'vid-c' });
  return { ...p, press, approve, untouched, runRecord };
}

test.each(['gone', 'completed'])('click: approve on a %s session builds once in a fresh one, with the switch off', async (state) => {
  const p = await clickedProject();
  if (state === 'completed') p.sessions['e-vid-c'] = { status: 'completed' };
  videoScriptPress.setVideoScriptSwitch(p.cwd, false, { via: 'ui' });
  expect(await p.approve({ script: SCRIPT, style: 'Fun', voice: 'af_heart' })).toMatchObject({ ok: true, stage: 'final' });
  expect(p.launch).toHaveBeenCalledTimes(1);
  const [payload] = p.launch.mock.calls[0];
  expect(payload).toMatchObject({ macroId: DEMO, via: 'person', mintOnly: true, externalRef: 'rebuild:vid-c' });
  expect(payload).not.toHaveProperty('startedBy');
  expect(p.createPrd).toHaveBeenCalledTimes(1);
  const { goal, sourcePromptId } = p.createPrd.mock.calls[0][0];
  expect(sourcePromptId).toBe('fresh-1');
  for (const line of ['Replace entry: vid-c', 'Video style: Fun', 'Voice: af_heart', 'Approved script: ']) expect(goal).toContain(line);
  const rev = await p.review('vid-c');
  expect(rev).toMatchObject({ status: 'approved', dispatch: { epicId: 'fresh-1', stage: 'final' }, decision: { by: { via: 'human' } } });
  expect(rev.script.lines[0].text).toBe('New opening line');
  expect(p.runRecord()).toMatchObject({ epicId: 'fresh-1', slug: 'run-vid-c', externalRef: 'post:vid-c', caller });
});

test('click: changes, retry and rebuild each run in a fresh session, and the entry stays script-started', async () => {
  const p = await clickedProject();
  expect(await p.press('review-decide', { decision: 'changes', note: 'slower' })).toMatchObject({ ok: true, stage: 'review' });
  expect(p.runRecord()).toMatchObject({ epicId: 'fresh-1', externalRef: 'post:vid-c', caller });
  await new Promise((r) => { setTimeout(r, 5); });
  await videoReview.writeMaterial(p.cwd, 'vid-c', { text: SCRIPT_JSON, images: [{ bytes: PNG }] });
  expect((await p.approve()).ok).toBe(true); // fresh-1 is active: used as it is
  expect(p.launch).toHaveBeenCalledTimes(1);

  await p.finalJob('vid-c', 'failed');
  delete p.sessions['fresh-1'];
  expect(await p.press('review-retry')).toMatchObject({ ok: true, stage: 'final' });
  expect(p.launch).toHaveBeenCalledTimes(2);
  expect((await p.review('vid-c')).dispatch.epicId).toBe('fresh-2');
  expect(p.runRecord()).toMatchObject({ epicId: 'fresh-2', externalRef: 'post:vid-c', caller });

  fs.writeFileSync(path.join(p.cwd, 'session-manager-operations/project-pages/videos/vid-c/meta.json'), '{}');
  await p.finalJob('vid-c', 'completed');
  delete p.sessions['fresh-2'];
  expect((await p.press('rebuild-with-script', { script: '{}' })).ok).toBe(false);
  expect(p.launch).toHaveBeenCalledTimes(2);
  expect(await p.press('rebuild-with-script', { script: SCRIPT })).toMatchObject({ ok: true, stage: 'final' });
  expect(p.launch).toHaveBeenCalledTimes(3);
  expect(await p.review('vid-c')).toMatchObject({ status: 'approved', dispatch: { epicId: 'fresh-3' } });
  expect(p.runRecord()).toMatchObject({ epicId: 'fresh-3', externalRef: 'post:vid-c', caller });
});

test('click: an entry the run record misses is recorded with its externalRef and caller; a person\'s entry is not', async () => {
  const p = await clickedProject();
  await p.add('vid-u', { ref: 'post:u' });
  await p.add('vid-mine', { source: { macroId: DEMO, producer: 'new-epic-ui' } });
  for (const entryId of ['vid-u', 'vid-mine']) {
    p.sessions[`e-${entryId}`].status = 'completed';
    expect((await p.approve({ entryId })).ok).toBe(true);
  }
  expect(videoScriptPress.findScriptRun(p.cwd, { entryId: 'vid-u' })).toMatchObject({ epicId: 'fresh-1', externalRef: 'post:u', caller });
  expect(videoScriptPress.findScriptRun(p.cwd, { entryId: 'vid-mine' })).toBeNull();
});

test('click: a run record that cannot be written is logged and the click still succeeds', async () => {
  const p = await clickedProject();
  p.ipcDeps.writeLog = vi.fn();
  p.ipcDeps.videoScriptPress = { ...videoScriptPress, recordScriptRun: () => { throw new Error('read-only'); } };
  expect((await p.approve()).ok).toBe(true);
  expect(p.ipcDeps.writeLog).toHaveBeenCalledTimes(1);
});

test('click: cancel, an active session and cheap refusals open nothing', async () => {
  const p = await clickedProject();
  expect((await p.approve({ script: '{"lines":[]}' })).ok).toBe(false);
  expect(await p.approve({ savedStyle: 'nope' })).toEqual({ ok: false, error: 'saved style nope not found' });
  expect((await p.press('review-decide', { decision: 'changes', note: ' ' })).ok).toBe(false);
  expect((await p.press('review-retry')).ok).toBe(false);
  await p.untouched();
  await p.add('vid-live', { ref: 'post:live' });
  expect((await p.approve({ entryId: 'vid-live' })).ok).toBe(true);
  expect((await p.review('vid-live')).dispatch.epicId).toBe('e-vid-live');
  expect((await p.press('review-decide', { decision: 'cancel' })).ok).toBe(true);
  expect(p.launch).not.toHaveBeenCalled();
});

test('click: after a failed dispatch the active fresh session is reused', async () => {
  const p = await clickedProject();
  p.createPrd.mockImplementationOnce(async () => ({ ok: false, error: 'queue full' }));
  expect(await p.approve()).toEqual({ ok: false, error: 'queue full' });
  expect(await p.status('vid-c')).toBe('waiting');
  expect(p.runRecord().epicId).toBe('e-vid-c');
  expect((await p.approve()).ok).toBe(true);
  expect(p.launch).toHaveBeenCalledTimes(1);
  expect((await p.review('vid-c')).dispatch.epicId).toBe('fresh-1');
});

test('click: a timed-out launch is still opening until its session is active', async () => {
  const p = await clickedProject();
  p.launch.mockImplementationOnce(async () => ({ ok: false, reason: 'timeout', error: 'late' }));
  for (let i = 0; i < 2; i++) expect(await p.approve()).toEqual({ ok: false, error: STILL_OPENING });
  const [payload, { onLateResult }] = p.launch.mock.calls[0];
  const epicId = p.open(payload, 'proposed');
  await onLateResult({ ok: true, epicId });
  expect(await p.approve()).toEqual({ ok: false, error: STILL_OPENING });
  await p.untouched();
  p.sessions[epicId].status = 'active';
  expect((await p.approve()).ok).toBe(true);
  expect(p.launch).toHaveBeenCalledTimes(1);
});

test('click: a proposed fresh session blocks for 15 minutes, then a new one is opened', async () => {
  const p = await clickedProject();
  const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
  const epicId = p.open({ macroId: DEMO, externalRef: 'rebuild:vid-c' }, 'proposed', ago(14));
  expect(await p.approve()).toEqual({ ok: false, error: STILL_OPENING });
  await p.untouched();
  expect(p.launch).not.toHaveBeenCalled();
  p.sessions[epicId].createdAt = ago(16);
  expect((await p.approve()).ok).toBe(true);
  expect(p.launch).toHaveBeenCalledTimes(1);
});

test('click: an opened session that is not active yet, and an entry closed while it opened, queue nothing', async () => {
  const p = await clickedProject();
  p.launch.mockImplementationOnce(async () => ({ ok: true, epicId: 'unknown' }));
  expect(await p.approve()).toEqual({ ok: false, error: STILL_OPENING });
  await p.untouched();
  p.launch.mockImplementationOnce(async (payload) => {
    await videoReview.writeSuperseded(p.cwd, 'vid-c', { supersededBy: 'vid-x', by: { via: 'script' } });
    return { ok: true, epicId: p.open(payload) };
  });
  expect((await p.approve()).error).toMatch(/not waiting for review \(superseded\)/);
  expect(p.createPrd).not.toHaveBeenCalled();
});

test('click: two at once open one session and queue one run', async () => {
  const p = await clickedProject();
  const answers = await Promise.all([p.approve(), p.approve()]);
  expect(answers.map((r) => r.ok).sort()).toEqual([false, true]);
  expect(p.launch).toHaveBeenCalledTimes(1);
  expect(p.createPrd).toHaveBeenCalledTimes(1);
});

test('click: retry passes during a person\'s click are waits, never failures', async () => {
  const p = await clickedProject();
  let answer;
  p.launch.mockImplementationOnce((payload) => new Promise((res) => { answer = () => res({ ok: false, error: 'boom', payload }); }));
  const click = p.approve();
  await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
  for (let i = 0; i < MAX_FAILURES + 1; i++) expect(await p.run()).toEqual({ approved: [], failed: [] });
  expect(p.deps.appendAuditEvent).not.toHaveBeenCalled();
  answer();
  expect(await click).toEqual({ ok: false, error: 'boom' });
  await p.untouched();
  expect(await p.run()).toEqual({ approved: ['vid-c'], failed: [] });
});

test('click: a person approves in the session the pass just opened: one session, one build, no failure', async () => {
  const p = await clickedProject();
  let click;
  p.launch.mockImplementationOnce(async (payload) => {
    const epicId = p.open(payload);
    click = await p.approve();
    return { ok: true, epicId };
  });
  expect(await p.run()).toEqual({ approved: [], failed: [] }); // a counted failure is listed in failed
  expect(click).toMatchObject({ ok: true, stage: 'final' });
  expect(p.launch).toHaveBeenCalledTimes(1);
  expect(p.createPrd).toHaveBeenCalledTimes(1);
  expect(await p.review('vid-c')).toMatchObject({
    status: 'approved', dispatch: { epicId: 'fresh-1', stage: 'final' }, decision: { decision: 'approve', by: { via: 'human' } },
  });
  expect(p.deps.appendAuditEvent).not.toHaveBeenCalled();
});

test('retry: a refusal while the entry waits, and a queued build whose decision is not recorded, are failures with an audit line', async () => {
  const refused = await closedProject('vid-c');
  refused.createPrd.mockImplementationOnce(async () => ({ ok: false, error: 'queue full' }));
  expect(await refused.run()).toEqual({ approved: [], failed: ['vid-c'] });
  expect(refused.deps.appendAuditEvent.mock.calls).toEqual([['admin_video_script_auto_approve', expect.objectContaining({ ok: false, error: 'queue full' })]]);

  const p = await closedProject('vid-c');
  p.ipcDeps.videoReview = { ...videoReview, writeDecision: async () => ({ ok: false, error: 'disk full' }) };
  expect(await p.run()).toEqual({ approved: [], failed: ['vid-c'] });
  expect(p.createPrd).toHaveBeenCalledTimes(1);
  expect(p.deps.appendAuditEvent.mock.calls).toEqual([['admin_video_script_auto_approve', expect.objectContaining({ ok: false, error: expect.stringContaining('disk full') })]]);
});

/** setup() with a closed session and a launcher that opens an active one. */
async function closedTool(over) {
  const sessions = { e1: { status: 'completed' } };
  const launch = vi.fn(async (payload) => {
    sessions.fresh = { status: 'active', source: { externalRef: payload.externalRef } };
    return { ok: true, epicId: 'fresh' };
  });
  return { ...await setup({ readActiveIndex: () => ({ sessions }), startExternalNewSession: launch, ...over }), launch, sessions };
}

test('click: a project Video tool opens its session with the recorded inputs filled in', async () => {
  const { cwd, deps, decide, launch } = await closedTool();
  expect(await decide({ decision: 'approve' })).toMatchObject({ ok: true, stage: 'final' });
  const [payload] = launch.mock.calls[0];
  expect(payload).toMatchObject({ macroId: 'tool-v', title: 'Short video', agentName: 'demo-video-builder', via: 'person' });
  expect(payload.prompt).toBe(`Make cats\n\nAdditional instructions: keep it short\nReplace entry: ${ENTRY}`);
  expect(payload.prompt).not.toContain('{{');
  expect(deps.createPrd.mock.calls[0][0].goal).toContain('Make cats');
  expect((await videoReview.readReview(cwd, ENTRY)).dispatch.epicId).toBe('fresh');
});

test('click: a tool that is gone, or whose inputs no longer fit, opens nothing', async () => {
  const gone = await closedTool({ listMacros: async () => [] });
  expect(await gone.decide({ decision: 'approve' })).toEqual({ ok: false, error: 'the tool that made this video no longer exists' });
  const stale = await closedTool({ listMacros: async () => [] });
  stale.deps.listMacros = async () => [{ ...tool(stale.cwd), prompt: 'Make {{other}}', inputs: [{ name: 'other', label: 'Other', required: true }] }];
  expect(await stale.decide({ decision: 'approve' })).toEqual({ ok: false, error: '"Other" is required' });
  for (const x of [gone, stale]) {
    expect(x.launch).not.toHaveBeenCalled();
    expect(x.deps.createPrd).not.toHaveBeenCalled();
    expect(fs.existsSync(decisionPath(x.cwd))).toBe(false);
  }
});

test('click: a tool that cannot run is refused on every channel before a session opens', async () => {
  const refusal = { ok: false, error: 'persona demo-video-builder is not installed for this project' };
  const x = await closedTool();
  const { cwd, deps, decide, retry, handlers, launch, sessions } = x;
  const cannotRun = async (click) => {
    deps.createPrd.mockClear();
    deps.checkProjectVideoToolRunnable.mockImplementation(async () => refusal);
    expect(await click()).toEqual(refusal);
    expect(deps.createPrd).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  };
  await cannotRun(() => decide({ decision: 'approve' }));
  await cannotRun(() => decide({ decision: 'changes', note: 'slower' }));
  expect(fs.existsSync(decisionPath(cwd))).toBe(false);

  sessions.e1.status = 'active';
  deps.checkProjectVideoToolRunnable.mockImplementation(async () => ({ ok: true }));
  expect((await decide({ decision: 'approve' })).ok).toBe(true);
  const { slug } = (await videoReview.readReview(cwd, ENTRY)).dispatch;
  deps.loadJobs.mockImplementation(async () => [{ slug, cwd, status: 'failed', finishedAt: new Date().toISOString() }]);
  deps.readHistoryTail = async () => '';
  sessions.e1.status = 'completed';
  await cannotRun(retry);

  fs.writeFileSync(path.join(entryDir(cwd), 'index.html'), '<p>v</p>');
  fs.writeFileSync(path.join(entryDir(cwd), 'meta.json'), '{}');
  await cannotRun(() => handlers['project-videos:rebuild-with-script']({}, { cwd, entryId: ENTRY, script: SCRIPT }));
});

// ── autoApproves: which waiting drafts the app approves itself ──
const { listReviews: listWithJobs } = require('../videoReviewIpc.cjs');

/** entryId -> autoApproves, from the review-list channel. */
const autoOf = async (p) => Object.fromEntries((await p.handlers['project-videos:review-list']({}, { cwd: p.cwd })).map((r) => [r.entryId, r.autoApproves]));

test('autoApproves: only a waiting script-started draft; the job status carries the same answer', async () => {
  const p = await scriptedProject();
  await p.add('vid-script', { ref: 'post:a' });
  // The job status reads the Epic index from disk, which this project keeps in memory: list the run instead.
  videoScriptPress.recordScriptRun(p.cwd, { entryId: 'vid-script', epicId: 'e-vid-script', slug: 'draft-vid-script', kind: 'Blog post', at: new Date().toISOString() });
  await p.add('vid-mine', { source: { macroId: DEMO, producer: 'new-epic-ui' } });
  await p.dispatch('vid-drafting', { ref: 'post:b' });
  expect(await autoOf(p)).toEqual({ 'vid-script': true, 'vid-mine': false, 'vid-drafting': false });

  const statuses = async () => {
    const [st] = await require('../../persona-macro/macroJobStatus.cjs').macroJobStatuses({ cwd: p.cwd }, {
      loadJobs: async () => ['vid-script', 'vid-mine'].map((id) => ({ slug: `draft-${id}`, macroId: DEMO, cwd: p.cwd, status: 'completed' })),
      readHistoryTail: async () => '',
    });
    return Object.fromEntries(st.runs.map((r) => [r.entryId, [r.status, r.autoApproves]]));
  };
  expect(await statuses()).toEqual({ 'vid-script': ['awaiting_review', true], 'vid-mine': ['awaiting_review', false] });
  videoScriptPress.setVideoScriptSwitch(p.cwd, false, { via: 'ui' });
  expect(await statuses()).toEqual({ 'vid-script': ['awaiting_review', false], 'vid-mine': ['awaiting_review', false] });
  expect(await autoOf(p)).toEqual({ 'vid-script': false, 'vid-mine': false, 'vid-drafting': false });
});

test('autoApproves: false once approval gave up, true again for a new draft, false once approved', async () => {
  const p = await scriptedProject();
  await p.add('vid-g', { ref: 'post:a' });
  const bad = { autoApproveScripted: async () => ({ ok: false, error: 'boom' }) };
  for (let i = 0; i < MAX_FAILURES - 1; i++) await p.run(bad);
  expect(await autoOf(p)).toEqual({ 'vid-g': true });
  await p.run(bad);
  expect(await autoOf(p)).toEqual({ 'vid-g': false });
  await new Promise((r) => setTimeout(r, 5));
  await p.add('vid-g', { ref: 'post:a' });
  expect(await autoOf(p)).toEqual({ 'vid-g': true });
  expect((await p.run()).approved).toEqual(['vid-g']);
  expect(await autoOf(p)).toEqual({ 'vid-g': false });
});

test('autoApproves: a failing script-started lookup still lists the drafts, false, with one log line', async () => {
  const p = await scriptedProject();
  await p.add('vid-x', { ref: 'post:a' });
  await p.add('vid-y', { ref: 'post:b' });
  const writeLog = vi.fn();
  const list = await listWithJobs({ loadJobs: async () => [], readActiveIndex: () => { throw new Error('unreadable'); }, writeLog }, p.cwd);
  expect(list.map((r) => [r.entryId, r.autoApproves]).sort()).toEqual([['vid-x', false], ['vid-y', false]]);
  expect(writeLog).toHaveBeenCalledTimes(1);
});

test('autoApproves: one failed lookup keeps the last answer for a draft still waiting', async () => {
  const p = await scriptedProject();
  await p.add('vid-x', { ref: 'post:a' });
  expect(await autoOf(p)).toEqual({ 'vid-x': true });
  await p.add('vid-y', { ref: 'post:b' });
  const broken = { loadJobs: async () => [], readActiveIndex: () => { throw new Error('unreadable'); }, writeLog: vi.fn() };
  const answers = async () => Object.fromEntries((await listWithJobs(broken, p.cwd)).map((r) => [r.entryId, r.autoApproves]));
  expect(await answers()).toEqual({ 'vid-x': true, 'vid-y': false });
  const bad = { autoApproveScripted: async () => ({ ok: false, error: 'boom' }), notifyPagesChanged: vi.fn() };
  for (let i = 0; i < MAX_FAILURES; i++) await p.run(bad);
  expect(await answers()).toEqual({ 'vid-x': false, 'vid-y': false });
});

test('autoApproves: nothing is looked up with the switch off or nothing waiting; the reviews are read once', async () => {
  const p = await scriptedProject();
  await p.add('vid-x', { ref: 'post:a' });
  const listed = await videoReview.listReviews(p.cwd);
  const readActiveIndex = vi.fn(p.deps.readActiveIndex);
  const listReviews = vi.fn(async () => listed);
  const deps = { loadJobs: async () => [], readActiveIndex, videoReview: { listReviews } };
  expect((await listWithJobs(deps, p.cwd))[0].autoApproves).toBe(true);
  expect(readActiveIndex).toHaveBeenCalledTimes(1);
  expect(listReviews).toHaveBeenCalledTimes(1);
  listReviews.mockResolvedValue(listed.map((r) => ({ ...r, status: 'approved' })));
  await listWithJobs(deps, p.cwd);
  listReviews.mockResolvedValue(listed);
  videoScriptPress.setVideoScriptSwitch(p.cwd, false, { via: 'ui' });
  expect((await listWithJobs(deps, p.cwd))[0].autoApproves).toBe(false);
  expect(readActiveIndex).toHaveBeenCalledTimes(1);
});

// ── the page push when approval gives up ──
test.each([
  ['sent', () => {}],
  ['thrown', () => { throw new Error('no window'); }],
  ['rejected', async () => { throw new Error('no window'); }],
])('giving up on an entry sends one page push for its project, at MAX_FAILURES only (send %s)', async (_name, send) => {
  const p = await scriptedProject();
  await p.add('vid-g', { ref: 'post:a' });
  const notifyPagesChanged = vi.fn(send);
  const bad = { autoApproveScripted: async () => ({ ok: false, error: 'boom' }), notifyPagesChanged };
  for (let i = 0; i < MAX_FAILURES - 1; i++) await p.run(bad);
  expect(notifyPagesChanged).not.toHaveBeenCalled();
  expect((await p.run(bad)).failed).toEqual(['vid-g']);
  expect(notifyPagesChanged.mock.calls).toEqual([[p.cwd]]);
  await p.run(bad);
  await p.run(bad);
  expect(notifyPagesChanged).toHaveBeenCalledTimes(1);
});
