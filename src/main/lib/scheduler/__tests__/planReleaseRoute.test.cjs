/**
 * planReleaseRoute.test.cjs — POST /admin/scheduler/release-plan.
 * Run: timeout 300 npx vitest run src/main/lib/scheduler/__tests__/planReleaseRoute.test.cjs
 */
'use strict';

import { test, expect, describe, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { registerPlanReleaseRoute } = require('../planReleaseRoute.cjs');
const { planReviewPath, savePlanReviewResult, readPlanReview } = require('../planReviewStore.cjs');

const IDS = { epicId: 'abc123', validateSlug: 'validate-x' };
let cwd;
let handler;

function fakeReq(body) {
  const req = new EventEmitter();
  req.setTimeout = () => {};
  req.destroy = () => {};
  setImmediate(() => {
    req.emit('data', Buffer.from(JSON.stringify(body)));
    req.emit('end');
  });
  return req;
}
function fakeRes() {
  const res = new EventEmitter();
  res.writeHead = (s) => { res.status = s; };
  res.end = (b) => { res.body = JSON.parse(b); };
  return res;
}
async function call(body) {
  const res = fakeRes();
  await handler(fakeReq({ cwd, ...IDS, ...body }), res);
  return res;
}
const review = (decision) => ({
  prds: [{ prd: 'p1', decision, findings: decision === 'ok' ? [] : [{ severity: 'Critical', check: 'edge-case', text: 't' }] }],
  planFindings: [],
});
const save = (round, decision) => savePlanReviewResult({
  cwd, ...IDS, round, reviewer: 'r', runId: 'x', model: 'm', review: review(decision),
});

const prdDir = (sub = 'prds') => path.join(cwd, 'session-manager-operations', 'scheduler', 'epics', IDS.epicId, sub);
function writePrd(name, sub = 'prds') {
  fs.mkdirSync(path.dirname(path.join(prdDir(sub), name)), { recursive: true });
  fs.writeFileSync(path.join(prdDir(sub), name), '# x\n');
}

beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-release-'));
  fs.mkdirSync(path.join(cwd, 'session-manager-operations'), { recursive: true });
  writePrd('validate-x.md');
  registerPlanReleaseRoute({ registerRoute: (m, p, h) => { if (m === 'POST' && p === '/admin/scheduler/release-plan') handler = h; } });
});
afterEach(() => { fs.rmSync(cwd, { recursive: true, force: true }); });

describe('release-plan', () => {
  test('releases with by planner and records reasons + accepted', async () => {
    await save(1, 'amend');
    const res = await call({ accepted: 2, rejected: [{ finding: 'f1', reason: ' out of scope ' }] });
    expect(res.status).toBe(200);
    expect(res.body.released).toBe(true);
    const rec = readPlanReview(cwd, IDS.epicId, IDS.validateSlug);
    expect(rec.release.by).toBe('planner');
    expect(rec.release.accepted).toBe(2);
    expect(rec.release.rejected).toEqual([{ finding: 'f1', reason: 'out of scope' }]);
  });

  test('a second release returns alreadyReleased', async () => {
    await call({ accepted: 1 });
    const res = await call({ accepted: 5 });
    expect(res.status).toBe(200);
    expect(res.body.alreadyReleased).toBe(true);
    expect(readPlanReview(cwd, IDS.epicId, IDS.validateSlug).release.accepted).toBe(1);
  });

  test('rereview allowed after a round-1 block', async () => {
    await save(1, 'block');
    const res = await call({ rereview: true });
    expect(res.status).toBe(200);
    expect(readPlanReview(cwd, IDS.epicId, IDS.validateSlug).rereviewRequested).toBe(true);
    expect((await call({ rereview: true })).status).toBe(400);
  });

  test('rereview refused without a block, at round 2, or when released', async () => {
    await save(1, 'amend');
    const a = await call({ rereview: true });
    expect(a.status).toBe(400);
    expect(a.body.reason).toMatch(/block/);
    await save(2, 'block');
    const b = await call({ rereview: true });
    expect(b.status).toBe(400);
    expect(b.body.reason).toMatch(/round 2/);
    await call({ accepted: 0 });
    expect((await call({ rereview: true })).status).toBe(400);
  });

  describe('rereview and landed PRDs', () => {
    const block = (prd) => ({ ...review('block').prds[0], prd });
    const saveLanded = (prds, landed) => savePlanReviewResult({
      cwd, ...IDS, round: 1, reviewer: 'r', runId: 'x', model: 'm', review: { prds, planFindings: [] }, landed,
    });

    test('refused when the only block is on a landed PRD', async () => {
      await saveLanded([block('1-a'), { prd: '2-b', decision: 'ok', findings: [] }], ['1-a']);
      const res = await call({ rereview: true });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('rereview_refused');
      expect(res.body.reason).toBe('the latest review has no block decision on a PRD that has not landed');
      expect(readPlanReview(cwd, IDS.epicId, IDS.validateSlug).rereviewRequested).toBeUndefined();
    });

    test('accepted when a PRD that has not landed also has a block', async () => {
      await saveLanded([block('1-a'), block('2-b')], ['1-a']);
      expect((await call({ rereview: true })).status).toBe(200);
    });

    test.each([['missing', undefined], ['null', null], ['a string', '1-a']])('landed that is %s excludes nothing', async (_name, landed) => {
      await saveLanded([block('1-a')], landed);
      if (landed === undefined) {
        const file = planReviewPath(cwd, IDS.epicId, IDS.validateSlug);
        const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
        delete rec.reviews[0].landed;
        fs.writeFileSync(file, JSON.stringify(rec));
      }
      expect((await call({ rereview: true })).status).toBe(200);
    });

    test('refused when the only blocked PRD was auto-archived after the review was saved', async () => {
      writePrd('1-a.md', 'prds-archived');
      await saveLanded([block('1-a')], []);
      const res = await call({ rereview: true });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('rereview_refused');
      expect(res.body.reason).toBe('the latest review has no block decision on a PRD that has not landed');
      expect(readPlanReview(cwd, IDS.epicId, IDS.validateSlug).rereviewRequested).toBeUndefined();
    });

    test.each([
      ['the file is only in a timestamped archive folder', ['1-a'], [['1-a.md', 'prds-archived/2026-01-01T00-00-00Z']]],
      ['the file is in both prds/ and prds-archived/', ['1-a'], [['1-a.md', 'prds'], ['1-a.md', 'prds-archived']]],
      ['the archive holds only another number with the same bare name', ['1-a'], [['9-a.md', 'prds-archived']]],
      ['a second blocked PRD has not landed', ['1-a', '2-b'], [['1-a.md', 'prds-archived'], ['2-b.md', 'prds']]],
      // prds-archived/../x.md exists, so a path built from the raw value would match it.
      ['the blocked prd value is an unsafe path', ['../x'], [['../x.md', 'prds-archived']]],
      ['the blocked prd value is not a string', [7], [['7.md', 'prds-archived']]],
    ])('accepted when %s', async (_name, blocked, files) => {
      for (const [name, sub] of files) writePrd(name, sub);
      await saveLanded(blocked.map(block), []);
      expect((await call({ rereview: true })).status).toBe(200);
      expect(readPlanReview(cwd, IDS.epicId, IDS.validateSlug).rereviewRequested).toBe(true);
    });
  });

  test('rereview refused when no review exists', async () => {
    expect((await call({ rereview: true })).status).toBe(400);
  });

  test('a rejected entry without a reason is 400 and writes nothing', async () => {
    const res = await call({ accepted: 1, rejected: [{ finding: 'f', reason: '  ' }] });
    expect(res.status).toBe(400);
    expect(readPlanReview(cwd, IDS.epicId, IDS.validateSlug)).toBeNull();
  });

  test('unsafe ids are 400', async () => {
    expect((await call({ epicId: '../x' })).status).toBe(400);
    expect((await call({ validateSlug: '../../etc' })).status).toBe(400);
    expect((await call({ validateSlug: 'a/b' })).status).toBe(400);
  });

  describe('bad cwd', () => {
    const cases = () => [
      ['relative', 'relative/dir'],
      ['missing directory', path.join(cwd, 'nope', 'missing')],
      ['inside session-manager-operations', path.join(cwd, 'session-manager-operations', 'scheduler')],
    ];
    test.each([0, 1, 2])('case %i is 400 bad_cwd and writes nothing', async (i) => {
      const [, bad] = cases()[i];
      const res = await call({ cwd: bad, accepted: 1 });
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ ok: false, error: 'bad_cwd' });
      expect(readPlanReview(cwd, IDS.epicId, IDS.validateSlug)).toBeNull();
      expect(fs.existsSync(path.join(cwd, 'nope'))).toBe(false);
      expect(fs.existsSync(path.join(cwd, 'session-manager-operations', 'plan-records'))).toBe(false);
    });
  });

  describe('slug resolution', () => {
    beforeEach(() => { fs.rmSync(path.join(prdDir(), 'validate-x.md')); });

    test('bare slug resolves to the numbered PRD', async () => {
      writePrd('5013-validate-x.md');
      const res = await call({ accepted: 1 });
      expect(res.status).toBe(200);
      expect(res.body.validateSlug).toBe('5013-validate-x');
      expect(readPlanReview(cwd, IDS.epicId, '5013-validate-x').release.by).toBe('planner');
      expect(readPlanReview(cwd, IDS.epicId, 'validate-x')).toBeNull();
    });

    test('numbered slug in an archived timestamped folder is used as-is', async () => {
      writePrd('2026-11-27T00-00/5013-validate-x.md', 'prds-archived');
      const res = await call({ validateSlug: '5013-validate-x', accepted: 0 });
      expect(res.status).toBe(200);
      expect(res.body.validateSlug).toBe('5013-validate-x');
      expect(readPlanReview(cwd, IDS.epicId, '5013-validate-x')).not.toBeNull();
    });

    test('rereview with the bare slug flags the numbered-slug record', async () => {
      writePrd('5013-validate-x.md');
      await savePlanReviewResult({
        cwd, epicId: IDS.epicId, validateSlug: '5013-validate-x', round: 1, reviewer: 'r', runId: 'x', model: 'm', review: review('block'),
      });
      const res = await call({ rereview: true });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ ok: true, rereviewRequested: true });
      expect(readPlanReview(cwd, IDS.epicId, '5013-validate-x').rereviewRequested).toBe(true);
      expect(readPlanReview(cwd, IDS.epicId, 'validate-x')).toBeNull();
    });

    test('unknown slug is 404 and writes nothing', async () => {
      const res = await call({ accepted: 1 });
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ ok: false, error: 'unknown_plan' });
      expect(readPlanReview(cwd, IDS.epicId, IDS.validateSlug)).toBeNull();
    });

    test('two numbered matches is 400 ambiguous_plan', async () => {
      writePrd('1-validate-x.md');
      writePrd('2-validate-x.md');
      const res = await call({ accepted: 1 });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('ambiguous_plan');
      expect(res.body.candidates).toEqual(['1-validate-x', '2-validate-x']);
      expect(readPlanReview(cwd, IDS.epicId, IDS.validateSlug)).toBeNull();
    });
  });
});
