'use strict';

// Run: timeout 300 npx vitest run src/main/__tests__/scheduler-plan-review-harvest.test.cjs
import { beforeAll, beforeEach, afterEach, describe, expect, test, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { clearMainModuleCache } = require('./_helpers/schedulerHarness.cjs');

const EPIC = 'abc123';
let notifyOriginatingTab;
let harvestPlanReview;
let readPlanReview;
let recordPlanRelease;
let cwd;

const rows = () => [
  { slug: '10-a', cwd, status: 'pending' },
  { slug: '11-b', cwd, status: 'pending' },
  { slug: '12-validate', cwd, status: 'pending', agentType: 'validator', planReview: 'required', dependsOn: ['10-a', '11-b'] },
];
const reviewJob = (over = {}) => ({
  slug: '13-plan-review-validate', cwd, status: 'completed', agentType: 'plan-reviewer', runId: 'r1', epicId: EPIC, ...over,
});
const okReview = {
  prds: [{ prd: '10-a', decision: 'ok', findings: [] }, { prd: '11-b', decision: 'ok', findings: [] }],
  planFindings: [],
};
const amendReview = {
  prds: [
    { prd: '10-a', decision: 'ok', findings: [] },
    { prd: '11-b', decision: 'amend', findings: [{ severity: 'Important', check: 'edge-case', text: 'misses empty input', suggestedEdit: 'add an AC for empty input' }] },
  ],
  planFindings: [],
};

async function run(job, structured, sendPrompt, readModelFromLog = () => null, planRows = rows()) {
  await notifyOriginatingTab(job, {
    parsePrdRaw: async () => ({ sourcePromptId: EPIC }),
    loadSessions: async () => ({ tabs: [] }),
    sendPrompt,
    appendResponseEvent: async () => true,
    appendTranscriptTurn: async () => {},
    readResultFromLog: () => 'x',
    readStructuredFromLog: () => structured,
    readModelFromLog,
    scheduleSettle: () => {},
    planReviewRows: planRows,
  });
}
const digests = (send) => send.mock.calls.filter((c) => c[2] && c[2].heldKind === 'scheduler-notice');

describe('plan review harvest', () => {
  let extractModelFromLog;
  beforeAll(() => {
    clearMainModuleCache();
    ({ notifyOriginatingTab, harvestPlanReview, extractModelFromLog } = require('../scheduler.cjs'));
    ({ readPlanReview, recordPlanRelease } = require('../lib/scheduler/planReviewStore.cjs'));
  });
  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-harvest-'));
    fs.mkdirSync(path.join(cwd, 'session-manager-operations'), { recursive: true });
  });
  afterEach(() => { fs.rmSync(cwd, { recursive: true, force: true }); });

  test('all-ok review auto-releases and says so', async () => {
    const send = vi.fn();
    await run(reviewJob(), okReview, send);
    const rec = readPlanReview(cwd, EPIC, '12-validate');
    expect(rec.release.by).toBe('auto');
    expect(rec.release.accepted).toBe(0);
    const [epic, text, opts] = digests(send)[0];
    expect(epic).toBe(EPIC);
    expect(text.split('\n')[0]).toBe('PLAN REVIEWED: 12-validate (round 1)');
    expect(text).toContain('released automatically');
    expect(opts.origin).toBe('scheduler');
  });

  test('amend review lists findings and the release call, no release', async () => {
    const send = vi.fn();
    await run(reviewJob(), amendReview, send);
    const rec = readPlanReview(cwd, EPIC, '12-validate');
    expect(rec.release).toBeNull();
    expect(rec.reviews).toHaveLength(1);
    const text = digests(send)[0][1];
    expect(text).toContain('11-b: amend');
    expect(text).toContain('[Important] edge-case: misses empty input');
    expect(text).toContain('add an AC for empty input');
    expect(text).toContain('scheduler_update_prd');
    expect(text).toContain('scheduler_release_plan');
  });

  test('malformed output releases as review-failed', async () => {
    const send = vi.fn();
    await run(reviewJob(), { nonsense: true }, send);
    const rec = readPlanReview(cwd, EPIC, '12-validate');
    expect(rec.release.by).toBe('timeout');
    expect(rec.release.rejected[0].reason).toBe('review-failed');
    expect(digests(send)[0][1]).toContain('review-failed');
  });

  test('missing output releases too', async () => {
    const send = vi.fn();
    await run(reviewJob(), null, send);
    expect(readPlanReview(cwd, EPIC, '12-validate').release.by).toBe('timeout');
    expect(digests(send)).toHaveLength(1);
  });

  test('the digest is sent once per round, across repeats', async () => {
    const send = vi.fn();
    await run(reviewJob(), amendReview, send);
    await run(reviewJob(), amendReview, send);
    expect(digests(send)).toHaveLength(1);
    expect(readPlanReview(cwd, EPIC, '12-validate').reviews).toHaveLength(1);
    expect(readPlanReview(cwd, EPIC, '12-validate').digestSent).toEqual([{ round: 1, kind: 'reviewed' }]);
  });

  test('needs_review reviewer is harvested as review-failed, one digest, deduped on repeat', async () => {
    const send = vi.fn();
    await run(reviewJob({ status: 'needs_review' }), null, send);
    const rec = readPlanReview(cwd, EPIC, '12-validate');
    expect(rec.release.by).toBe('timeout');
    expect(rec.release.rejected[0].reason).toBe('review-failed');
    expect(digests(send)).toHaveLength(1);
    expect(digests(send)[0][1]).toContain('review-failed');
    expect(digests(send)[0][1]).toContain('reviewer needs_review');
    await run(reviewJob({ status: 'needs_review' }), null, send);
    expect(digests(send)).toHaveLength(1);
  });

  test('needs_review reviewer output is not parsed (completed-only rule): still review-failed', async () => {
    const send = vi.fn();
    await run(reviewJob({ status: 'needs_review' }), amendReview, send);
    const rec = readPlanReview(cwd, EPIC, '12-validate');
    expect(rec.release.rejected[0].reason).toBe('review-failed');
    expect(digests(send)).toHaveLength(1);
    expect(digests(send)[0][1]).toContain('reviewer needs_review');
  });

  test('review-failed harvest then late valid harvest: review saved, one late digest, release unchanged', async () => {
    const send = vi.fn();
    await run(reviewJob({ status: 'needs_review' }), null, send);
    const before = readPlanReview(cwd, EPIC, '12-validate').release;
    await run(reviewJob(), amendReview, send);
    const rec = readPlanReview(cwd, EPIC, '12-validate');
    expect(rec.reviews).toHaveLength(1);
    expect(rec.release).toEqual(before);
    expect(digests(send)).toHaveLength(2);
    const text = digests(send)[1][1];
    expect(text.split('\n')[0]).toBe('PLAN REVIEWED (late): 12-validate (round 1)');
    expect(text).toContain('[Important] edge-case: misses empty input');
    expect(rec.digestSent).toEqual([{ round: 1, kind: 'late' }]);
    await run(reviewJob(), amendReview, send);
    expect(digests(send)).toHaveLength(2);
    expect(readPlanReview(cwd, EPIC, '12-validate').reviews).toHaveLength(1);
  });

  test('a valid harvest repeated is skipped', async () => {
    const send = vi.fn();
    await run(reviewJob(), okReview, send);
    await run(reviewJob(), okReview, send);
    expect(digests(send)).toHaveLength(1);
    expect(readPlanReview(cwd, EPIC, '12-validate').reviews).toHaveLength(1);
  });

  test('model comes from the log result event modelUsage key', async () => {
    const log = path.join(cwd, 'run.log');
    fs.writeFileSync(log, [
      JSON.stringify({ type: 'system', model: 'x' }),
      JSON.stringify({ type: 'result', modelUsage: { 'claude-sonnet-5-5': { inputTokens: 1 } } }),
    ].join('\n') + '\n');
    expect(extractModelFromLog(log)).toBe('claude-sonnet-5-5');
    await run(reviewJob({ model: 'sonnet' }), okReview, vi.fn(), (p) => extractModelFromLog(log));
    expect(readPlanReview(cwd, EPIC, '12-validate').reviews[0].model).toBe('claude-sonnet-5-5');
  });

  test('a log without modelUsage falls back to the spawn model', async () => {
    const log = path.join(cwd, 'run.log');
    fs.writeFileSync(log, JSON.stringify({ type: 'result', structured_output: {} }) + '\n');
    expect(extractModelFromLog(log)).toBeNull();
    await run(reviewJob({ model: 'sonnet' }), okReview, vi.fn(), () => extractModelFromLog(log));
    expect(readPlanReview(cwd, EPIC, '12-validate').reviews[0].model).toBe('sonnet');
  });

  test('no modelUsage and no job model falls back to the run meta.json model', async () => {
    const schedulerPaths = require('../lib/scheduler/schedulerPaths.cjs');
    const runId = `meta-test-${process.pid}-${Date.now()}`;
    const job = reviewJob({ runId });
    const runDir = path.join(schedulerPaths.runsDir(), runId);
    fs.mkdirSync(runDir, { recursive: true });
    try {
      fs.writeFileSync(path.join(runDir, `${job.slug}.meta.json`), JSON.stringify({ model: 'claude-haiku-5-5' }));
      await run(job, okReview, vi.fn(), () => null);
      expect(readPlanReview(cwd, EPIC, '12-validate').reviews[0].model).toBe('claude-haiku-5-5');
    } finally {
      fs.rmSync(runDir, { recursive: true, force: true });
    }
  });

  // Self 1774/1775: the architect archived a PRD and dropped it from the plan's
  // dependsOn while the review ran; the reviewer (pinned to the spawn-time
  // members by its --json-schema) still listed it, and the whole review was
  // thrown away as review-failed.
  test('a PRD archived during the review: remaining findings are kept and gate dispatch', async () => {
    const send = vi.fn();
    const shrunk = [
      { slug: '10-a', cwd, status: 'pending' },
      { slug: '11-b', cwd, status: 'cancelled', archived: true },
      { slug: '12-validate', cwd, status: 'pending', agentType: 'validator', planReview: 'required', dependsOn: ['10-a'] },
    ];
    const review = {
      prds: [
        { prd: '10-a', decision: 'amend', findings: [{ severity: 'Critical', check: 'edge-case', text: 'kept finding', suggestedEdit: 'fix it' }] },
        { prd: '11-b', decision: 'block', findings: [{ severity: 'Critical', check: 'edge-case', text: 'stale finding' }] },
      ],
      planFindings: [],
    };
    await run(reviewJob(), review, send, () => null, shrunk);
    const rec = readPlanReview(cwd, EPIC, '12-validate');
    expect(rec.release).toBeNull();
    expect(rec.reviews).toHaveLength(1);
    expect(rec.reviews[0].review.prds.map((p) => p.prd)).toEqual(['10-a']);
    const text = digests(send)[0][1];
    expect(text).not.toContain('review-failed');
    expect(text).toContain('kept finding');
    expect(text).not.toContain('stale finding');
    expect(text).toContain('Findings for 11-b were dropped');
  });

  test('a PRD archived during an all-ok review still auto-releases', async () => {
    const send = vi.fn();
    const shrunk = [
      { slug: '10-a', cwd, status: 'pending' },
      { slug: '12-validate', cwd, status: 'pending', agentType: 'validator', planReview: 'required', dependsOn: ['10-a'] },
    ];
    await run(reviewJob(), okReview, send, () => null, shrunk);
    expect(readPlanReview(cwd, EPIC, '12-validate').release.by).toBe('auto');
  });

  test('a review-failed digest carries the reviewer raw findings and the log path', async () => {
    const send = vi.fn();
    // Missing a current member -> still rejected, but the output is handed over.
    const partial = { prds: [{ prd: '10-a', decision: 'block', findings: [{ severity: 'Critical', check: 'edge-case', text: 'raw finding text' }] }], planFindings: [] };
    await run(reviewJob(), partial, send);
    expect(readPlanReview(cwd, EPIC, '12-validate').release.rejected[0].reason).toBe('review-failed');
    const text = digests(send)[0][1];
    expect(text).toContain('prds: missing 11-b');
    expect(text).toContain('raw finding text');
    expect(text).toContain("reviewer's raw output");
  });

  describe('members that landed, left the plan or are running', () => {
    const DROPPED = 'were dropped: no longer in the plan';
    const validateRow = (over = {}) => ({ slug: '12-validate', cwd, status: 'pending', agentType: 'validator', planReview: 'required', dependsOn: ['10-a', '11-b'], ...over });
    const row = (slug, status, over = {}) => ({ slug, cwd, status, ...over });
    const landedA = () => row('10-a', 'completed', { runId: 'x' });
    const bad = (prd) => ({ prd, decision: 'amend', findings: [{ severity: 'Critical', check: 'edge-case', text: `${prd} finding`, suggestedEdit: `edit ${prd}` }] });
    const ok = (prd) => ({ prd, decision: 'ok', findings: [] });
    const review = (...prds) => ({ prds, planFindings: [] });
    const harvest = async (rowsIn, structured, { job = reviewJob(), ...deps } = {}) => {
      const send = vi.fn();
      await harvestPlanReview(job, EPIC, null, { rows: rowsIn, readStructured: () => structured, readModel: () => 'm', sendPrompt: send, ...deps });
      return { send, text: send.mock.calls[0]?.[1], rec: readPlanReview(cwd, EPIC, '12-validate') };
    };
    const epicDir = (...p) => path.join(cwd, 'session-manager-operations', 'scheduler', 'epics', EPIC, ...p);
    const writePrd = (dir, slug, text = 'x') => {
      fs.mkdirSync(epicDir(dir), { recursive: true });
      fs.writeFileSync(epicDir(dir, `${slug}.md`), text);
    };
    const writeHistory = (entry) => {
      const file = require('../lib/scheduler/queueStore.cjs').projectHistoryPath(cwd);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify(entry)}\n`);
    };
    const expectLanded = (text, slug) => {
      const section = text.slice(text.indexOf('\nAlready landed'));
      expect(section.startsWith('\nAlready landed')).toBe(true);
      expect(section).toContain('new fix PRD');
      expect(section).toContain('scheduler_update_prd can no longer change them');
      expect(section).toContain(`[Critical] edge-case: ${slug} finding`);
      expect(section).toContain(`suggested edit: edit ${slug}`);
    };

    test('amend: a completed row with a runId is listed as landed and saved', async () => {
      const { text, rec } = await harvest([landedA(), row('11-b', 'pending'), validateRow()], review(bad('10-a'), bad('11-b')));
      expectLanded(text, '10-a');
      expect(text.indexOf('11-b: amend')).toBeLessThan(text.indexOf('Already landed'));
      expect(text).toContain('scheduler_release_plan');
      expect(text).not.toContain(DROPPED);
      expect(rec.release).toBeNull();
      expect(rec.reviews[0].review.prds.map((p) => p.prd)).toEqual(['11-b', '10-a']);
      expect(rec.reviews[0].landed).toEqual(['10-a']);
    });

    test('ok: landed findings do not stop the auto-release and are still listed', async () => {
      const { text, rec } = await harvest([landedA(), row('11-b', 'pending'), validateRow()], review(bad('10-a'), ok('11-b')));
      expect(rec.release.by).toBe('auto');
      expect(text).toContain('Every PRD still waiting is ok');
      expectLanded(text, '10-a');
    });

    test('late: landed findings are listed', async () => {
      const rowsIn = [landedA(), row('11-b', 'pending'), validateRow()];
      await harvest(rowsIn, null, { job: reviewJob({ status: 'failed' }) });
      const { text, rec } = await harvest(rowsIn, review(bad('10-a'), ok('11-b')));
      expect(text).toContain('PLAN REVIEWED (late): 12-validate (round 1)');
      expectLanded(text, '10-a');
      expect(rec.release.by).toBe('timeout');
    });

    test('no section when the landed member has no findings', async () => {
      const { text, rec } = await harvest([landedA(), row('11-b', 'pending'), validateRow()], review(ok('10-a'), bad('11-b')));
      expect(text).not.toContain('Already landed');
      expect(text).not.toContain(DROPPED);
      expect(rec.reviews[0].landed).toEqual(['10-a']);
    });

    test.each([
      ['a completed history record with a runId', () => writeHistory({ slug: '10-a', status: 'completed', runId: 'x', cwd })],
      ['a PRD file directly in prds-archived', () => writePrd('prds-archived', '10-a')],
    ])('no live row, landed by %s', async (_n, seed) => {
      seed();
      const { text } = await harvest([row('11-b', 'pending'), validateRow()], review(bad('10-a'), ok('11-b')));
      expectLanded(text, '10-a');
      expect(text).not.toContain(DROPPED);
    });

    const manualArchive = () => writePrd('prds-archived/2026-12-24T00-00-00', '10-a');
    test.each([
      ['no row and no trace', () => [], () => {}],
      ['a cancelled member row', () => [row('10-a', 'failed', { runId: 'x', cancelledAt: '2026-12-24T00:00:00Z' })], () => {}],
      ['an unlinked pending row', () => [row('10-a', 'pending')], () => {}, ['11-b']],
      ['a manual archive: completed row, no runId', () => [row('10-a', 'completed')], manualArchive],
      ['a manual archive: history record without runId', () => [], () => {
        writeHistory({ slug: '10-a', status: 'completed', runId: null, cwd });
        manualArchive();
      }],
      ['another PRD with the same bare slug in prds-archived', () => [], () => writePrd('prds-archived', '7-a')],
    ])('did not land: %s', async (_n, extra, seed, dependsOn = ['10-a', '11-b']) => {
      seed();
      const { text, rec } = await harvest([...extra(), row('11-b', 'pending'), validateRow({ dependsOn })], review(bad('10-a'), bad('11-b')));
      expect(text).toContain(`Findings for 10-a ${DROPPED}`);
      expect(text).not.toContain('Already landed');
      expect(text).not.toContain('10-a finding');
      expect(rec.reviews[0].review.prds.map((p) => p.prd)).toEqual(['11-b']);
    });

    test('a throwing landed lookup lists the entry, never drops it', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { text } = await harvest([row('11-b', 'pending'), validateRow()], review(bad('10-a'), ok('11-b')), { landedSlugs: async () => { throw new Error('boom'); } });
      err.mockRestore();
      expectLanded(text, '10-a');
      expect(text).not.toContain(DROPPED);
    });

    test('a running member stays in the per-PRD list, marked', async () => {
      const { text, rec } = await harvest([row('10-a', 'running', { runId: 'x' }), row('11-b', 'pending'), validateRow()], review(bad('10-a'), ok('11-b')));
      expect(text).toContain('10-a: amend (running: scheduler_update_prd refuses it; queue a fix PRD after it lands)');
      expect(text).toContain('11-b: ok\n');
      expect(text).not.toContain('Already landed');
      expect(rec.release).toBeNull();
    });

    test.each(['completed', 'running'])('no member is waiting (the other one is %s): auto release, plan findings feed a fix PRD', async (status) => {
      const { text, rec } = await harvest([landedA(), row('11-b', status, { runId: 'y' }), validateRow()], {
        prds: [bad('10-a'), bad('11-b')],
        planFindings: [{ severity: 'Important', check: 'depends-on', text: 'plan level gap' }],
      });
      expect(rec.release.by).toBe('auto');
      expect(text).toContain('Plan findings (input for a fix PRD):\n  - [Important] depends-on: plan level gap');
      expect(text).toContain('11-b finding');
      expect(text).not.toContain('scheduler_release_plan');
      expect(text).not.toContain('before the PRDs dispatch');
      expect(text).not.toMatch(/wait/i);
      expectLanded(text, '10-a');
    });

    const reviewPrd = () => {
      const { buildPlanReviewInput } = require('../lib/epic/planReviewInput.cjs');
      const { acceptanceCriteria } = buildPlanReviewInput({ epicId: EPIC, cwd, validateSlug: '12-validate', members: [{ slug: '10-a' }, { slug: '11-b' }] });
      return `# Goal\n\nreview.\n\n# Acceptance criteria\n\n${acceptanceCriteria.map((c, i) => `- [ ] ac-${i + 1}: ${c}`).join('\n')}\n\n# Gate\n`;
    };

    test.each(['prds', 'prds-archived'])('validate row gone: harvested from the job PRD in %s', async (dir) => {
      writePrd(dir, '13-plan-review-validate', reviewPrd());
      const { send, text, rec } = await harvest([landedA(), row('11-b', 'pending')], review(bad('10-a'), bad('11-b')));
      expect(send).toHaveBeenCalledTimes(1);
      expect(text.split('\n')[0]).toBe('PLAN REVIEWED: 12-validate (round 1)');
      expect(text).toContain('11-b: amend');
      expect(text).not.toContain('scheduler_release_plan');
      expectLanded(text, '10-a');
      expect(rec.reviews).toHaveLength(1);
    });

    test('validate row gone, round 2 comes from the job slug', async () => {
      const { text, rec } = await harvest([row('11-b', 'pending')], review(ok('11-b')), { job: reviewJob({ slug: '14-plan-review-validate-r2' }), readPrdText: async () => reviewPrd() });
      expect(text.split('\n')[0]).toBe('PLAN REVIEWED: 12-validate (round 2)');
      expect(rec.round).toBe(2);
    });

    test('validate row gone and no readable PRD: console.error, nothing sent', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { send, rec } = await harvest([row('11-b', 'pending')], review(ok('11-b')));
      const calls = [...err.mock.calls];
      err.mockRestore();
      expect(calls).toContainEqual(['[scheduler] harvestPlanReview: no validate row for', '13-plan-review-validate']);
      expect(send).not.toHaveBeenCalled();
      expect(rec).toBeNull();
    });

    test.each([
      ['amend', () => review(bad('10-a'), bad('11-b'))],
      ['ok', () => review(bad('10-a'), ok('11-b'))],
    ])('released earlier, %s review: after-release head, release unchanged', async (_n, make) => {
      const { release } = await recordPlanRelease({ cwd, epicId: EPIC, validateSlug: '12-validate', by: 'timeout' });
      const { text, rec } = await harvest([landedA(), row('11-b', 'pending'), validateRow()], make());
      expect(text.split('\n')[0]).toBe('PLAN REVIEWED (after release): 12-validate (round 1)');
      expect(text).not.toContain('scheduler_release_plan');
      expect(text).not.toContain('before the PRDs dispatch');
      expect(text).not.toMatch(/wait/i);
      expect(text).not.toContain('released automatically');
      expectLanded(text, '10-a');
      expect(rec.release).toEqual(release);
      expect(rec.reviews).toHaveLength(1);
    });
  });

  describe('where the digest goes', () => {
    const HANDLER = '70-report-reviewed-x';
    const JOB = '13-plan-review-validate';
    let chatReportStore;
    let prevHome;
    beforeEach(() => {
      // After the outer cache clear, so this is the scheduler's own instance.
      chatReportStore = require('../lib/epic/chatReportStore.cjs');
      prevHome = process.env.SM_SCHEDULER_HOME;
      process.env.SM_SCHEDULER_HOME = path.join(cwd, 'scheduler-home');
      fs.mkdirSync(process.env.SM_SCHEDULER_HOME);
      const index = require('../lib/epic/epicMint.cjs').activeIndexPath(cwd);
      fs.mkdirSync(path.dirname(index), { recursive: true });
      fs.writeFileSync(index, JSON.stringify({ sessions: { [EPIC]: { id: EPIC, status: 'active', claudeSessionId: 'claude-1' } }, events: {} }));
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      if (prevHome === undefined) delete process.env.SM_SCHEDULER_HOME;
      else process.env.SM_SCHEDULER_HOME = prevHome;
    });
    const harvest = async (structured, { cold = true, planRows = rows(), answer = { disposition: 'sent' }, ...over } = {}) => {
      const send = vi.fn(async () => answer);
      const createPrd = vi.fn(async () => ({ ok: true, filename: `${HANDLER}.md` }));
      const appendEvent = vi.fn(async () => true);
      await harvestPlanReview(reviewJob(), EPIC, null, {
        rows: planRows, readStructured: () => structured, readModel: () => 'm', sendPrompt: send,
        reportDeps: { readCacheState: () => ({ cold }), createPrd, appendEvent, ...over },
      });
      return { send, createPrd, appendEvent };
    };
    // Where the digest went. Each test asserts it itself, so lint:test-smells sees the check.
    const routeOf = ({ send, createPrd }) => ({
      sent: send.mock.calls,
      prdsCreated: createPrd.mock.calls.length,
      handled: chatReportStore.findByHandler(HANDLER),
      noted: chatReportStore.findByHandler(JOB),
      chatNotes: chatReportStore.notesFor('claude-1').text,
    });
    const sentToChat = () => ({
      sent: [[EPIC, expect.stringContaining('PLAN REVIEWED: 12-validate (round 1)'), {
        origin: 'scheduler', heldKind: 'scheduler-notice', cwd, sessionId: 'claude-1',
      }]],
      prdsCreated: 0,
      handled: null,
      noted: null,
      chatNotes: '',
    });
    const HANDED_OFF = {
      sent: [],
      prdsCreated: 1,
      handled: expect.objectContaining({ sessionId: 'claude-1', kind: 'reviewed', state: 'handling' }),
      noted: null,
      chatNotes: expect.stringContaining(`still being handled by job ${HANDLER}`),
    };

    test('amend to a cold chat: a fresh session handles it', async () => {
      expect(routeOf(await harvest(amendReview))).toEqual(HANDED_OFF);
    });

    test.each([['amend', amendReview], ['ok', okReview]])('%s to a warm chat: sent to the chat', async (_n, review) => {
      expect(routeOf(await harvest(review, { cold: false }))).toEqual(sentToChat());
    });

    test.each([['amend', amendReview], ['ok', okReview]])('%s with SM_FRESH_REPORTS=0: sent to the chat', async (_n, review) => {
      vi.stubEnv('SM_FRESH_REPORTS', '0');
      expect(routeOf(await harvest(review))).toEqual(sentToChat());
    });

    test('ok to a busy chat: sent to the chat', async () => {
      expect(routeOf(await harvest(okReview, { isBusy: (id) => id === EPIC }))).toEqual(sentToChat());
    });

    test.each([['released by this harvest', false], ['released earlier', true]])('ok to a cold chat, %s: an event and a note, no job and no turn', async (_n, early) => {
      if (early) await recordPlanRelease({ cwd, epicId: EPIC, validateSlug: '12-validate', by: 'timeout' });
      const { send, createPrd, appendEvent } = await harvest(okReview);
      expect(send).not.toHaveBeenCalled();
      expect(createPrd).not.toHaveBeenCalled();
      expect(appendEvent.mock.calls).toEqual([[cwd, EPIC, expect.stringContaining('PLAN REVIEWED'), { prdSlug: JOB }]]);
      const entry = chatReportStore.findByHandler(JOB);
      expect(entry).toMatchObject({ sessionId: 'claude-1', kind: 'reviewed', state: 'noted' });
      expect(entry.summary).toMatch(/^[^\n]*12-validate[^\n]*$/);
      expect(chatReportStore.notesFor('claude-1').text).toContain(entry.summary);
    });

    test('ok to a cold chat whose note cannot be written: delivered once, no entry left behind', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { chatReportsPath } = require('../lib/scheduler/schedulerPaths.cjs');
      // A summary makes only the write of a noted entry fail; the hand-off can still be stored.
      const rename = fs.renameSync;
      const write = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (to === chatReportsPath() && fs.readFileSync(from, 'utf8').includes('"summary"')) throw new Error('disk full');
        return rename(from, to);
      });
      const out = await harvest(okReview);
      const failedWrites = write.mock.results.filter((r) => r.type === 'throw').length;
      write.mockRestore();
      err.mockRestore();
      expect(failedWrites).toBe(1);
      expect(routeOf(out)).toEqual(HANDED_OFF);
    });

    test('an unconfirmed digest is kept in the held-turn store', async () => {
      const answer = { disposition: 'unconfirmed', reason: 'timeout', requestId: 'r1' };
      const { send } = await harvest(amendReview, { cold: false, answer });
      expect(send).toHaveBeenCalledTimes(1);
      const { heldSchedulerTurnsPath } = require('../lib/scheduler/schedulerPaths.cjs');
      expect(JSON.parse(fs.readFileSync(heldSchedulerTurnsPath(), 'utf8')).entries).toEqual([expect.objectContaining({
        tabId: EPIC, kind: 'scheduler-notice', prompt: send.mock.calls[0][1], sessionId: 'claude-1', cwd,
        reason: 'unconfirmed-send', lastAttempt: expect.objectContaining({ requestId: 'r1' }),
      })]);
    });

    describe('when digestSent is written', () => {
      const MARK = [{ round: 1, kind: 'reviewed' }];
      const record = () => readPlanReview(cwd, EPIC, '12-validate');
      const held = () => require('../lib/scheduler/heldSchedulerTurns.cjs');
      const failStore = () => vi.spyOn(held(), 'begin').mockImplementation(() => { throw new Error('disk full'); });
      const stopMark = () => {
        const file = require('../lib/scheduler/planReviewStore.cjs').planReviewPath(cwd, EPIC, '12-validate');
        const { digestSent, ...rest } = record();
        expect(digestSent).toEqual(MARK);
        fs.writeFileSync(file, JSON.stringify(rest));
      };
      const drainLater = async () => {
        vi.useFakeTimers({ now: Date.now() + 11 * 60_000, toFake: ['Date'] });
        const send = vi.fn(async () => ({ disposition: 'sent' }));
        await held().drain({ send });
        await held().drain({ send });
        return send.mock.calls;
      };
      beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });
      afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

      test('it is on disk before the send starts, and a release during the send survives', async () => {
        let atSend;
        const send = vi.fn(async () => {
          atSend = record().digestSent;
          await recordPlanRelease({ cwd, epicId: EPIC, validateSlug: '12-validate', by: 'planner' });
          return { disposition: 'refused', reason: 'completed' };
        });
        await harvest(amendReview, { cold: false, sendPrompt: send });
        expect(atSend).toEqual(MARK);
        expect(record().release.by).toBe('planner');
        expect(record().digestSent).toEqual([]);
      });

      test.each([
        ['the refusal is final', { disposition: 'refused', reason: 'completed' }, () => {}],
        ['the store failed and the chat refused', { disposition: 'refused', reason: 'busy' }, failStore],
        ['the store failed and nothing answered', { disposition: 'unconfirmed', reason: 'timeout' }, failStore],
      ])('%s: one event, no mark, and a second harvest sends the digest', async (_n, answer, arrange) => {
        arrange();
        const { appendEvent } = await harvest(amendReview, { cold: false, answer });
        expect(appendEvent).toHaveBeenCalledTimes(1);
        const [eventCwd, epicId, text] = appendEvent.mock.calls[0];
        expect([eventCwd, epicId]).toEqual([cwd, EPIC]);
        expect(text).toContain('was not delivered');
        expect(text).toContain('not resent automatically');
        expect(text).toContain('12-validate');
        expect(text).toContain(require('../lib/scheduler/planReviewStore.cjs').planReviewPath(cwd, EPIC, '12-validate'));
        expect(record().digestSent ?? []).toEqual([]);

        vi.restoreAllMocks();
        const again = await harvest(amendReview, { cold: false });
        expect(again.send).toHaveBeenCalledTimes(1);
        expect(again.appendEvent).not.toHaveBeenCalled();
        expect(record().digestSent).toEqual(MARK);
      });

      test.each([['amend', 1, 0], ['block', 0, 1]])('a cold chat and a review with %s: %i job(s), %i chat turn(s)', async (decision, jobs, turns) => {
        const review = { ...amendReview, prds: amendReview.prds.map((p) => (p.decision === 'amend' ? { ...p, decision } : p)) };
        const { send, createPrd } = await harvest(review);
        expect(createPrd).toHaveBeenCalledTimes(jobs);
        expect(send).toHaveBeenCalledTimes(turns);
      });

      test('an undelivered late digest leaves no entry for its round', async () => {
        const send = vi.fn(async () => ({ disposition: 'sent' }));
        await harvestPlanReview(reviewJob({ status: 'failed' }), EPIC, null, { rows: rows(), sendPrompt: send, reportDeps: { readCacheState: () => ({ cold: false }) } });
        expect(record().digestSent).toEqual([{ round: 1, kind: 'review-failed' }]);
        await harvest(amendReview, { cold: false, answer: { disposition: 'refused', reason: 'completed' } });
        expect(record().digestSent).toEqual([]);
        expect((await harvest(amendReview, { cold: false })).send).toHaveBeenCalledTimes(1);
      });

      test('the store failed but the chat took it: marked after the send', async () => {
        failStore();
        let atSend;
        const { appendEvent } = await harvest(amendReview, { cold: false, sendPrompt: async () => { atSend = record().digestSent; return { disposition: 'sent' }; } });
        expect(atSend).toBeUndefined();
        expect(record().digestSent).toEqual(MARK);
        expect(appendEvent).not.toHaveBeenCalled();
      });

      test.each([['warm', false], ['cold', true]])('a stop after the ok note and before the mark: a second harvest to a %s chat only marks', async (_n, cold) => {
        // ok with a finding, on a member that lands before the second harvest.
        const review = { ...okReview, prds: [{ prd: '10-a', decision: 'ok', findings: [{ severity: 'Minor', check: 'edge-case', text: 'nit' }] }, okReview.prds[1]] };
        await harvest(review);
        stopMark();
        const planRows = rows().map((r) => (r.slug === '10-a' ? { ...r, status: 'completed', runId: 'x' } : r));
        const { send, createPrd, appendEvent } = await harvest(review, { cold, planRows });
        expect(send).not.toHaveBeenCalled();
        expect(createPrd).not.toHaveBeenCalled();
        expect(appendEvent).not.toHaveBeenCalled();
        expect(record().digestSent).toEqual(MARK);
      });

      test('an app stop after the store write and before the send: the drain delivers it once', async () => {
        const send = vi.fn();
        await new Promise((stopped) => {
          void harvest(amendReview, { sendPrompt: send, isQueuePaused: () => { stopped(); return new Promise(() => {}); } });
        });
        expect(send).not.toHaveBeenCalled();
        const calls = await drainLater();
        expect(calls).toHaveLength(1);
        expect(calls[0][1]).toContain('PLAN REVIEWED: 12-validate (round 1)');
        const again = await harvest(amendReview, { cold: false });
        expect(again.send).not.toHaveBeenCalled();
        // Stored until its turn is spawned, and not sent again.
        expect(held().entriesFor(EPIC).map((e) => held().isWaiting(e))).toEqual([true]);
      });
    });

    test('ok with landed findings to a cold chat: a fresh session handles it', async () => {
      const planRows = rows().map((r) => (r.slug === '10-a' ? { ...r, status: 'completed', runId: 'x' } : r));
      const review = {
        prds: [
          { prd: '10-a', decision: 'amend', findings: [{ severity: 'Critical', check: 'edge-case', text: 'landed gap' }] },
          { prd: '11-b', decision: 'ok', findings: [] },
        ],
        planFindings: [],
      };
      expect(routeOf(await harvest(review, { planRows }))).toEqual(HANDED_OFF);
      expect(readPlanReview(cwd, EPIC, '12-validate').release.by).toBe('auto');
      expect(chatReportStore.findByHandler(HANDLER).prompt).toContain('landed gap');
    });
  });

  describe('two Sessions with a plan of the same bare name', () => {
    const OTHER = 'def456';
    const member = (slug, sourcePromptId) => ({ slug, cwd, status: 'pending', sourcePromptId });
    const validate = (slug, sourcePromptId, dependsOn) => ({ ...member(slug, sourcePromptId), agentType: 'validator', planReview: 'required', dependsOn });
    const sessionA = () => [member('10-a-x', OTHER), member('11-b-x', OTHER), validate('13-validate', OTHER, ['10-a-x', '11-b-x'])];
    const membersB = () => [member('20-a-y', EPIC), member('21-b-y', EPIC)];
    const okB = { prds: ['20-a-y', '21-b-y'].map((prd) => ({ prd, decision: 'ok', findings: [] })), planFindings: [] };
    const jobB = (over = {}) => reviewJob({ slug: '24-plan-review-validate', sourcePromptId: EPIC, ...over });
    const harvestB = async (rowsIn, deps = {}, job = jobB()) => {
      const send = vi.fn();
      await harvestPlanReview(job, EPIC, null, { rows: rowsIn, readStructured: () => okB, readModel: () => 'm', sendPrompt: send, ...deps });
      return send;
    };
    const expectOnlyB = (send) => {
      const rec = readPlanReview(cwd, EPIC, '23-validate');
      expect(rec.reviews).toHaveLength(1);
      const { planReviewPath } = require('../lib/scheduler/planReviewStore.cjs');
      const file = planReviewPath(cwd, EPIC, '23-validate');
      expect(path.basename(file)).toBe('23-validate.plan-review.json');
      expect(fs.existsSync(file)).toBe(true);
      expect(fs.existsSync(planReviewPath(cwd, EPIC, '13-validate'))).toBe(false);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][0]).toBe(EPIC);
      expect(send.mock.calls[0][1].split('\n')[0]).toBe('PLAN REVIEWED: 23-validate (round 1)');
      return rec;
    };

    test.each([
      ['its sourcePromptId', EPIC],
      ['the harvest epicId when the job has no sourcePromptId', undefined],
    ])("the job's own plan is harvested, by %s", async (_n, sourcePromptId) => {
      const send = await harvestB([...sessionA(), ...membersB(), validate('23-validate', EPIC, ['20-a-y', '21-b-y'])], {}, jobB({ sourcePromptId }));
      expect(expectOnlyB(send).release.by).toBe('auto');
    });

    test("own validate row gone: the job PRD names the plan, not the other Session's row", async () => {
      const { buildPlanReviewInput } = require('../lib/epic/planReviewInput.cjs');
      const { acceptanceCriteria } = buildPlanReviewInput({ epicId: EPIC, cwd, validateSlug: '23-validate', members: [{ slug: '20-a-y' }, { slug: '21-b-y' }] });
      const prd = `# Acceptance criteria\n\n${acceptanceCriteria.map((c, i) => `- [ ] ac-${i + 1}: ${c}`).join('\n')}\n\n# Gate\n`;
      const send = await harvestB([...sessionA(), ...membersB()], { readPrdText: async () => prd });
      expect(expectOnlyB(send).reviews).toHaveLength(1);
    });
  });
});
