'use strict';

/**
 * reportRouter.cjs — the one place that decides where an automatic report goes.
 * A chat whose prompt cache is still warm gets it, as that is cheap and keeps
 * its context. A chat whose cache expired gets a fresh report-handler job
 * instead, so its whole history is not written to the cache again.
 *
 * Fails toward the chat: any doubt or error before the report is safely in
 * chatReportStore sends it, so no report is lost.
 *
 * chatRunner.cjs and scheduler.cjs require this module; never require them here.
 */

const { readChatCacheState } = require('./chatCacheState.cjs');
const chatReportStore = require('./chatReportStore.cjs');
const { buildReportHandlerInput } = require('./reportHandlerInput.cjs');
const { clipObjective } = require('./planReviewInput.cjs');
const { readActiveIndex } = require('./epicMint.cjs');
const { execGit } = require('../git/gitExec.cjs');
const { readTurns } = require('../../promptSessionTranscript.cjs');
const { appendResponseEventIfKnown } = require('../../promptSessionEvents.cjs');

const DIGEST_TURN_LIMIT = 200;
const DIGEST_TURN_CHARS = 2000;
const DIGEST_MAX_CHARS = 8000;
const GOAL_MAX_CHARS = 2000;
// scheduler.cjs records each job's full prompt and result in the same transcript.
const JOB_TURN_RE = /^prd(?:-result)?:/;

/**
 * The newest chat turns, oldest first. Not buildContextDigest: that one keeps
 * job turns, which push every chat turn out.
 */
async function chatTurnDigest(cwd, epicId) {
  const turns = await readTurns(cwd, epicId, { limit: DIGEST_TURN_LIMIT });
  const kept = [];
  let size = 0;
  for (const turn of turns.filter((t) => !JOB_TURN_RE.test(t.eventId || '')).reverse()) {
    const text = `${turn.role}: ${turn.text.slice(-DIGEST_TURN_CHARS)}`;
    size += text.length + 2; // the blank line between turns
    if (size > DIGEST_MAX_CHARS) break;
    kept.unshift(text);
  }
  return kept.join('\n\n');
}

function goalFromIndex(cwd, epicId) {
  const { sessions } = readActiveIndex(cwd);
  const goal = Object.hasOwn(sessions, epicId) ? sessions[epicId]?.goalText : '';
  return clipObjective(goal, GOAL_MAX_CHARS, { label: 'Epic goal' }).text;
}

async function headSha(cwd) {
  try {
    return (await execGit(cwd, ['rev-parse', 'HEAD'])).trim();
  } catch {
    return null; // not a git project: the job's notes say 'unknown'
  }
}

/** Why the chat itself must get the report, or null when a fresh job may take it. */
async function reasonToSend(report, deps) {
  const { env = process.env, isBusy = () => false, isQueuePaused = () => false } = deps;
  const { readCacheState = readChatCacheState, now = Date.now } = deps;
  if (env.SM_FRESH_REPORTS === '0') return 'SM_FRESH_REPORTS=0';
  if (typeof deps.createPrd !== 'function') return 'no createPrd';
  // The store refuses a blank field, and by then the job would already exist.
  if (['cwd', 'epicId', 'sessionId', 'kind', 'prompt'].some((k) => !report[k])) return 'incomplete report';
  if (isBusy(report.epicId)) return 'chat is busy';
  const cache = readCacheState({ cwd: report.cwd, claudeSessionId: report.sessionId, now: now() });
  if (cache?.cold !== true) return 'chat is not cold';
  if (await isQueuePaused()) return 'queue is paused';
  return null;
}

/** Create the handler job and keep the report under its slug. Throws when either fails. */
async function handOff({ cwd, epicId, sessionId, kind, prompt }, deps) {
  const {
    store = chatReportStore, contextDigest = chatTurnDigest, readEpicGoal = goalFromIndex,
    gitHead = headSha, now = Date.now,
  } = deps;
  const afterSlug = store.findOpenForSession(sessionId)?.handlerSlug;
  const input = buildReportHandlerInput({
    epicId,
    cwd,
    kind,
    report: prompt,
    epicGoal: await readEpicGoal(cwd, epicId),
    contextDigest: await contextDigest(cwd, epicId),
    baseSha: await gitHead(cwd),
    afterSlug,
    now: now(),
  });
  const res = await deps.createPrd(input);
  if (!res?.ok) throw new Error(`create refused: ${res?.error || 'no reason given'}`);
  // createPrd returns no slug; the queue slug is the file name.
  const slug = typeof res.filename === 'string' ? res.filename.replace(/\.md$/, '') : '';
  if (!slug) throw new Error('create answered ok without a filename');
  store.open({ cwd, epicId, sessionId, kind, prompt, handlerSlug: slug });
  return slug;
}

// One hand-off at a time per chat: without it, two reports arriving together
// both find no open report and their jobs run side by side.
const handOffs = new Map();

function handOffInTurn(report, deps) {
  const { sessionId } = report;
  const run = (handOffs.get(sessionId) || Promise.resolve()).then(() => handOff(report, deps));
  const settled = run.then(() => {}, () => {}).then(() => {
    if (handOffs.get(sessionId) === settled) handOffs.delete(sessionId);
  });
  handOffs.set(sessionId, settled);
  return run;
}

async function sendToChat(send) {
  try {
    return await send();
  } catch (err) {
    // It may have arrived before the error, so never send it twice.
    return { disposition: 'unconfirmed', reason: String(err?.message || err) };
  }
}

async function announce({ cwd, epicId }, slug, appendEvent = appendResponseEventIfKnown) {
  try {
    const text = `Report received while this chat was idle; a fresh session is handling it (${slug}).`;
    const ok = await appendEvent(cwd, epicId, text, { prdSlug: slug });
    if (ok === false) console.error('[reportRouter] hand-off event not recorded', epicId, slug);
  } catch (err) {
    console.error('[reportRouter] hand-off event failed', epicId, slug, err?.message || err);
  }
}

/**
 * Deliver one automatic report. Never throws.
 *
 * @param {{ cwd: string, epicId: string, sessionId: string, kind: 'settled'|'reviewed'|'reply',
 *           prompt: string, send: () => any }} report
 *   `send` delivers `prompt` to the chat; it is called at most once.
 * @param {object} [deps] `createPrd(input)` comes from the caller (missing = always send), as do
 *   `isBusy(epicId)` and `isQueuePaused()`. Defaults exist for readCacheState, store,
 *   contextDigest(cwd, epicId), readEpicGoal(cwd, epicId), gitHead(cwd),
 *   appendEvent(cwd, epicId, text, meta), now() and env.
 * @returns {Promise<any>} send()'s own result, `{ disposition: 'handed-off', slug }`, or
 *   `{ disposition: 'unconfirmed', reason }` when send() failed.
 */
async function routeReport(report = /** @type {any} */ ({}), deps = /** @type {any} */ ({})) {
  let slug;
  try {
    if (await reasonToSend(report, deps)) return await sendToChat(report.send);
    slug = await handOffInTurn(report, deps);
  } catch (err) {
    console.error('[reportRouter] sending to the chat instead', report.epicId, err?.message || err);
    return sendToChat(report.send);
  }
  await announce(report, slug, deps.appendEvent);
  return { disposition: 'handed-off', slug };
}

module.exports = { routeReport, chatTurnDigest };
