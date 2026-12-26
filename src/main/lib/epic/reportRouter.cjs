'use strict';

/**
 * reportRouter.cjs — the one place that decides where an automatic report goes.
 * A chat whose prompt cache is still warm gets it, as that is cheap and keeps
 * its context. A chat whose cache expired gets a fresh report-handler job
 * instead, so its whole history is not written to the cache again.
 *
 * Fails toward the chat: any doubt or error sends the report. It is stored
 * before its job is created, so an app stop in between leaves it to the orphan
 * sweep (scheduler.cjs recoverOrphanReports), which sends it later.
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
  // The store refuses a blank field.
  if (['cwd', 'epicId', 'sessionId', 'kind', 'prompt'].some((k) => !report[k])) return 'incomplete report';
  // A handler job would only hand it back, so both would be paid for.
  if (report.needsChat === true) return 'only the chat can act on it';
  if (isBusy(report.epicId)) return 'chat is busy';
  const cache = readCacheState({ cwd: report.cwd, claudeSessionId: report.sessionId, now: now() });
  if (cache?.cold !== true) return 'chat is not cold';
  if (await isQueuePaused()) return 'queue is paused';
  return null;
}

/** Create the job of a stored report and bind the report to its queue slug, which is returned. */
async function createAndBind(input, store, createPrd) {
  const res = await createPrd(input);
  if (!res?.ok) throw new Error(`create refused: ${res?.error || 'no reason given'}`);
  // createPrd returns no slug; the queue slug is the file name.
  const slug = typeof res.filename === 'string' ? res.filename.replace(/\.md$/, '') : '';
  if (!slug) throw new Error('create answered ok without a filename');
  if (!store.bind(input.slug, slug)) throw new Error(`report not bound to ${slug}`);
  return slug;
}

/** True when the store no longer holds the report, so the caller must send it. */
function release(store, slug) {
  try {
    return store.discard(slug) || !store.findByHandler(slug);
  } catch (err) {
    console.error('[reportRouter] stored report not discarded', slug, err?.message || err);
    return false;
  }
}

/**
 * Store the report, then create its handler job. Throws when the chat must get
 * the report instead. `queued` is false when the job failed but the report is
 * still stored: the orphan sweep sends it, so sending it here would send it twice.
 * @returns {Promise<{ slug: string, queued: boolean }>}
 */
async function handOff({ cwd, epicId, sessionId, kind, prompt }, deps) {
  const {
    store = chatReportStore, contextDigest = chatTurnDigest, readEpicGoal = goalFromIndex,
    gitHead = headSha, now = Date.now,
  } = deps;
  // Read before this report is stored, or the job would wait for itself.
  const earlier = store.findOpenForSession(sessionId)?.handlerSlug;
  // A queue slug starts with its number; without one, no job by that name exists.
  const afterSlug = earlier && !earlier.startsWith('report-') ? earlier : undefined;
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
  const entry = store.open({ cwd, epicId, sessionId, kind, prompt, handlerSlug: input.slug });
  // The slug is only a millisecond stamp, so another chat's report can hold it.
  if (entry.sessionId !== sessionId || entry.prompt !== prompt) {
    throw new Error(`${input.slug} holds another report`);
  }
  try {
    // No await since open: an app stop must not find the report in two stores.
    deps.onTaken?.();
    return { slug: await createAndBind(input, store, deps.createPrd), queued: true };
  } catch (err) {
    if (release(store, input.slug)) throw err;
    console.error('[reportRouter] hand-off failed; the orphan sweep will send the report', epicId, input.slug, err?.message || err);
    return { slug: input.slug, queued: false };
  }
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
 *           prompt: string, needsChat?: boolean, send: () => any }} report
 *   `needsChat`: the caller knows that a handler job could not act on this report.
 *   `send` delivers `prompt` to the chat; it is called at most once.
 * @param {object} [deps] `createPrd(input)` comes from the caller (missing = always send), as do
 *   `isBusy(epicId)` and `isQueuePaused()`. Defaults exist for readCacheState, store,
 *   contextDigest(cwd, epicId), readEpicGoal(cwd, epicId), gitHead(cwd),
 *   appendEvent(cwd, epicId, text, meta), now() and env.
 *   `onTaken()` is optional: called synchronously once the store holds the report, before its
 *   job is created. When it throws, the hand-off fails. send() may still follow it.
 * @returns {Promise<any>} send()'s own result, `{ disposition: 'handed-off', slug }`, or
 *   `{ disposition: 'unconfirmed', reason }` when send() failed. `slug` is the queue slug, or the
 *   stored one when no job took the report and the orphan sweep will send it.
 */
async function routeReport(report = /** @type {any} */ ({}), deps = /** @type {any} */ ({})) {
  let handOffResult;
  try {
    if (await reasonToSend(report, deps)) return await sendToChat(report.send);
    handOffResult = await handOffInTurn(report, deps);
  } catch (err) {
    console.error('[reportRouter] sending to the chat instead', report.epicId, err?.message || err);
    return sendToChat(report.send);
  }
  const { slug, queued } = handOffResult;
  if (queued) await announce(report, slug, deps.appendEvent);
  return { disposition: 'handed-off', slug };
}

module.exports = { routeReport, chatTurnDigest };
