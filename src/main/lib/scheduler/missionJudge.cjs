'use strict';

/**
 * missionJudge.cjs — judges one mission round (or compares two) in a fresh
 * `claude -p` session that sees a neutral temp copy of the judge folder: no
 * history, no code, no project CLAUDE.md, no path that names an epic or round.
 * The maker wrote that evidence and it may point elsewhere, so deny rules keep
 * the judge out of the project, the worktrees, the artifact staging folder, jobs'
 * private temp folders, ~/.claude and the scheduler home.
 *
 * SLOT: no slot of its own. The caller (the round loop) holds the job's session
 * slot while the judge runs and the maker has already ended, so the project law
 * "no claude -p without a slot from sessionSlots.cjs" holds. --model is always
 * explicit: the model the judge mission resolves to (sm's model), else 'sonnet'.
 *
 * Never throws. Results: { ok: true, scored, fixes, note, costUsd, model } /
 * { ok: false, error, retryLater?, networkError?, cancelled? }. `signal` (AbortSignal) stops a
 * running judge with its children: that reads as cancelled, never as a failure.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { scoreRound } = require('./missionRounds.cjs');
const { hasNetworkErrorText } = require('./networkErrorDetect.cjs');
const schedulerPaths = require('./schedulerPaths.cjs');

const TIMEOUT_MS = 15 * 60 * 1000;
const MAX_JOB_TMP_DIRS = 100;
const TOOLS = 'Read,Grep,Glob';
const SCORE_STEPS = Array.from({ length: 19 }, (_, i) => 1 + i * 0.5);
const CANCELLED = Object.freeze({ ok: false, cancelled: true, error: 'cancelled' });
const NOT_RETRIED = /rate.?limit|usage.?limit|hit your .*limit|reached your .*limit|not logged in|please run \/login|invalid api key|authentication|unauthenticated|\b401\b|\b429\b/i;

function judgeSchemaFor(brief) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['scores', 'fixes'],
    properties: {
      scores: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['quality', 'score'],
          properties: {
            quality: { type: 'string', enum: brief.qualities.map((q) => q.id) },
            score: { type: 'number', enum: SCORE_STEPS },
          },
        },
      },
      fixes: { type: 'array', maxItems: 3, items: { type: 'string' } },
      note: { type: 'string' },
    },
  };
}

function compareSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['closer'],
    properties: { closer: { type: 'string', enum: ['x', 'y'] }, note: { type: 'string' } },
  };
}

function loadJudgeMission(deps) {
  try {
    const resolve = deps.resolveMission || require('../persona-macro/missionLibrary.cjs').resolveShippedMission;
    return resolve('judge', deps.missionDeps || {}) || null;
  } catch { return null; }
}

/** What a failed run printed. The CLI echoes our own deny rules as warnings; a folder name in one is not an error. */
function printed(res) {
  const err = String(res?.err || '').replace(/^Permission deny rule .*$/gm, '');
  return `${res?.out || ''}\n${err.slice(-2000)}`;
}

function isLater(res) {
  if (res?.ok) return false;
  return NOT_RETRIED.test(`${res?.error || ''}\n${printed(res)}`) && res?.error !== 'timeout';
}

/** The run could not reach the network. A non-zero exit has no res.error, so its output is read. */
function isNetworkError(res) {
  return !res?.ok && res?.error !== 'timeout' && hasNetworkErrorText(printed(res));
}

/**
 * Jobs' private temp folders (scheduler.cjs makes `smj-*`) that exist now. A maker's own is
 * removed when its run ends, but one stays when that removal fails or the app died mid-run.
 * Newest first and capped: every folder adds rules to one CLI argument, which has a size limit.
 * Links are left out: one could point at the judge's own folder.
 */
function jobTmpDirs() {
  const base = os.tmpdir();
  let entries;
  try { entries = fs.readdirSync(base, { withFileTypes: true }); } catch { return []; }
  const dirs = [];
  for (const e of entries) {
    if (!e.isDirectory() || !e.name.startsWith('smj-')) continue;
    const dir = path.join(base, e.name);
    try { dirs.push({ dir, at: fs.lstatSync(dir).mtimeMs }); } catch { /* removed meanwhile */ }
  }
  return dirs.sort((a, b) => b.at - a.at).slice(0, MAX_JOB_TMP_DIRS).map((d) => d.dir);
}

/** Every folder the judge may not read, as given and as its real path. */
function deniedFolders(projectCwd) {
  const given = [
    projectCwd,
    schedulerPaths.worktreeRoot('job'),
    schedulerPaths.worktreeRoot('epic'),
    path.join(schedulerPaths.worktreeBase(), 'artifact-staging'),
    schedulerPaths.claudeHome(),
    schedulerPaths.schedulerHome(),
    ...jobTmpDirs(),
  ];
  return [...new Set(given.flatMap((d) => [d, schedulerPaths.realpathDeepest(d)]))];
}

/**
 * Copy `src` into a fresh neutral temp folder; run `fn(copy)`; always remove it.
 * Refuses when the copy would sit in a `denied` folder: the judge could not read it.
 */
async function withTempCopy(src, denied, fn) {
  let root = null;
  try {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-'));
    const inside = denied.find((d) => schedulerPaths.isUnder(root, d));
    if (inside) return { ok: false, error: `judge not run: its temp copy would be inside a folder the judge must not read (${inside})` };
    fs.cpSync(src, root, { recursive: true });
    return await fn(root);
  } finally {
    if (root) { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } }
  }
}

function qualityLines(brief) {
  return brief.qualities.map((q) => `- ${q.id}${typeof q.guide === 'string' && q.guide.trim() ? `: ${q.guide.trim()}` : ''}`).join('\n');
}

function judgePrompt(brief) {
  return [
    'Judge the work in the current folder against the brief and the references beside it.',
    'Score each of these qualities from 1 to 10 in steps of 0.5, and name at most 3 fixes:',
    qualityLines(brief),
  ].join('\n');
}

function comparePrompt(brief) {
  return [
    'The current folder holds a brief, references and two evidence folders named x and y.',
    'Say which of x or y is closer to the brief. Judge by these qualities:',
    qualityLines(brief),
  ].join('\n');
}

async function callOnce({ prompt, mission, schema, step, projectCwd, cwd, denyRead, signal, deps }) {
  const run = deps.runClaudeP || require('../claude/runClaudeP.cjs').runClaudeP;
  const model = mission.fm?.model || 'sonnet';
  const res = await run(prompt, {
    cwd, model, systemPrompt: mission.body, tools: TOOLS, jsonSchema: schema,
    timeoutMs: TIMEOUT_MS, env: 'clean', ledger: { cwd: projectCwd, step }, denyRead, signal,
  });
  return { res, model };
}

async function runMissionJudge({ brief, judgeDir, projectCwd, signal = null, deps = {} }) {
  const mission = loadJudgeMission(deps);
  if (!mission) return { ok: false, error: 'judge mission not found' };
  try {
    const denyRead = deniedFolders(projectCwd);
    return await withTempCopy(judgeDir, denyRead, async (cwd) => {
      let error = 'judge failed';
      for (let attempt = 0; attempt < 2; attempt++) {
        const { res, model } = await callOnce({ prompt: judgePrompt(brief), mission, schema: judgeSchemaFor(brief), step: 'mission-judge', projectCwd, cwd, denyRead, signal, deps });
        if (res?.cancelled || signal?.aborted) return CANCELLED;
        if (isLater(res)) return { ok: false, retryLater: true, error: res.error || 'rate limited' };
        if (isNetworkError(res)) return { ok: false, networkError: true, error: 'judge run failed: network error' };
        if (res?.ok) {
          const scored = scoreRound(brief, res.structured);
          if (!scored.error) {
            const { fixes, ...rest } = scored;
            return { ok: true, scored: rest, fixes, note: typeof res.structured?.note === 'string' ? res.structured.note : '', costUsd: res.costUsd ?? null, model };
          }
          error = scored.error;
        } else error = res?.error || 'judge run failed';
      }
      return { ok: false, error };
    });
  } catch (e) {
    return { ok: false, error: e?.message || 'judge failed' };
  }
}

/** order = [first, second]: what x and y are (e.g. ['new', 'best']). Returns { ok: true, closer: order[i], costUsd, model }. */
async function runMissionCompare({ brief, compareDir, projectCwd, order, signal = null, deps = {} }) {
  const mission = loadJudgeMission(deps);
  if (!mission) return { ok: false, error: 'judge mission not found' };
  if (!Array.isArray(order) || order.length !== 2) return { ok: false, error: 'order must name x and y' };
  try {
    const denyRead = deniedFolders(projectCwd);
    return await withTempCopy(compareDir, denyRead, async (cwd) => {
      const { res, model } = await callOnce({ prompt: comparePrompt(brief), mission, schema: compareSchema(), step: 'mission-compare', projectCwd, cwd, denyRead, signal, deps });
      if (res?.cancelled || signal?.aborted) return CANCELLED;
      if (isLater(res)) return { ok: false, retryLater: true, error: res.error || 'rate limited' };
      if (isNetworkError(res)) return { ok: false, networkError: true, error: 'comparison run failed: network error' };
      const pick = res?.structured?.closer;
      if (!res?.ok || (pick !== 'x' && pick !== 'y')) return { ok: false, error: res?.error || 'comparison gave no answer' };
      return { ok: true, closer: order[pick === 'x' ? 0 : 1], costUsd: res.costUsd ?? null, model };
    });
  } catch (e) {
    return { ok: false, error: e?.message || 'comparison failed' };
  }
}

module.exports = { judgeSchemaFor, runMissionJudge, runMissionCompare };
