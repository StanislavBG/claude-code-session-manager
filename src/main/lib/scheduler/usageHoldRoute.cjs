// @ts-check
'use strict';
// GET /admin/usage-hold — the usage hold Session Manager is applying to
// automatic claude -p runs right now ('pause above'). POST /admin/tasks and
// script macro presses refuse on scriptJobHold, the PRD queue on queueHold,
// internal timers (memoryConsolidation, mitigationReview) on hold. Answers
//   200 { ok: true, hold, threshold, proRate, scriptJobHold, queueHold, limits }
// (scriptJobHold = the 'script' lane hold for script-started Tasks and macro
// presses; queueHold = the paced 'queue' lane hold automatic PRD dispatch obeys)
// limits = { queue, script }: the limit each lane is judged at now, held or not
// ({ limit, window, percent, resetsAt }, or null when pro-rated with no known window),
// where hold is null when nothing is held, else
//   { reason, window, percent, threshold, resetsAt, detail } (+ baseThreshold
// when set) — publicHold below, the same shape every 429 usage_held answers,
// and threshold is the saved 'pause above' percent. A failed read answers
//   503 { ok: false, error: 'usage_hold_error', details }.
// Read by scripts that start claude -p directly (e.g. Self's Kiln daily job
// while its Task switch is off): they check `hold === null` before an
// automatic run. Read-only: ignores any query string, reads no body, writes nothing.

const { z } = require('zod');
const { readBody, sendJson } = require('../feedback-remote/localAdminHttp.cjs');

// POST /admin/usage-hold — sets 'pause above' and/or the pro-rate switch.
//   body { threshold?: int 1..99, proRate?: boolean, quote, originClaudeSessionId?, callerJobSlug? }
// Saved through scheduler.setUtilizationThreshold (the schedule:set-config
// mutate + rescheduleTimer). Refused from headless jobs (403
// called_from_headless_job) before any body validation. The rule: the app
// proves a human said the quoted words in this chat, typed or on a question
// card (humanPromptLedger.findHumanWords, else 403 human_request_unverified);
// what they mean is the agent's to interpret; the usage_threshold_set audit
// event (humanText, via, question) lets a human check it. One human message
// authorizes one change (409 request_already_used); a failed write frees it.
// A blank quote, a body with neither field, a bad threshold, non-JSON or an
// oversized body answer 400 invalid_request.
const MAX_USAGE_HOLD_BODY_BYTES = 16 * 1024;
const THRESHOLD_MIN = 1;
const THRESHOLD_MAX = 99; // matches the Home control's max (owner 11-24)

const usageHoldBodySchema = z.object({
  threshold: z.unknown().optional(),
  proRate: z.boolean().optional(),
  quote: z.string().max(2000),
  originClaudeSessionId: z.string().min(1).max(128).optional(),
  originProjectRoot: z.string().min(1).optional(),
  callerJobSlug: z.string().max(256).optional(),
}).strict();

const HUMAN_WORDS_NOT_FOUND = 'the quoted words were not found among what the human said in this chat in the last 24 hours '
  + '(an app restart clears that record). Any wording counts: quote their message, or their answer to a question card, '
  + 'exactly as they gave it. If it is gone, ask your question again and quote the new answer';
const REQUEST_ALREADY_USED = 'this human message already authorized one change; send all values in one call, '
  + 'or ask the human a new question and quote the new answer';
const USED_TTL_MS = 24 * 60 * 60 * 1000; // the ledger forgets a message after 24 h too
const MAX_AUDIT_TEXT_CHARS = 2000;

/**
 * @typedef {import('../../scheduler/utilizationHold.cjs').AutoDispatchHold} AutoDispatchHold
 * @typedef {import('../../scheduler/utilizationHold.cjs').LaneLimit} LaneLimit
 * @typedef {{
 *   reason: AutoDispatchHold['reason'] | null,
 *   window: string | null,
 *   percent: number | null,
 *   threshold: number | null,
 *   resetsAt: string | null,
 *   detail: string | null,
 *   baseThreshold?: number,
 * }} PublicHold
 */

/**
 * Builds the hold's one outside shape from a real hold. baseThreshold (the
 * saved 'pause above' before pro-rating) is forwarded only when it is a
 * finite number.
 * @param {AutoDispatchHold} hold
 * @returns {PublicHold}
 */
function toPublicHold(hold) {
  /** @type {PublicHold} */
  const out = {
    reason: hold.reason ?? null,
    window: hold.window ?? null,
    percent: hold.percent ?? null,
    threshold: hold.threshold ?? null,
    resetsAt: hold.resetsAt ?? null,
    detail: hold.detail ?? null,
  };
  if (typeof hold.baseThreshold === 'number' && Number.isFinite(hold.baseThreshold)) {
    out.baseThreshold = hold.baseThreshold;
  }
  return out;
}

/**
 * The hold's one outside shape, shared by GET /admin/usage-hold and every
 * 429 usage_held answer; null when nothing is held.
 * @param {AutoDispatchHold | null | undefined} hold
 * @returns {PublicHold | null}
 */
function publicHold(hold) {
  return hold == null ? null : toPublicHold(hold);
}

/**
 * The 429 usage_held body: the public hold minus detail, with detail and the
 * caller's hint at the top level. A 429 usage_held always carries a real hold.
 * @param {AutoDispatchHold} hold
 * @param {string} hint
 */
function usageHeldBody(hold, hint) {
  const { detail, ...rest } = toPublicHold(hold);
  return { ok: false, error: 'usage_held', hold: rest, detail, hint };
}

/**
 * @param {{ registerRoute: Function }} adminHttp
 * @param {{ usageHold?: () => AutoDispatchHold | null, threshold?: () => number, proRate?: () => boolean,
 *   limits?: () => { queue: LaneLimit | null, script: LaneLimit | null },
 *   scriptJobHold?: () => AutoDispatchHold | null, queueHold?: () => AutoDispatchHold | null,
 *   setUsageHold?: (patch: { threshold?: number, proRate?: boolean }) => Promise<{ from: number, threshold: number, proRate: boolean }>,
 *   appendAuditEvent?: Function, findHumanWords?: Function, now?: () => number }} [deps]
 */
function registerUsageHoldRoute(adminHttp, deps = {}) {
  const usageHold = deps.usageHold || (() => require('../../scheduler.cjs').currentUsageHold());
  const threshold = deps.threshold || (() => require('../../scheduler.cjs').usageHoldThreshold());
  const scriptJobHold = deps.scriptJobHold || (() => require('../../scheduler.cjs').currentScriptJobHold());
  const queueHold = deps.queueHold || (() => require('../../scheduler.cjs').currentQueueHold());
  const limits = deps.limits || (() => require('../../scheduler.cjs').currentLaneLimits());
  const proRate = deps.proRate || (() => require('../../scheduler.cjs').usageHoldProRate());
  const setUsageHold = deps.setUsageHold
    || ((/** @type {any} */ p) => require('../../scheduler.cjs').setUtilizationThreshold(p));
  const audit = deps.appendAuditEvent
    || ((/** @type {string} */ k, /** @type {any} */ f) => require('../telemetry/auditLog.cjs').appendAuditEvent(k, f));

  const findHumanWords = deps.findHumanWords
    || ((/** @type {string} */ s, /** @type {string} */ q, /** @type {number} */ n) => require('../feedback-remote/humanPromptLedger.cjs').findHumanWords(s, q, n));
  const now = deps.now || Date.now;
  /** Human messages that already authorized a change: findHumanWords key → time used. @type {Map<string, number>} */
  const usedMessages = new Map();

  const readHolds = () => ({
    hold: publicHold(usageHold() ?? null),
    scriptJobHold: publicHold(scriptJobHold() ?? null),
    queueHold: publicHold(queueHold() ?? null),
    limits: limits(),
  });

  adminHttp.registerRoute('GET', '/admin/usage-hold', (/** @type {unknown} */ _req, /** @type {import('node:http').ServerResponse} */ res) => {
    let holds;
    let t;
    let pr;
    try {
      holds = readHolds();
      t = threshold();
      pr = proRate();
    } catch (e) {
      sendJson(res, 503, { ok: false, error: 'usage_hold_error', details: e instanceof Error ? e.message : String(e) });
      return;
    }
    sendJson(res, 200, { ok: true, hold: holds.hold, threshold: t, proRate: pr, scriptJobHold: holds.scriptJobHold, queueHold: holds.queueHold, limits: holds.limits });
  });

  adminHttp.registerRoute('POST', '/admin/usage-hold', async (/** @type {any} */ req, /** @type {any} */ res) => {
    const bad = (/** @type {any} */ details) => sendJson(res, 400, { ok: false, error: 'invalid_request', details });
    let raw;
    try {
      raw = await readBody(req, MAX_USAGE_HOLD_BODY_BYTES);
    } catch (e) {
      bad(e instanceof Error ? e.message : String(e));
      return;
    }
    let json;
    try { json = JSON.parse(raw || '{}'); } catch {
      bad('body is not valid JSON');
      return;
    }
    const refuse = (/** @type {string} */ error, /** @type {string} */ reason) =>
      sendJson(res, 403, { ok: false, error, reason });
    if (json && typeof json === 'object' && !Array.isArray(json)) {
      const slug = /** @type {Record<string, unknown>} */ (json).callerJobSlug;
      if (typeof slug === 'string' && slug) {
        refuse('called_from_headless_job', `a headless scheduled job ('${slug}') never changes the usage hold; say in your final result what the human should set`);
        return;
      }
    }
    const parsed = usageHoldBodySchema.safeParse(json);
    if (!parsed.success) {
      bad(parsed.error.issues);
      return;
    }
    const { threshold: tIn, proRate: prIn, quote, originClaudeSessionId } = parsed.data;
    if (!quote.trim()) {
      bad('quote is required: the human\'s own words asking for this change');
      return;
    }
    if (tIn === undefined && prIn === undefined) {
      bad('give threshold and/or proRate');
      return;
    }
    if (tIn !== undefined && (typeof tIn !== 'number' || !Number.isInteger(tIn) || tIn < THRESHOLD_MIN || tIn > THRESHOLD_MAX)) {
      bad(`threshold must be an integer in [${THRESHOLD_MIN}, ${THRESHOLD_MAX}]`);
      return;
    }
    /** @type {{ threshold?: number, proRate?: boolean }} */
    const patch = {};
    if (typeof tIn === 'number') patch.threshold = tIn;
    if (prIn !== undefined) patch.proRate = prIn;
    if (!originClaudeSessionId) {
      refuse('human_request_unverified', 'no chat session identity: the quote can only be checked against what the human said in the calling chat');
      return;
    }
    const t = now();
    const found = findHumanWords(originClaudeSessionId, quote, t);
    if (!found) {
      refuse('human_request_unverified', HUMAN_WORDS_NOT_FOUND);
      return;
    }
    for (const [k, at] of usedMessages) if (t - at > USED_TTL_MS) usedMessages.delete(k);
    if (usedMessages.has(found.key)) {
      sendJson(res, 409, { ok: false, error: 'request_already_used', reason: REQUEST_ALREADY_USED });
      return;
    }
    // Reserve with no await since the check, so a concurrent call sees it.
    usedMessages.set(found.key, t);
    let saved;
    try {
      saved = await setUsageHold(patch);
    } catch (e) {
      usedMessages.delete(found.key);
      sendJson(res, 500, { ok: false, error: 'usage_hold_write_failed', details: e instanceof Error ? e.message : String(e) });
      return;
    }
    try {
      audit('usage_threshold_set', {
        from: saved.from,
        to: saved.threshold,
        proRate: saved.proRate,
        quote,
        originClaudeSessionId,
        humanText: found.text.slice(0, MAX_AUDIT_TEXT_CHARS),
        via: found.via,
        question: found.question ? found.question.slice(0, MAX_AUDIT_TEXT_CHARS) : null,
      });
    } catch { /* audit is best-effort, like slotsRoute */ }
    let holds;
    try {
      holds = readHolds();
    } catch (e) {
      sendJson(res, 503, { ok: false, error: 'usage_hold_error', details: e instanceof Error ? e.message : String(e) });
      return;
    }
    sendJson(res, 200, { ok: true, threshold: saved.threshold, proRate: saved.proRate, ...holds });
  });
}

module.exports = { registerUsageHoldRoute, publicHold, usageHeldBody, MAX_USAGE_HOLD_BODY_BYTES };
