/**
 * videoScriptSwitchRoute.cjs — the agent path for 'Scripts may run Demo Video'.
 *
 *   POST /admin/project-home/videos/script-switch  (body ≤ 64 KiB)
 *     { enabled, humanRequestQuote, originClaudeSessionId, cwd?, originProjectRoot? }
 *     Sets ONE project's switch on or off, only on words the human said in the
 *     calling chat (humanPromptLedger.findHumanWords). The app proves WHO spoke
 *     and records it; the agent interprets WHAT they meant, so no wording is
 *     required. Checks, each refusal writing and auditing nothing:
 *       403 human_request_unverified — not found there (or a bare 'no');
 *       409 request_older_than_switch — the words are not later than the switch's
 *           last change, so an instruction never undoes a later click;
 *       409 request_already_used — one human message changes one project
 *           (in-memory, 24 h).
 *     Success: videoScriptPress.setVideoScriptSwitch(target, enabled, { via:'agent',
 *     claudeSessionId, quote, promptAt }) with quote '<words>' or
 *     '<question> — Answer: <words>', one video_script_switch_changed audit event
 *     (humanText, humanVia = how the human said it, question; `via` stays the
 *     writer, 'agent'), 200 { ok, cwd, enabled, changedAt, by, previous }.
 *     Setting the value the switch already has re-stamps the attribution.
 *
 * Same shape as lib/tasks/taskSwitchRoute.cjs, minus the held-slot resync
 * and Needs-you path (Task-only). Scripts, scheduled jobs and Tasks cannot reach this:
 * their prompts are never recorded in humanPromptLedger (only the Chat view
 * records them). Registered by adminRouteRegistry.cjs.
 */
'use strict';

const path = require('node:path');
const { z } = require('zod');
const { readBody, sendJson } = require('../feedback-remote/localAdminHttp.cjs');
const { createHumanWordsOnce } = require('../feedback-remote/humanWordsOnce.cjs');

const { pushPagesChanged } = require('./pagesChangedPush.cjs');

const ROUTE_PATH = '/admin/project-home/videos/script-switch';
const MAX_SWITCH_BODY_BYTES = 64 * 1024;

const switchBodySchema = z.object({
  enabled: z.boolean(),
  humanRequestQuote: z.string().min(1).max(2000),
  originClaudeSessionId: z.string().min(1).max(128),
  cwd: z.string().min(1).optional(),
  originProjectRoot: z.string().min(1).optional(),
}).strict();

/**
 * @param {{ registerRoute: Function }} adminHttp
 * @param {{ findHumanWords?: Function, resolveProjectContext?: Function,
 *   resolveProjectRoot?: Function, videoScriptPress?: any, appendAuditEvent?: Function,
 *   now?: () => number, notifyPagesChanged?: (cwd: string) => unknown }} [deps]
 */
function registerVideoScriptSwitchRoute(adminHttp, deps = {}) {
  const findWords = deps.findHumanWords
    || ((/** @type {string} */ s, /** @type {string} */ q, /** @type {number} */ n) => require('../feedback-remote/humanPromptLedger.cjs').findHumanWords(s, q, n));
  const resolveContext = deps.resolveProjectContext
    || ((/** @type {any} */ o) => require('../projectRootResolve.cjs').resolveProjectContext(o));
  const projectRoot = deps.resolveProjectRoot
    || ((/** @type {string} */ c, /** @type {any} */ o) => require('../opsOwnership.cjs').resolveProjectRoot(c, o));
  const store = () => deps.videoScriptPress || require('./videoScriptPress.cjs');
  const audit = deps.appendAuditEvent
    || ((/** @type {string} */ k, /** @type {any} */ f) => require('../telemetry/auditLog.cjs').appendAuditEvent(k, f));
  const now = deps.now || Date.now;
  /** Keyed by findHumanWords key: one human message changes one project. */
  const wordsOnce = createHumanWordsOnce();

  adminHttp.registerRoute('POST', ROUTE_PATH, async (/** @type {any} */ req, /** @type {any} */ res) => {
    const bad = (/** @type {any} */ details) => sendJson(res, 400, { ok: false, error: 'invalid_request', details });
    const refuse = (/** @type {number} */ status, /** @type {string} */ error, /** @type {string} */ reason) =>
      sendJson(res, status, { ok: false, error, reason });

    let raw;
    try {
      raw = await readBody(req, MAX_SWITCH_BODY_BYTES);
    } catch (e) {
      bad(e instanceof Error ? e.message : String(e));
      return;
    }
    let json;
    try { json = JSON.parse(raw || '{}'); } catch {
      bad('body is not valid JSON');
      return;
    }
    const parsed = switchBodySchema.safeParse(json);
    if (!parsed.success) {
      bad(parsed.error.issues);
      return;
    }
    const { enabled, humanRequestQuote: quote, originClaudeSessionId, cwd: rawCwd, originProjectRoot } = parsed.data;

    // The calling session's own project.
    let origin = null;
    try {
      const ctx = resolveContext({ originClaudeSessionId, originProjectRoot });
      const o = ctx && (ctx.epicCwd || ctx.cwd);
      if (typeof o === 'string' && o) origin = path.resolve(o);
    } catch { origin = null; }

    let target = origin;
    if (rawCwd !== undefined) {
      try {
        const root = projectRoot(rawCwd, { opsInternal: 'refuse' });
        if (path.resolve(root) !== path.resolve(rawCwd)) throw new Error(`cwd is not a project root (its root is "${root}")`);
        target = path.resolve(root);
      } catch (e) {
        bad(e instanceof Error ? e.message : String(e));
        return;
      }
    }
    if (!target) {
      bad('no target project: pass cwd, or call from a Session Manager chat session whose project can be resolved');
      return;
    }

    const t = now();
    const found = findWords(originClaudeSessionId, quote, t);
    if (!found) {
      refuse(403, 'human_request_unverified', 'humanRequestQuote was not found in what the human said in this chat session (a plain no never counts). Any wording counts; an app restart clears the record. Ask the human again, then quote the reply');
      return;
    }
    const current = store().getVideoScriptSwitch(target);
    const promptMs = Number(found.at);
    const changedMs = current && current.changedAt ? Date.parse(current.changedAt) : NaN;
    if (!Number.isFinite(promptMs) || (Number.isFinite(changedMs) && !(promptMs > changedMs))) {
      refuse(409, 'request_older_than_switch', "the human's request is not newer than the switch's last change; ask the human again");
      return;
    }

    const wordsKey = found.key;
    // Reserved synchronously: there is no await between this check and the write.
    if (wordsKey && !wordsOnce.reserve(wordsKey, t)) {
      refuse(409, 'request_already_used', 'these words already authorized a change of this switch; ask the human one question per project on a single card');
      return;
    }

    const promptAt = new Date(promptMs).toISOString();
    let saved;
    try {
      const storedQuote = (found.question ? `${found.question} — Answer: ${found.text}` : found.text).slice(0, 2000);
      saved = store().setVideoScriptSwitch(target, enabled, { via: 'agent', claudeSessionId: originClaudeSessionId, quote: storedQuote, promptAt });
    } catch (e) {
      if (wordsKey) wordsOnce.release(wordsKey);
      sendJson(res, 500, { ok: false, error: 'switch_write_failed', details: e instanceof Error ? e.message : String(e) });
      return;
    }
    pushPagesChanged(saved.cwd, deps.notifyPagesChanged);
    try {
      audit('video_script_switch_changed', {
        cwd: saved.cwd, enabled: saved.enabled, via: 'agent', claudeSessionId: originClaudeSessionId, quote,
        humanText: found.text.slice(0, 2000), humanVia: found.via, question: found.question || null,
      });
    } catch { /* audit is best-effort, like the Task switch route */ }

    sendJson(res, 200, {
      ok: true,
      cwd: saved.cwd,
      enabled: saved.enabled,
      changedAt: saved.changedAt,
      by: saved.by,
      previous: {
        enabled: !!(current && current.enabled),
        by: current ? current.by : null,
      },
    });
  });
}

module.exports = { registerVideoScriptSwitchRoute, MAX_SWITCH_BODY_BYTES, ROUTE_PATH };
