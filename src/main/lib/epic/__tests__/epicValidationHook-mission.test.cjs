/**
 * epicValidationHook-mission.test.cjs — a mission loop is one PRD to its Epic:
 * its rounds send the chat nothing, and the PLAN SETTLED digest names it like
 * any other PRD.
 *
 * Run: timeout 300 npx vitest run src/main/lib/epic/__tests__/epicValidationHook-mission.test.cjs
 */
'use strict';

const { runEpicSettle, __resetSettleForTests } = require('../epicValidationHook.cjs');
const { runMissionLoop } = require('../../scheduler/missionLoop.cjs');
const { normalizeMissionBrief } = require('../../scheduler/missionBrief.cjs');
const { notifyOriginatingTab } = require('../../../scheduler.cjs');

const EPIC = 'epic-m';
const SLUG = '0007-better-page';
const NOW = Date.parse('2026-12-24T12:00:00Z');
const brief = normalizeMissionBrief({
  outcome: 'A page that reads at a glance',
  qualities: [{ id: 'layout', name: 'Layout', guide: '5: crowded. 8: calm.', pass: 8 }],
  maxRounds: 3,
  noGainRounds: 3,
}).value;

/** One Epic with one PRD row; every event and chat message is recorded. */
function epic(row) {
  const events = [];
  let clock = NOW - 60 * 60000;
  const append = vi.fn(async (_cwd, _epicId, text, extra) => {
    clock += 60000;
    events.push({ id: `e${events.length}`, kind: 'response', at: new Date(clock).toISOString(), text, ...extra });
    return true;
  });
  const sendPrompt = vi.fn(async () => ({ disposition: 'sent' }));
  const createPrd = vi.fn(async () => ({ ok: true }));
  const settle = () => runEpicSettle({ cwd: '/c', epicId: EPIC }, {
    readActiveIndex: () => ({ sessions: { [EPIC]: { id: EPIC, status: 'active' } }, events: { [EPIC]: events } }),
    loadJobs: async () => [row],
    createPrd,
    sendPrompt,
    appendResponseEvent: append,
    readVerdictFiles: () => [],
    now: () => NOW,
  });
  /** The scheduler's own check-in for an ended row. */
  const end = async () => {
    row.status = 'completed';
    await notifyOriginatingTab({ ...row }, {
      parsePrdRaw: async () => ({ sourcePromptId: EPIC }), loadSessions: async () => ({ tabs: [] }),
      sendPrompt, appendResponseEvent: append, scheduleSettle: () => {},
    });
  };
  const verify = () => append('/c', EPIC, `${SLUG} VERIFIED`, { prdSlug: SLUG, validation: 'verified' });
  return { events, sendPrompt, createPrd, settle, end, verify };
}

const newRow = (extra = {}) => ({ slug: SLUG, epicId: EPIC, cwd: '/c', status: 'running', agentType: 'maker', ...extra });

/** Three real loop rounds, none of which passes. */
function runRounds(row, onProgress) {
  let head = 'sha0';
  const scores = [5, 6, 7];
  return runMissionLoop({
    job: row, brief, projectCwd: '/c', state: { forkSha: head }, onProgress,
    store: { writeMission: () => {}, saveNotes: () => ({ saved: false }), collectEvidence: () => ({ files: 1, skipped: [] }) },
    git: { head: async () => head, pin: async () => {}, isClean: async () => true, resetTo: async () => {} },
    runMaker: async ({ round }) => { head = `sha${round}`; return { exitCode: 0, sessionId: 's' }; },
    judge: async ({ n }) => ({ ok: true, scored: { scores: { layout: scores[n - 1] }, total: scores[n - 1], passed: false }, fixes: [] }),
  });
}

beforeEach(() => { __resetSettleForTests(); });

it('sends one digest after a mission of several rounds, and nothing per round', async () => {
  const row = newRow({ mission: brief });
  const e = epic(row);
  const perRound = [];
  const res = await runRounds(row, async (p) => {
    row.missionProgress = p;
    perRound.push(await e.settle());
  });
  expect(res).toMatchObject({ ok: true, status: 'stopped', stopReason: 'max-rounds', bestRound: { n: 3 } });
  expect(perRound).toEqual(Array(3).fill({ action: 'none', reason: 'not-settled' }));
  expect(e.events).toEqual([]);
  expect(e.sendPrompt).not.toHaveBeenCalled();

  await e.end();
  expect(e.events).toHaveLength(1);
  await e.verify();
  expect(await e.settle()).toEqual({ action: 'digest-sent' });
  expect((await e.settle()).action).toBe('none');
  expect(e.sendPrompt).toHaveBeenCalledTimes(1);
  expect(e.createPrd).not.toHaveBeenCalled();
  const digest = e.sendPrompt.mock.calls[0][1];
  expect(digest).toMatch(/^PLAN SETTLED/);
  expect(digest).toContain('Verified (1):\n- better-page');

  // The same PRD without a mission gets the same digest.
  const plain = epic(newRow());
  await plain.end();
  await plain.verify();
  await plain.settle();
  expect(plain.sendPrompt.mock.calls[0][1]).toBe(digest);
});
