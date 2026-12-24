/**
 * taskSwitchRoute.cjs — the agent path for 'Scripts may run Tasks'.
 *
 *   POST /admin/tasks/switch  (body ≤ 64 KiB)
 *     { enabled, humanRequestQuote, originClaudeSessionId, cwd?, originProjectRoot? }
 *     Sets ONE project's switch on or off, only on words a human said. The app
 *     proves WHO spoke and records it; the agent interprets WHAT they meant,
 *     so no wording is required. Exactly one evidence (both/neither => 400).
 *     Every refusal writes and audits nothing.
 *     humanRequestQuote — humanPromptLedger.findHumanWords in the calling chat:
 *       403 human_request_unverified: not found there (or a bare 'no').
 *       409 request_already_used: one human message changes one project (in-memory, 24 h).
 *     needsYou {app,id} — an answered Needs-you item. No session binds it, so its
 *     app-written title must name the switch and the project (or title + answer
 *     name the project); the item's cwd/epicId are NEVER used. In order:
 *       403 human_request_unverified: missing, unanswered or blank answer;
 *       403 caller_not_interactive: the session resolves to no Epic (jobs, Tasks);
 *       403 quote_does_not_name_switch / quote_does_not_name_project: the title;
 *       403 human_request_unverified: the answer is a bare refusal;
 *       409 request_already_used: by.needsYou of any project is this item;
 *       409 request_older_than_switch: answered over NEEDS_YOU_MAX_AGE_MS ago.
 *     Both: 409 request_older_than_switch when the words are not later than the
 *     switch's last change, so an instruction never undoes a later click.
 *     Success: setTaskSwitch(target, enabled, { via:'agent', claudeSessionId, quote,
 *     promptAt, needsYou? }) with quote '<words>' or '<question> — Answer: <words>';
 *     one task_switch_changed audit event (humanText, humanVia = how the human said
 *     it, question; `via` stays the writer, 'agent'); the held interactive slot
 *     re-synced; 200 { ok, cwd, enabled, changedAt, by, previous, evidence? }.
 *     Setting the value the switch already has re-stamps the attribution.
 *
 * Live proof is an architect probe after release: this is an authed admin route
 * and job sandboxes have no host loopback.
 *
 * Trust boundary: the admin token. Any caller holding it is trusted to call this
 * route; caller_not_interactive only refuses origin session ids that resolve to
 * no Epic (jobs, Tasks) — it does not authenticate the caller. What a caller
 * cannot do is forge the evidence: scripts, scheduled jobs and Tasks never have
 * their prompts recorded in humanPromptLedger (only the Chat view records them),
 * so a quote from them never verifies.
 * Registered by taskAdminRoutes.cjs registerAdminRoute.
 */
'use strict';

const path = require('node:path');
const { z } = require('zod');
const { readBody, sendJson } = require('../feedback-remote/localAdminHttp.cjs');

const MAX_SWITCH_BODY_BYTES = 64 * 1024;

const switchBodySchema = z.object({
  enabled: z.boolean(),
  humanRequestQuote: z.string().min(1).max(2000).optional(),
  needsYou: z.object({ app: z.string().min(1).max(40), id: z.string().min(1).max(128) }).strict().optional(),
  originClaudeSessionId: z.string().min(1).max(128),
  cwd: z.string().min(1).optional(),
  originProjectRoot: z.string().min(1).optional(),
}).strict().refine((b) => (b.humanRequestQuote === undefined) !== (b.needsYou === undefined), {
  message: 'pass exactly one of humanRequestQuote or needsYou',
});

const SWITCH_RE = /(^|[^a-z0-9])scripts?\s+(may|can)\s+run\s+tasks?($|[^a-z0-9])/;

/** True when a Needs-you title names the 'Scripts may run Tasks' switch (case, quote-mark, hyphen variants). */
function quoteNamesTaskSwitch(quote) {
  if (typeof quote !== 'string') return false;
  const q = quote
    .toLowerCase()
    .replace(/[-_'"‘’‚‛“”„‟′″`]/g, ' ')
    .replace(/\s+/g, ' ');
  return SWITCH_RE.test(q);
}

const NEEDS_YOU_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const USED_WORDS_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * @param {{ registerRoute: Function }} adminHttp
 * @param {{ findHumanWords?: Function, resolveProjectContext?: Function,
 *   resolveProjectRoot?: Function, taskSwitch?: any, appendAuditEvent?: Function,
 *   quoteNamesTarget?: Function, findNeedsYouItem?: Function, now?: () => number }} [deps]
 */
function registerTaskSwitchRoute(adminHttp, deps = {}) {
  const findWords = deps.findHumanWords
    || ((/** @type {string} */ s, /** @type {string} */ q, /** @type {number} */ n) => require('../feedback-remote/humanPromptLedger.cjs').findHumanWords(s, q, n));
  const resolveContext = deps.resolveProjectContext
    || ((/** @type {any} */ o) => require('../projectRootResolve.cjs').resolveProjectContext(o));
  const projectRoot = deps.resolveProjectRoot
    || ((/** @type {string} */ c, /** @type {any} */ o) => require('../opsOwnership.cjs').resolveProjectRoot(c, o));
  const taskSwitch = () => deps.taskSwitch || require('./taskSwitch.cjs');
  const audit = deps.appendAuditEvent
    || ((/** @type {string} */ k, /** @type {any} */ f) => require('../telemetry/auditLog.cjs').appendAuditEvent(k, f));
  const namesTarget = deps.quoteNamesTarget
    || ((/** @type {string} */ q, /** @type {string} */ c) => require('../feedback-remote/crossProjectFeedback.cjs').quoteNamesTarget(q, c));
  const now = deps.now || Date.now;
  /** findHumanWords key -> when it was used: one human message changes one project. @type {Map<string, number>} */
  const usedWords = new Map();
  const findNeedsYouItem = deps.findNeedsYouItem
    || (async (/** @type {string} */ app, /** @type {string} */ id) => {
      const items = await require('../feedback-remote/needsYouStore.cjs').listNeedsYou({ app });
      return items.find((/** @type {any} */ it) => it.id === id) || null;
    });

  adminHttp.registerRoute('POST', '/admin/tasks/switch', async (/** @type {any} */ req, /** @type {any} */ res) => {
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
    const { enabled, humanRequestQuote, needsYou, originClaudeSessionId, cwd: rawCwd, originProjectRoot } = parsed.data;

    // The calling session's own project.
    let origin = null;
    /** @type {any} */
    let ctx = null;
    try {
      ctx = resolveContext({ originClaudeSessionId, originProjectRoot });
      const o = ctx && (ctx.epicCwd || ctx.cwd);
      if (typeof o === 'string' && o) origin = path.resolve(o);
    } catch { origin = null; ctx = null; }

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
    /** @type {{ text: string, at: number, via: string, key?: string, question?: string } | null} */
    let found = null;
    if (needsYou) {
      /** @type {any} */
      let item = null;
      try { item = await findNeedsYouItem(needsYou.app, needsYou.id); } catch { item = null; }
      const answeredMs = item && typeof item.answeredAt === 'string' ? Date.parse(item.answeredAt) : NaN;
      if (!item || item.status !== 'answered' || !Number.isFinite(answeredMs) || typeof item.title !== 'string' || typeof item.answer !== 'string' || !item.answer.trim()) {
        refuse(403, 'human_request_unverified', `Needs-you item ${needsYou.app}/${needsYou.id} was not found or the human has not answered it`);
        return;
      }
      if (!ctx || typeof ctx.epicId !== 'string' || !ctx.epicId) {
        refuse(403, 'caller_not_interactive', 'only an interactive Epic chat session may cite a Needs-you answer');
        return;
      }
      if (!quoteNamesTaskSwitch(item.title)) {
        refuse(403, 'quote_does_not_name_switch', "the Needs-you question does not name the 'Scripts may run Tasks' switch");
        return;
      }
      if (!namesTarget(item.title, target) && !namesTarget(`${item.title} ${item.answer}`, target)) {
        refuse(403, 'quote_does_not_name_project', `the Needs-you question does not name the target project (${path.basename(target)})`);
        return;
      }
      if (require('../feedback-remote/humanPromptLedger.cjs').isBareRefusal(item.answer)) {
        refuse(403, 'human_request_unverified', `the human answered no to Needs-you item ${needsYou.app}/${needsYou.id}`);
        return;
      }
      let used = false;
      try {
        used = taskSwitch().listTaskProjects().some((/** @type {any} */ e) =>
          e && e.by && e.by.needsYou && e.by.needsYou.app === needsYou.app && e.by.needsYou.id === needsYou.id);
      } catch { used = true; }
      if (used) {
        refuse(409, 'request_already_used', `Needs-you item ${needsYou.app}/${needsYou.id} already authorized a switch change; ask the human again`);
        return;
      }
      if (t - answeredMs > NEEDS_YOU_MAX_AGE_MS) {
        refuse(409, 'request_older_than_switch', 'the Needs-you answer is more than 7 days old; ask the human again');
        return;
      }
      found = { text: item.answer, at: answeredMs, via: 'answer', question: item.title };
    } else {
      found = findWords(originClaudeSessionId, humanRequestQuote, t) || null;
    }
    if (!found) {
      refuse(403, 'human_request_unverified', 'humanRequestQuote was not found in what the human said in this chat session (a plain no never counts). Any wording counts; an app restart clears the record. Ask the human again, then quote the reply');
      return;
    }
    const current = taskSwitch().getTaskSwitch(target);
    const promptMs = Number(found.at);
    const changedMs = current && current.changedAt ? Date.parse(current.changedAt) : NaN;
    if (!Number.isFinite(promptMs) || (Number.isFinite(changedMs) && !(promptMs > changedMs))) {
      refuse(409, 'request_older_than_switch', "the human's request is not newer than the switch's last change; ask the human again");
      return;
    }

    const wordsKey = found.key;
    if (wordsKey) {
      for (const [k, at] of usedWords) if (t - at > USED_WORDS_TTL_MS) usedWords.delete(k);
      if (usedWords.has(wordsKey)) {
        refuse(409, 'request_already_used', 'these words already authorized a change of this switch; ask the human one question per project on a single card');
        return;
      }
      // Reserved synchronously: there is no await between this check and the write.
      usedWords.set(wordsKey, t);
    }

    const promptAt = new Date(promptMs).toISOString();
    let saved;
    try {
      const storedQuote = (found.question ? `${found.question} — Answer: ${found.text}` : found.text).slice(0, 2000);
      saved = taskSwitch().setTaskSwitch(target, enabled, {
        via: 'agent', claudeSessionId: originClaudeSessionId, quote: storedQuote, promptAt,
        ...(needsYou ? { needsYou: { app: needsYou.app, id: needsYou.id } } : {}),
      });
    } catch (e) {
      if (wordsKey) usedWords.delete(wordsKey);
      sendJson(res, 500, { ok: false, error: 'switch_write_failed', details: e instanceof Error ? e.message : String(e) });
      return;
    }
    try {
      audit('task_switch_changed', {
        cwd: saved.cwd, enabled: saved.enabled, via: 'agent', claudeSessionId: originClaudeSessionId,
        quote: needsYou ? found.question : humanRequestQuote,
        humanText: found.text.slice(0, 2000), humanVia: found.via, question: found.question || null,
        ...(needsYou ? { evidence: 'needs-you', needsYou: { app: needsYou.app, id: needsYou.id } } : found.question ? { evidence: 'answered-question' } : {}),
      });
    } catch { /* audit is best-effort, like taskIpc */ }
    try { taskSwitch().syncInteractiveReserve(); } catch { /* a failed sync never changes the response */ }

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
      ...(needsYou ? { evidence: { needsYou: { app: needsYou.app, id: needsYou.id } } } : {}),
    });
  });
}

module.exports = { registerTaskSwitchRoute, quoteNamesTaskSwitch, MAX_SWITCH_BODY_BYTES, NEEDS_YOU_MAX_AGE_MS };
