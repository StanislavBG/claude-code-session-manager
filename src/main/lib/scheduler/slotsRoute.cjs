/**
 * slotsRoute.cjs — the agent path for the machine-wide session slot cap.
 *
 *   GET /admin/scheduler/slots
 *     → 200 { ok, cap, min, max, inUse, available } from sessionSlots.cjs.
 *
 *   POST /admin/scheduler/slots  (body ≤ 64 KiB)
 *     { cap, quote, originClaudeSessionId, originProjectRoot?, callerJobSlug? }
 *     Changes the cap only on a quote of what the human said in the calling
 *     chat, typed or on a question card. The rule: the app proves a human said
 *     the quoted words; what they mean is the agent's to interpret; the audit
 *     event lets a human check it. Checks, in order, each refusal writing and auditing
 *     nothing:
 *       1. 400 invalid_request — bad body, or cap not an integer in
 *          [MIN_SLOTS, MAX_SLOTS];
 *       2. 403 called_from_headless_job — callerJobSlug is set (the MCP tool
 *          forwards SM_SCHEDULER_JOB_SLUG): a scheduled job never moves the cap;
 *       3. 403 human_request_unverified — humanPromptLedger.findHumanWords does
 *          not find the quote among what the human said in
 *          originClaudeSessionId. Headless jobs and Tasks never record words
 *          there, so they fail here too;
 *       4. 409 request_already_used — that human message already authorized a
 *          change (one message, one change; a failed write frees it).
 *     Success: sessionSlots.setCap(cap) (persists + wakes waiters), one
 *     slot_cap_changed audit event { from, to, epicId, quote, promptAt,
 *     humanText, via, question }, 200 { ok, from, to }.
 *
 * Registered from index.cjs next to the other /admin/scheduler/ routes.
 */
'use strict';

const { z } = require('zod');
const { readBody, sendJson } = require('../feedback-remote/localAdminHttp.cjs');

const MAX_SLOTS_BODY_BYTES = 64 * 1024;

const slotsBodySchema = z.object({
  cap: z.unknown(),
  quote: z.string().min(1).max(2000),
  originClaudeSessionId: z.string().min(1).max(128),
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
 * @param {{ registerRoute: Function }} adminHttp
 * @param {{ findHumanWords?: Function, resolveProjectContext?: Function,
 *   sessionSlots?: any, appendAuditEvent?: Function, now?: () => number }} [deps]
 */
function registerSlotsRoute(adminHttp, deps = {}) {
  const findHumanWords = deps.findHumanWords
    || ((/** @type {string} */ s, /** @type {string} */ q, /** @type {number} */ n) => require('../feedback-remote/humanPromptLedger.cjs').findHumanWords(s, q, n));
  const resolveContext = deps.resolveProjectContext
    || ((/** @type {any} */ o) => require('../projectRootResolve.cjs').resolveProjectContext(o));
  const slots = () => deps.sessionSlots || require('./sessionSlots.cjs');
  const audit = deps.appendAuditEvent
    || ((/** @type {string} */ k, /** @type {any} */ f) => require('../telemetry/auditLog.cjs').appendAuditEvent(k, f));
  const now = deps.now || Date.now;
  /** Human messages that already authorized a change: findHumanWords key → time used. @type {Map<string, number>} */
  const usedMessages = new Map();

  adminHttp.registerRoute('GET', '/admin/scheduler/slots', (/** @type {any} */ _req, /** @type {any} */ res) => {
    const s = slots();
    sendJson(res, 200, {
      ok: true,
      cap: s.totalSlots(),
      min: s.MIN_SLOTS,
      max: s.MAX_SLOTS,
      inUse: s.inUse(),
      available: s.available(),
    });
  });

  adminHttp.registerRoute('POST', '/admin/scheduler/slots', async (/** @type {any} */ req, /** @type {any} */ res) => {
    const bad = (/** @type {any} */ details) => sendJson(res, 400, { ok: false, error: 'invalid_request', details });
    const refuse = (/** @type {number} */ status, /** @type {string} */ error, /** @type {string} */ reason) =>
      sendJson(res, status, { ok: false, error, reason });

    let raw;
    try {
      raw = await readBody(req, MAX_SLOTS_BODY_BYTES);
    } catch (e) {
      bad(e instanceof Error ? e.message : String(e));
      return;
    }
    let json;
    try { json = JSON.parse(raw || '{}'); } catch {
      bad('body is not valid JSON');
      return;
    }
    const parsed = slotsBodySchema.safeParse(json);
    if (!parsed.success) {
      bad(parsed.error.issues);
      return;
    }
    const { cap, quote, originClaudeSessionId, originProjectRoot, callerJobSlug } = parsed.data;
    const s = slots();
    if (typeof cap !== 'number' || !Number.isInteger(cap) || cap < s.MIN_SLOTS || cap > s.MAX_SLOTS) {
      bad(`cap must be an integer in [${s.MIN_SLOTS}, ${s.MAX_SLOTS}]`);
      return;
    }
    if (callerJobSlug) {
      refuse(403, 'called_from_headless_job', `a headless scheduled job ('${callerJobSlug}') never changes the slot limit; say in your final result what the human should set`);
      return;
    }

    const t = now();
    const found = findHumanWords(originClaudeSessionId, quote, t);
    if (!found) {
      refuse(403, 'human_request_unverified', HUMAN_WORDS_NOT_FOUND);
      return;
    }
    for (const [k, at] of usedMessages) if (t - at > USED_TTL_MS) usedMessages.delete(k);
    if (usedMessages.has(found.key)) {
      refuse(409, 'request_already_used', REQUEST_ALREADY_USED);
      return;
    }
    // Reserve with no await since the check, so a concurrent call sees it.
    usedMessages.set(found.key, t);

    let epicId = null;
    try {
      const ctx = resolveContext({ originClaudeSessionId, originProjectRoot });
      if (ctx && typeof ctx.epicId === 'string' && ctx.epicId) epicId = ctx.epicId;
    } catch { epicId = null; }

    let from;
    let to;
    try {
      from = s.totalSlots();
      to = s.setCap(cap);
    } catch (e) {
      usedMessages.delete(found.key);
      sendJson(res, 500, { ok: false, error: 'cap_write_failed', details: e instanceof Error ? e.message : String(e) });
      return;
    }
    const promptMs = Number(found.at);
    const promptAt = Number.isFinite(promptMs) ? new Date(promptMs).toISOString() : null;
    try {
      audit('slot_cap_changed', {
        from,
        to,
        epicId,
        quote,
        promptAt,
        humanText: found.text.slice(0, MAX_AUDIT_TEXT_CHARS),
        via: found.via,
        question: found.question ? found.question.slice(0, MAX_AUDIT_TEXT_CHARS) : null,
      });
    } catch { /* audit is best-effort, like taskSwitchRoute */ }

    sendJson(res, 200, { ok: true, from, to });
  });
}

module.exports = { registerSlotsRoute, MAX_SLOTS_BODY_BYTES };
