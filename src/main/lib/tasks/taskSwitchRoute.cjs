/**
 * taskSwitchRoute.cjs — the agent path for 'Scripts may run Tasks'.
 *
 *   POST /admin/tasks/switch  (body ≤ 64 KiB)
 *     { enabled, humanRequestQuote, originClaudeSessionId, cwd?, originProjectRoot? }
 *     Sets ONE project's switch on or off, and only on a verbatim quote of what
 *     the human typed in the calling chat session (humanPromptLedger). Checks,
 *     in order, each refusal writing and auditing nothing:
 *       1. 403 human_request_unverified — the quote is not in a prompt the
 *          human typed in originClaudeSessionId (the ledger is the only proof);
 *       2. 403 quote_does_not_name_switch — the quote does not say
 *          'Scripts may run Tasks' (quoteNamesTaskSwitch);
 *       3. 403 quote_does_not_name_project — the target is not the calling
 *          session's own project and the quote does not name it
 *          (crossProjectFeedback.quoteNamesTarget);
 *       4. 409 request_older_than_switch — the matched prompt is not later
 *          than the switch's last change: one human instruction authorizes one
 *          write, and never undoes a later click.
 *     Answered-question path: when the quote is in no typed prompt, it may be
 *     contained in a Needs-you question in the same session the human answered
 *     affirmatively (humanPromptLedger.findAffirmedQuestion; delegate / 'no' /
 *     unanswered never match => 1. above). Then 2. applies, 3. applies even for
 *     the session's own project, and
 *       3b. 403 question_does_not_state_direction — the question has no
 *           direction word matching `enabled` (turn on/enable/switch on/turned on
 *           vs turn off/disable/switch off/turned off), or states both
 *           directions (on-words and off-words, e.g. 'currently disabled ... turn on').
 *           Each cause returns its own reason: both directions => 'names both
 *           turning the switch on and turning it off; ask again with only the
 *           requested direction'; no matching word => 'does not say to turn the
 *           switch on/off';
 *     4. uses the answer's time; the stored quote is '<question> — Answer: <answer>'
 *     and the audit carries evidence:'answered-question'.
 *     Consent-reply path: when the quote is in no typed prompt and no answered
 *     question, it may be a consent reply (humanPromptLedger.findConsentReply:
 *     a live human prompt <= 200 chars starting with yes/ok/do it/go ahead/…,
 *     no negation/deferral token, quote = whole prompt or a >= 20-char piece of
 *     its first sentence). The prompt's replyTo (the AGENT's final text of the
 *     turn right before it) only locates what the consent refers to: its
 *     sentence(s) naming the switch are the askSentence. Checks, in order:
 *     2. 403 quote_does_not_name_switch (no replyTo sentence names it);
 *     3. 403 quote_does_not_name_project (askSentence, even for the own
 *     project); 3b. 403 question_does_not_state_direction (askSentence has a
 *     negation token, both directions, none, the other one, or two sentences
 *     disagree; Needs-you-wide patterns, 'switch on <Capitalized place>' is not
 *     an ON word); 3c. 409 request_already_used when any listTaskProjects()
 *     entry's by.consentReply has this prompt + promptAt (one 'do it' changes
 *     one project); 4. as above with the prompt's time. Not a consent reply, or
 *     ledger empty after restart => 1. Stored quote '<askSentence> — Reply:
 *     <prompt>', by.consentReply { prompt, askSentence }, audit
 *     evidence:'consent-reply'.
 *     Needs-you path: the body cites needsYou {app,id} INSTEAD of humanRequestQuote
 *     (exactly one; both/neither => 400). The item (deps.findNeedsYouItem, default
 *     needsYouStore.listNeedsYou) is the human's words only when the human answered
 *     it in the app. Checks, in order: 1. 403 human_request_unverified (missing /
 *     not 'answered' / no answeredAt); 1b. 403 caller_not_interactive (the session
 *     resolves to no Epic: jobs, Tasks); 2. on the title; 3. on title (or title +
 *     answer), even for the own project: naming is text-based via quoteNamesTarget,
 *     an item's cwd/epicId fields are NEVER used for authorization; 3b. 403
 *     question_does_not_state_direction unless (a) the answer is a bare yes
 *     (isAffirmativeAnswer) and the title states only `enabled` with no
 *     negation/deferral token, or (b) the answer
 *     states only `enabled` and has no negation/deferral token (no, not, n't,
 *     never, later, wait, hold, cancel, pause, instead, unless, but, only, after;
 *     'keep (it) off' is a direction phrase for enabled:false) — a refusal never
 *     reads as consent; 3c. 409 request_already_used when any listTaskProjects()
 *     entry's by.needsYou is this {app,id}: one answered item authorizes at most
 *     one change across all projects; 4. 409 request_older_than_switch when
 *     answeredAt is more than NEEDS_YOU_MAX_AGE_MS (7 days) before now, or not
 *     later than the switch's last change. A findNeedsYouItem that throws => 1.
 *     (fail closed). Every refusal writes nothing. Stored quote
 *     '<title> — Answer: <answer>', attribution + audit carry needsYou, audit
 *     evidence:'needs-you', response adds evidence.
 *     Success: setTaskSwitch(target, enabled, { via:'agent', claudeSessionId,
 *     quote, promptAt }), one task_switch_changed audit event, the held
 *     interactive slot re-synced, 200 { ok, cwd, enabled, changedAt, by, previous }.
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

/** True when the quote names the 'Scripts may run Tasks' switch (case, quote-mark, hyphen variants). */
function quoteNamesTaskSwitch(quote) {
  if (typeof quote !== 'string') return false;
  const q = quote
    .toLowerCase()
    .replace(/[-_'"‘’‚‛“”„‟′″`]/g, ' ')
    .replace(/\s+/g, ' ');
  return SWITCH_RE.test(q);
}

const ON_RE = /(^|[^a-z0-9])(turn(ed)?\s+on|enabled?|switch(ed)?\s+on)($|[^a-z0-9])/;
const OFF_RE = /(^|[^a-z0-9])(turn(ed)?\s+off|disabled?|switch(ed)?\s+off)($|[^a-z0-9])/;
// Needs-you path only: also 'turn it on', 'switch it off', 'keep (it) off'. The quote
// path keeps ON_RE/OFF_RE unchanged ('turn it off' there is not a direction word).
const NY_ON_RE = /(^|[^a-z0-9])(turn(ed)?\s+(it\s+)?on|enabled?|switch(ed)?\s+(it\s+)?on)($|[^a-z0-9])/;
const NY_OFF_RE = /(^|[^a-z0-9])(turn(ed)?\s+(it\s+)?off|disabled?|switch(ed)?\s+(it\s+)?off|keep\s+(it\s+)?off)($|[^a-z0-9])/;

/**
 * Which direction words the text contains: { on } when ON_RE matches, { off } when OFF_RE matches.
 * @param {unknown} text
 * @param {boolean} [needsYou] use the Needs-you path's wider patterns
 * @returns {{ on: boolean, off: boolean }}
 */
function directionWords(text, needsYou = false) {
  if (typeof text !== 'string') return { on: false, off: false };
  const t = text.toLowerCase().replace(/[-_]/g, ' ').replace(/\s+/g, ' ');
  return needsYou ? { on: NY_ON_RE.test(t), off: NY_OFF_RE.test(t) } : { on: ON_RE.test(t), off: OFF_RE.test(t) };
}

/**
 * True when the text states only the direction `enabled` (on-words for true, off-words for false); false when it states both.
 * @param {unknown} text
 * @param {boolean} enabled
 * @param {boolean} [needsYou]
 * @returns {boolean}
 */
function statesDirection(text, enabled, needsYou = false) {
  const { on, off } = directionWords(text, needsYou);
  if (on && off) return false;
  return enabled ? on : off;
}

const NEEDS_YOU_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// Any of these tokens means the text is not a plain consent (shared with humanPromptLedger).
const { NEGATION_RE, sentenceSpans } = require('../feedback-remote/humanQuoteSentences.cjs');

/**
 * Consent-reply path: the replyTo sentences naming the switch, and whether
 * they state only `enabled`. 'switch on <Capitalized place>' ('switch on
 * Scheduler') is a location, not an ON word.
 * @param {string} replyTo
 * @param {boolean} enabled
 * @returns {{ askSentence: string, direction: 'ok' | 'none' | 'both' | 'negated' | 'wrong' } | null}
 */
function consentAsk(replyTo, enabled) {
  const sentences = sentenceSpans(replyTo)
    .map((sp) => replyTo.slice(sp.start, sp.end))
    .filter((txt) => quoteNamesTaskSwitch(txt));
  if (sentences.length === 0) return null;
  /** @type {Set<boolean>} */
  const dirs = new Set();
  /** @type {'ok' | 'none' | 'both' | 'negated' | 'wrong'} */
  let direction = 'ok';
  for (const txt of sentences) {
    const cleaned = txt.replace(/\bswitch(ed)?(\s+)on(\s+)(?=[A-Z])/g, 'switch$1$2at$3');
    if (NEGATION_RE.test(norm(cleaned))) { direction = 'negated'; break; }
    const w = directionWords(cleaned, true);
    if (w.on && w.off) { direction = 'both'; break; }
    if (w.on) dirs.add(true);
    if (w.off) dirs.add(false);
  }
  if (direction === 'ok') {
    if (dirs.size === 0) direction = 'none';
    else if (dirs.size > 1) direction = 'both';
    else if (!dirs.has(enabled)) direction = 'wrong';
  }
  return { askSentence: sentences.join(' ').slice(0, 2000), direction };
}

/**
 * Needs-you rule 3b: (a) bare-yes answer + title states only `enabled`, or
 * (b) answer states only `enabled` and carries no negation/deferral token.
 * @param {string} title @param {string} answer @param {boolean} enabled @param {(a: string) => boolean} isAffirmative
 */
/** Ledger-style normalization (whitespace collapsed, lowercased). @param {string} s */
function normalizeText(s) {
  return s.replace(/\s+/g, ' ').trim().toLowerCase();
}

/** Lower-case + fold curly quotes/backticks to "'" (title and answer alike). @param {string} s */
function norm(s) {
  return s.toLowerCase().replace(/[’‘`]/g, "'");
}

function needsYouStatesDirection(title, answer, enabled, isAffirmative) {
  const t = norm(title);
  if (isAffirmative(answer) && statesDirection(title, enabled, true) && !NEGATION_RE.test(t)) return true;
  const a = norm(answer);
  return statesDirection(answer, enabled, true) && !NEGATION_RE.test(a);
}

/**
 * @param {{ registerRoute: Function }} adminHttp
 * @param {{ findHumanPromptContaining?: Function, resolveProjectContext?: Function,
 *   resolveProjectRoot?: Function, taskSwitch?: any, appendAuditEvent?: Function,
 *   quoteNamesTarget?: Function, findAffirmedQuestion?: Function, now?: () => number }} [deps]
 */
function registerTaskSwitchRoute(adminHttp, deps = {}) {
  const findPrompt = deps.findHumanPromptContaining
    || ((/** @type {string} */ s, /** @type {string} */ q, /** @type {number} */ n) => require('../feedback-remote/humanPromptLedger.cjs').findHumanPromptContaining(s, q, n));
  const findAffirmed = deps.findAffirmedQuestion
    || ((/** @type {string} */ s, /** @type {string} */ q, /** @type {number} */ n) => require('../feedback-remote/humanPromptLedger.cjs').findAffirmedQuestion(s, q, n));
  const resolveContext = deps.resolveProjectContext
    || ((/** @type {any} */ o) => require('../projectRootResolve.cjs').resolveProjectContext(o));
  const projectRoot = deps.resolveProjectRoot
    || ((/** @type {string} */ c, /** @type {any} */ o) => require('../opsOwnership.cjs').resolveProjectRoot(c, o));
  const taskSwitch = () => deps.taskSwitch || require('./taskSwitch.cjs');
  const audit = deps.appendAuditEvent
    || ((/** @type {string} */ k, /** @type {any} */ f) => require('../telemetry/auditLog.cjs').appendAuditEvent(k, f));
  const namesTarget = deps.quoteNamesTarget
    || ((/** @type {string} */ q, /** @type {string} */ c) => require('../feedback-remote/crossProjectFeedback.cjs').quoteNamesTarget(q, c));
  const isAffirmative = deps.isAffirmativeAnswer
    || ((/** @type {string} */ a) => require('../feedback-remote/humanPromptLedger.cjs').isAffirmativeAnswer(a));
  const findConsent = deps.findConsentReply
    || ((/** @type {string} */ s, /** @type {string} */ q, /** @type {number} */ n) => require('../feedback-remote/humanPromptLedger.cjs').findConsentReply(s, q, n));
  const now = deps.now || Date.now;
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
    /** @type {{ text: string, at: number } | null} */
    let found = null;
    /** @type {{ question: string, answer: string, at: number } | null} */
    let affirmed = null;
    let quote = humanRequestQuote || '';
    if (needsYou) {
      /** @type {any} */
      let item = null;
      try { item = await findNeedsYouItem(needsYou.app, needsYou.id); } catch { item = null; }
      const answeredMs = item && typeof item.answeredAt === 'string' ? Date.parse(item.answeredAt) : NaN;
      if (!item || item.status !== 'answered' || !Number.isFinite(answeredMs) || typeof item.title !== 'string' || typeof item.answer !== 'string') {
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
      if (!needsYouStatesDirection(item.title, item.answer, enabled, isAffirmative)) {
        refuse(403, 'question_does_not_state_direction', `the Needs-you question and answer do not state only turning the switch ${enabled ? 'on' : 'off'}`);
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
      found = { text: item.title, at: answeredMs };
      affirmed = { question: item.title, answer: item.answer, at: answeredMs };
      quote = item.title;
    } else {
      found = findPrompt(originClaudeSessionId, quote, t);
      // A typed prompt that does not name the switch is not accepted on its own;
      // it may still be a consent reply to an ask that did (below).
      if (found && !quoteNamesTaskSwitch(quote) && findConsent(originClaudeSessionId, quote, t)) found = null;
    }
    /** @type {{ text: string, replyTo: string, at: number } | null} */
    let consent = null;
    let askSentence = '';
    if (!found) {
      affirmed = findAffirmed(originClaudeSessionId, quote, t) || null;
      if (!affirmed) consent = findConsent(originClaudeSessionId, quote, t) || null;
      if (consent) {
        const ask = consentAsk(consent.replyTo, enabled);
        if (!ask) {
          refuse(403, 'quote_does_not_name_switch', "the message the human replied to does not name the 'Scripts may run Tasks' switch");
          return;
        }
        if (!namesTarget(ask.askSentence, target)) {
          refuse(403, 'quote_does_not_name_project', `the message the human replied to does not name the target project (${path.basename(target)})`);
          return;
        }
        if (ask.direction !== 'ok') {
          refuse(403, 'question_does_not_state_direction', ask.direction === 'both'
            ? 'the message the human replied to names both turning the switch on and turning it off; ask again with only the requested direction'
            : ask.direction === 'negated'
              ? 'the message the human replied to says not to change the switch (negation/deferral); ask again'
              : `the message the human replied to does not say to turn the switch ${enabled ? 'on' : 'off'}`);
          return;
        }
        const consentNorm = normalizeText(consent.text);
        const consentAt = new Date(consent.at).toISOString();
        let used = false;
        try {
          used = taskSwitch().listTaskProjects().some((/** @type {any} */ e) =>
            e && e.by && e.by.consentReply && e.by.promptAt === consentAt && normalizeText(e.by.consentReply.prompt) === consentNorm);
        } catch { used = true; }
        if (used) {
          refuse(409, 'request_already_used', "the human's consent reply already authorized a switch change; ask the human again");
          return;
        }
        askSentence = ask.askSentence;
        found = { text: consent.text, at: consent.at };
      } else if (!affirmed) {
        refuse(403, 'human_request_unverified', 'humanRequestQuote was not found in a prompt the human typed, or in a question the human answered yes to, in this chat session');
        return;
      }
      if (affirmed) found = { text: affirmed.question, at: affirmed.at };
    }
    if (!found) return;
    if (!needsYou && !consent && !quoteNamesTaskSwitch(quote)) {
      refuse(403, 'quote_does_not_name_switch', "the human's quote does not name the 'Scripts may run Tasks' switch");
      return;
    }
    if (!needsYou && !consent && (affirmed || target !== origin) && !namesTarget(quote, target)) {
      refuse(403, 'quote_does_not_name_project', affirmed
        ? `the answered question does not name the target project (${path.basename(target)})`
        : `the target is not this session's project and the human's quote does not name it (${path.basename(target)})`);
      return;
    }
    if (!needsYou && affirmed && !statesDirection(affirmed.question, enabled)) {
      const words = directionWords(affirmed.question);
      refuse(403, 'question_does_not_state_direction', words.on && words.off
        ? 'the answered question names both turning the switch on and turning it off; ask again with only the requested direction'
        : `the answered question does not say to turn the switch ${enabled ? 'on' : 'off'}`);
      return;
    }
    const current = taskSwitch().getTaskSwitch(target);
    const promptMs = Number(found.at);
    const changedMs = current && current.changedAt ? Date.parse(current.changedAt) : NaN;
    if (!Number.isFinite(promptMs) || (Number.isFinite(changedMs) && !(promptMs > changedMs))) {
      refuse(409, 'request_older_than_switch', "the human's request is not newer than the switch's last change; ask the human again");
      return;
    }

    const promptAt = new Date(promptMs).toISOString();
    let saved;
    try {
      const storedQuote = (consent ? `${askSentence} — Reply: ${consent.text}` : affirmed ? `${affirmed.question} — Answer: ${affirmed.answer}` : quote).slice(0, 2000);
      saved = taskSwitch().setTaskSwitch(target, enabled, {
        via: 'agent', claudeSessionId: originClaudeSessionId, quote: storedQuote, promptAt,
        ...(needsYou ? { needsYou: { app: needsYou.app, id: needsYou.id } } : {}),
        ...(consent ? { consentReply: { prompt: consent.text.slice(0, 2000), askSentence } } : {}),
      });
    } catch (e) {
      sendJson(res, 500, { ok: false, error: 'switch_write_failed', details: e instanceof Error ? e.message : String(e) });
      return;
    }
    try {
      audit('task_switch_changed', { cwd: saved.cwd, enabled: saved.enabled, via: 'agent', claudeSessionId: originClaudeSessionId, quote, ...(needsYou ? { evidence: 'needs-you', needsYou: { app: needsYou.app, id: needsYou.id } } : consent ? { evidence: 'consent-reply', askSentence } : affirmed ? { evidence: 'answered-question' } : {}) });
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

module.exports = { registerTaskSwitchRoute, quoteNamesTaskSwitch, needsYouStatesDirection, MAX_SWITCH_BODY_BYTES, NEEDS_YOU_MAX_AGE_MS };
