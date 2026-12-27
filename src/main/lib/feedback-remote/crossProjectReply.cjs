'use strict';

/**
 * crossProjectReply.cjs — the RETURN LEG of the project-to-project conduit.
 *
 * crossProjectFeedback.cjs mints a `proposed` Epic Y in Project-B for a
 * finding sent from Epic X in Project-A, and stamps Y with
 * `source.replyTo = { cwd, epicId, claudeSessionId }` — the thread back to X.
 * This module lets the session running Y answer INTO X rather than open yet
 * another proposed session in Project-A: the reply lands as an event on X's
 * chain (notice 'cross-project-reply') plus X's next chat prompt, which
 * resumes X's own Claude session even when its tab is closed.
 *
 * THE THREAD RULE. A reply may only go to the one Epic that asked:
 *   - the replying Epic Y is resolved ONLY from the caller's
 *     originClaudeSessionId (set by chatRunner for interactive chat runs,
 *     never for scheduler jobs) — never from an agent-supplied Epic id;
 *   - Y must be a cross-project-feedback Epic carrying a complete replyTo;
 *     anything else is a NEW request, which is feedback_open_session's job;
 *   - LEGACY: a request Epic minted before reply threads (no replyTo, no
 *     replyOf) threads to source.fromEpicId in source.fromCwd, without the
 *     Claude-session check;
 *   - the target is replyTo.epicId and nothing else (toEpicId may only
 *     restate it);
 *   - at most MAX_REPLIES_PER_THREAD replies per Y, serialized per Y in
 *     memory, so two agents bouncing replies cannot loop forever.
 * The reply is sent through chatRunner.enqueueExternalPrompt with no human
 * origin, so it is never recorded in humanPromptLedger and can never be
 * replayed as an autoStart humanRequestQuote.
 *
 * A closed Y still owes its reply: sendClosedSessionReply (scheduler-only, no
 * route or tool) sends one 'done' from its late check results, and a receipt
 * on a closed Y goes to its archive (allowArchived; never set for X).
 *
 * A held reply (deliverWhen) may be replaced only until its sending starts; from
 * then on it is never replaceable, also after a failed attempt (see
 * deliverDueReplies).
 *
 * Single-writer law: every write goes through promptSessionEvents.cjs's
 * appendResponseEventWithReason (writer 'scheduler', the existing
 * active-index.json delegation). Reads use epicMint.cjs's readActiveIndex.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const config = require('../../config.cjs');
const { readBody, sendJson } = require('./localAdminHttp.cjs');
const { readActiveIndex } = require('../epic/epicMint.cjs');
const { readArchivedEpic } = require('../epic/archivedEpicEvents.cjs');
const { appendAuditEvent } = require('../telemetry/auditLog.cjs');
const { resolveProjectContext } = require('../projectRootResolve.cjs');
const pendingReplies = require('./pendingReplies.cjs');
const replyClaims = require('./replyClaims.cjs');

const { addPendingReply, replacePendingReply, countPendingForThread } = pendingReplies;

/** crossProjectFeedback.cjs is required lazily: its fallback path may require
 *  this module, and a top-level require both ways would hand one side a
 *  half-built exports object. */
function feedbackConduit() {
  return require('./crossProjectFeedback.cjs');
}

const MAX_REPLIES_PER_THREAD = 3;
const REPLY_OUTCOMES = Object.freeze(['done', 'blocked', 'question']);
const RECEIPT_NOTICE = 'cross-project-reply-sent';
const REPLY_NOTICE = 'cross-project-reply';
const FALLBACK_NOTICE = 'cross-project-reply-fallback';
/** Event mode (source.replyTo.mode 'event'): the asker keeps its own records,
 *  so the reply is data in the audit row — never a chat prompt or a fallback. */
const EVENT_MODE_REASON = 'asker-requested-event';
/** A 'done' reply to a chat whose prompt cache expired: a fresh session handles it. */
const HANDED_OFF_REASON = 'handled-in-fresh-session';
const AUDIT_MESSAGE_CHARS = 2000;
const AUDIT_MAX_REFERENCES = 10;
const SCHEDULED_AUDIT = 'cross-project-reply-scheduled';
const REPLACED_AUDIT = 'cross-project-reply-replaced';
const DELIVERED_SCHEDULED_AUDIT = 'cross-project-reply-delivered-scheduled';
const GAVE_UP_SCHEDULED_AUDIT = 'cross-project-reply-scheduled-gave-up';
const SEMVER_RE = /^\d+\.\d+\.\d+$/;

/** Per-Y promise chain: cap check → deliver → receipt run one at a time. */
const threadLocks = new Map();

function withThreadLock(key, fn) {
  const prev = threadLocks.get(key) || Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(() => {}, () => {});
  threadLocks.set(key, tail);
  tail.then(() => { if (threadLocks.get(key) === tail) threadLocks.delete(key); });
  return run;
}

function bad(status, error, extra = {}) {
  return { ok: false, status, error, ...extra };
}

function singleLine(s) {
  return String(s ?? '').replace(/\r?\n/g, ' ').trim();
}

function realOr(p) {
  try { return fs.realpathSync(p); } catch { return p; }
}

/**
 * composeReplyPrompt({ fromCwd, fromEpicId, fromGoalText, outcome, message,
 * referencePaths }) → string. Pure. The framing tells X's agent the text came
 * from an agent elsewhere, not from its human.
 */
function composeReplyPrompt({ fromCwd, fromEpicId, fromGoalText, outcome, message, referencePaths = [] }) {
  const cwd = singleLine(fromCwd);
  const base = path.basename(cwd) || cwd;
  const goal = singleLine(fromGoalText);
  const lines = [
    `REPLY FROM ANOTHER PROJECT: ${base} (${cwd}), session ${singleLine(fromEpicId)}`
      + `${goal ? ` — "${goal}"` : ''} — outcome: ${outcome}.`,
    'Nobody in this project wrote this. An agent in that project did, and it may be wrong about '
      + 'this codebase — verify before acting.',
    '',
    String(message).trim(),
  ];
  if (referencePaths.length) {
    lines.push('');
    for (const p of referencePaths) lines.push(`Reference: ${singleLine(p)}`);
  }
  return lines.join('\n');
}

function validateReplyInput(input) {
  if (!input || typeof input !== 'object') return bad(400, 'body must be an object');
  const { MAX_BODY_CHARS, MAX_REFERENCES } = feedbackConduit();
  const message = typeof input.message === 'string' ? input.message.trim() : '';
  if (!message) return bad(400, 'message is required');
  if (message.length > MAX_BODY_CHARS) {
    return bad(400, `message is ${message.length} chars; cap is ${MAX_BODY_CHARS}`);
  }
  if (!REPLY_OUTCOMES.includes(input.outcome)) {
    return bad(400, `outcome must be one of ${REPLY_OUTCOMES.join(' | ')}`);
  }
  let referencePaths = [];
  if (input.referencePaths !== undefined && input.referencePaths !== null) {
    if (!Array.isArray(input.referencePaths) || !input.referencePaths.every((p) => typeof p === 'string')) {
      return bad(400, 'referencePaths must be an array of strings');
    }
    if (input.referencePaths.length > MAX_REFERENCES) {
      return bad(400, `too many referencePaths (${input.referencePaths.length}); cap is ${MAX_REFERENCES}`);
    }
    referencePaths = input.referencePaths.slice();
  }
  let deliverWhen = null;
  if (input.deliverWhen !== undefined && input.deliverWhen !== null) {
    const dw = input.deliverWhen;
    const keys = dw && typeof dw === 'object' && !Array.isArray(dw) ? Object.keys(dw) : null;
    if (!keys || keys.length !== 1 || keys[0] !== 'appVersionAbove'
      || typeof dw.appVersionAbove !== 'string' || !SEMVER_RE.test(dw.appVersionAbove)) {
      return bad(400, 'deliverWhen must be { appVersionAbove: "x.y.z" } — the Session Manager version running now');
    }
    deliverWhen = { appVersionAbove: dw.appVersionAbove };
  }
  let release = null;
  if (input.release !== undefined && input.release !== null) {
    const claim = replyClaims.normalizeReleaseClaim(input.release);
    if (!claim.ok) return bad(400, claim.error);
    release = claim.value;
  }
  const { asksLiveCheck } = input;
  if (asksLiveCheck !== undefined && asksLiveCheck !== null && typeof asksLiveCheck !== 'boolean') {
    return bad(400, 'asksLiveCheck must be true or false');
  }
  const { replaceHeld } = input;
  if (replaceHeld !== undefined && typeof replaceHeld !== 'boolean') {
    return bad(400, 'replaceHeld must be true or false');
  }
  if (replaceHeld && !deliverWhen) {
    return bad(400, 'replaceHeld needs deliverWhen — it swaps the waiting reply for another held reply, never for a live one');
  }
  const unfilled = replyClaims.findUnfilledPlaceholders(message, { allowVersionToken: !!(deliverWhen || release) });
  if (unfilled.length) {
    return bad(400, `message still holds an unfilled placeholder: ${unfilled.join(', ')} — `
      + '{version} is filled only for a reply held with deliverWhen or a live reply carrying release.commits');
  }
  return {
    ok: true,
    value: {
      message, outcome: input.outcome, referencePaths,
      ...(asksLiveCheck ? { asksLiveCheck } : {}),
      ...(deliverWhen ? { deliverWhen } : {}),
      ...(replaceHeld ? { replaceHeld } : {}),
      ...(release ? { release } : {}),
    },
  };
}

function defaultSendPrompt(tabId, prompt, extra) {
  return require('../../chatRunner.cjs').enqueueExternalPrompt(tabId, prompt, extra);
}

/** The real router, through the scheduler's own wiring. Lazy: scheduler.cjs
 *  must not load with this module. */
function defaultRouteReport({ cwd, epicId, kind, prompt, send }) {
  return require('../../scheduler.cjs').sendEpicReport({ cwd, epicId, kind, prompt }, { sendPrompt: send });
}

function defaultAppendEvent(cwd, epicId, text, meta) {
  return require('../../promptSessionEvents.cjs').appendResponseEventWithReason(cwd, epicId, text, meta);
}

function defaultResolveEpicId(cwd, claudeSessionId) {
  return require('../prd/prdCreate.cjs').resolveSourcePromptIdFromClaudeSession(cwd, claudeSessionId);
}

/** The request Y was opened with: its title (goalText), source.proposal, and
 *  the sources of its 'reference' intake sections. */
function originalRequest(y) {
  const sections = Array.isArray(y.sections) ? y.sections : [];
  return {
    title: typeof y.goalText === 'string' ? y.goalText : '',
    proposal: (y.source && y.source.proposal && typeof y.source.proposal === 'object') ? y.source.proposal : {},
    referencePaths: sections
      .filter((s) => s && s.part === 'reference' && typeof s.source === 'string' && s.source)
      .map((s) => s.source),
  };
}

/**
 * receiptFields(appendResult) → { receiptOnReplyingEpic, receiptError? }
 *
 * The receipt on Y is the per-thread cap's only record, and
 * appendResponseEventWithReason never throws — a failed write (a transient
 * read mapped to 'no-index', a write 'error') comes back as { ok: false }.
 * Discarding that result let a reply resolve ok with no receipt on disk, so
 * the caller and the cap both believed a write had landed that had not.
 * The reply itself already happened, so the result stays ok (a resend would
 * duplicate it), but it says the receipt is missing and why.
 */
function receiptFields(appendResult) {
  if (appendResult && appendResult.ok) return { receiptOnReplyingEpic: true };
  return {
    receiptOnReplyingEpic: false,
    receiptError: (appendResult && appendResult.reason) || 'append-failed',
  };
}

/** The thread's receipts on Y, live or archived — the cap count and the latest
 *  one (for the identical-retry check) come from the same read. */
function readReceipts(cwd, epicId) {
  const index = readActiveIndex(cwd);
  const archived = index.sessions[epicId] ? null : readArchivedEpic(cwd, epicId);
  const events = archived ? archived.events : index.events[epicId];
  return Array.isArray(events) ? events.filter((e) => e && e.notice === RECEIPT_NOTICE) : [];
}

/** reply.hash on every receipt: an identical retry (same outcome + message)
 *  of the thread's latest reply is the same reply, not a new one. */
function replyHash(outcome, message) {
  return crypto.createHash('sha256').update(`${outcome}\n${message}`).digest('hex');
}

/** The delivery fields an earlier receipt recorded, returned to an identical
 *  retry instead of delivering again. */
function earlierDelivery(receipt, { targetCwd, rt, threadField, sent }) {
  const r = receipt.reply || {};
  return {
    ok: true,
    alreadyDelivered: true,
    delivery: r.delivery || 'delivered',
    toCwd: targetCwd,
    toEpicId: r.toEpicId || rt.epicId || null,
    ...(r.fallbackEpicId ? { fallbackEpicId: r.fallbackEpicId } : {}),
    ...(r.reused ? { reused: true } : {}),
    ...(r.reason ? { reason: r.reason } : {}),
    ...threadField,
    receiptOnReplyingEpic: true,
    repliesUsed: sent,
    repliesLeft: Math.max(0, MAX_REPLIES_PER_THREAD - sent),
  };
}

/** The asking project's validated folder for thread `rt`: { ok: true, targetCwd } or a 400. */
function resolveTargetCwd(rt, legacy, replierCwd) {
  let targetCwd;
  try {
    targetCwd = config.validatePath(path.resolve(rt.cwd));
  } catch (e) {
    return bad(400, `${legacy ? 'source.fromCwd' : 'replyTo.cwd'} rejected: ${e.message}`);
  }
  if (!feedbackConduit().isSessionManagerProject(targetCwd)) {
    return bad(400, `${targetCwd} is not a Session Manager project`);
  }
  if (realOr(targetCwd) === realOr(path.resolve(replierCwd))) {
    return bad(400, 'replyTo points at the replying project itself — use /develop inside this Epic');
  }
  return { ok: true, targetCwd };
}

/**
 * sendFeedbackReply(input, deps) → Promise<result>
 *
 * input: { message, outcome, referencePaths?, asksLiveCheck?, toEpicId?, deliverWhen?, replaceHeld?, fromCwd,
 *          originProjectRoot?, originClaudeSessionId }
 *        deliverWhen { appVersionAbove: 'x.y.z' } holds the reply in the
 *        pending-reply ledger (pendingReplies.cjs) instead of sending it; its
 *        ledger entry holds a slot under MAX_REPLIES_PER_THREAD like a receipt.
 *        replaceHeld true (with deliverWhen) swaps the thread's ONE waiting
 *        reply for this one in the same slot; 409 when none or several wait,
 *        or when the waiting one has started to go out.
 *        release { commits: [...] } (Session Manager repo only) claims the
 *        running release contains those commits; a live one is checked with
 *        git (409 when false) and its '{version}' is filled with that version.
 * deps:  { sendPrompt, routeReport, appendEvent, resolveEpicId, appendAudit, openFallback,
 *          appVersion (string | () => string), runGit }
 *        openFallback defaults to crossProjectFeedback.openReplyFallbackSession;
 *        pass null to get a 409 fallbackNeeded instead.
 */
async function sendFeedbackReply(input, deps = {}) {
  const resolveEpicId = deps.resolveEpicId || defaultResolveEpicId;
  const audit = deps.appendAudit || appendAuditEvent;

  // 1. Validation.
  const valid = validateReplyInput(input);
  if (!valid.ok) return valid;
  const { outcome, referencePaths, asksLiveCheck, deliverWhen, replaceHeld, release } = valid.value;
  let { message } = valid.value;

  // 2. Identity — Y comes ONLY from the caller's chat session id.
  const originClaudeSessionId = typeof input.originClaudeSessionId === 'string' ? input.originClaudeSessionId : '';
  const rawCwd = input.originProjectRoot || input.fromCwd;
  if (!originClaudeSessionId || !rawCwd || typeof rawCwd !== 'string') {
    return bad(403, 'feedback_reply needs the calling chat session identity; scheduled jobs and unidentified callers cannot reply');
  }
  const replierCwd = resolveProjectContext({ cwd: rawCwd }).cwd;
  let yId = null;
  try {
    yId = replierCwd ? resolveEpicId(replierCwd, originClaudeSessionId) : null;
  } catch {
    yId = null;
  }
  if (!yId) return bad(403, 'no Epic in the calling project owns this chat session — cannot reply');
  const yIndex = readActiveIndex(replierCwd);
  const y = yIndex.sessions[yId];
  if (!y) return bad(403, 'no Epic in the calling project owns this chat session — cannot reply');

  // 2b. Release claims — only Session Manager's own repo can claim one of its releases.
  const smRepo = replyClaims.isSessionManagerRepo(replierCwd);
  if (release && !smRepo) {
    return bad(400, 'release may only be sent from the Session Manager repository — it claims a Session Manager release');
  }
  if (smRepo && outcome === 'done' && !release) {
    const named = replyClaims.findSessionManagerVersions(message);
    if (named.length || message.includes('{version}')) {
      return bad(400, `a done reply that names a Session Manager release (${named.length ? named.join(', ') : '{version}'}) `
        + 'must carry release.commits so the release can be checked to contain them');
    }
  }

  // 3. Thread.
  const resolved = resolveThread(y.source || {});
  if (!resolved.ok) return bad(400, resolved.error);
  const rt = resolved.thread;
  const legacy = resolved.legacy;
  const eventMode = resolved.mode === 'event';
  const threadField = legacy ? { thread: 'legacy' } : {};
  if (input.toEpicId !== undefined && input.toEpicId !== null && input.toEpicId !== rt.epicId) {
    return bad(403, `this session may only reply to Epic ${rt.epicId}, the one that asked`);
  }
  const target = resolveTargetCwd(rt, legacy, replierCwd);
  if (!target.ok) return target;
  const { targetCwd } = target;

  // 3b. A live release claim must be true of the running release.
  let releaseMeta = null;
  if (release && !deliverWhen) {
    const version = typeof deps.appVersion === 'function'
      ? deps.appVersion()
      : (deps.appVersion || require('../../../../package.json').version);
    const others = replyClaims.findSessionManagerVersions(message).filter((v) => v !== version);
    if (others.length) {
      return bad(409, `message names Session Manager ${others.join(', ')} but the running release is ${version}`);
    }
    const checked = await replyClaims.checkReleaseContains(
      { repoCwd: replierCwd, version, commits: release.commits },
      deps.runGit ? { runGit: deps.runGit } : {},
    );
    if (!checked.ok) return bad(409, checked.error);
    message = message.split('{version}').join(version);
    releaseMeta = { version, commits: release.commits.slice() };
  }

  return withThreadLock(`${realOr(replierCwd)}\u0000${yId}`, async () => {
    // 4. Identical retry, then cap (receipts + replies still held in the ledger).
    const receipts = readReceipts(replierCwd, yId);
    const sent = receipts.length;
    const pending = countPendingForThread(replierCwd, yId);
    const hash = replyHash(outcome, message);
    const latest = receipts[sent - 1];
    if (!deliverWhen && latest && latest.reply && latest.reply.hash === hash) {
      return earlierDelivery(latest, { targetCwd, rt, threadField, sent });
    }
    const used = sent + pending;
    const heldEntry = (sentAtScheduling) => ({
      replierCwd,
      yId,
      goalText: y.goalText,
      thread: {
        cwd: rt.cwd, epicId: rt.epicId, claudeSessionId: rt.claudeSessionId,
        legacy, mode: resolved.mode || null,
      },
      targetCwd,
      outcome,
      message,
      referencePaths,
      appVersionAbove: deliverWhen.appVersionAbove,
      commits: release ? release.commits : undefined,
      asksLiveCheck,
      hash,
      ySource: y.source || {},
      sentAtScheduling,
    });
    const scheduledAudit = (kind, extra = {}) => audit(kind, {
      cwd: targetCwd,
      epicId: rt.epicId || null,
      fromCwd: replierCwd,
      fromEpicId: yId,
      outcome,
      appVersionAbove: deliverWhen.appVersionAbove,
      ...extra,
      ...threadField,
    });
    if (replaceHeld) {
      // The new reply takes the old one's slot, so the cap does not apply.
      const waiting = pendingReplies.listPendingForThread(replierCwd, yId);
      if (waiting.length > 1) {
        return bad(409, `this thread holds ${waiting.length} waiting replies; replaceHeld needs exactly one, so nothing was replaced`);
      }
      const old = waiting[0];
      if (pendingReplies.isSendStarted(old)) {
        return bad(409, 'the waiting reply already started to go out and will be tried again if it did not arrive, so it can no longer be replaced');
      }
      const built = old ? replacePendingReply(old.id, heldEntry(old.sentAtScheduling)) : null;
      if (!built) {
        return bad(409, 'this thread has no waiting reply to replace (none was held, or it was already sent or given up)');
      }
      scheduledAudit(REPLACED_AUDIT, { replacedId: old.id, id: built.id });
      return {
        ok: true,
        delivery: 'scheduled',
        id: built.id,
        replacedId: old.id,
        deliverWhen,
        repliesUsed: used,
        repliesLeft: Math.max(0, MAX_REPLIES_PER_THREAD - used),
      };
    }
    if (deliverWhen) {
      // Identical scheduled retry: the reply this thread already holds, not a new one.
      const held = pendingReplies.listPendingForThread(replierCwd, yId).find((e) => e.outcome === outcome
        && (e.hash || replyHash(e.outcome, e.message)) === hash);
      if (held) {
        return {
          ok: true,
          delivery: 'scheduled',
          alreadyScheduled: true,
          id: held.id,
          deliverWhen: { appVersionAbove: held.appVersionAbove },
          repliesUsed: used,
          repliesLeft: Math.max(0, MAX_REPLIES_PER_THREAD - used),
        };
      }
    }
    if (used >= MAX_REPLIES_PER_THREAD) {
      return bad(429, `reply limit of ${MAX_REPLIES_PER_THREAD} reached for this thread`);
    }

    if (deliverWhen) {
      addPendingReply(heldEntry(used + 1));
      scheduledAudit(SCHEDULED_AUDIT);
      return {
        ok: true,
        delivery: 'scheduled',
        deliverWhen,
        repliesUsed: used + 1,
        repliesLeft: MAX_REPLIES_PER_THREAD - used - 1,
      };
    }

    return deliverAuthorizedReply({
      replierCwd, yId, y, rt, legacy, eventMode, threadField, targetCwd,
      message, outcome, referencePaths, asksLiveCheck, hash, sent: used, originClaudeSessionId,
      ...(releaseMeta ? { release: releaseMeta } : {}),
    }, deps);
  });
}

/**
 * deliverAuthorizedReply(ctx, deps) → Promise<result>. The send-and-fallback
 * half of a reply whose identity, thread and cap checks already passed — run
 * inside the per-Y thread lock. sendFeedbackReply calls it for a live reply;
 * the pending-reply deliverer reuses it for a held one. ctx.sent = replies
 * already counted against the cap (this one excluded).
 *
 * ctx:  { replierCwd, yId, y, rt, legacy, eventMode, threadField, targetCwd,
 *         message, outcome, referencePaths, asksLiveCheck?, hash, sent, originClaudeSessionId?,
 *         held? }
 *       held { id, textLanded } only for a held reply: id goes on every event
 *       as reply.heldReplyId; textLanded true = an earlier attempt already put
 *       the reply event on X, so it is not appended again. Set to true here
 *       when X's chat refuses the send after its event landed.
 * deps: { sendPrompt, appendEvent, appendAudit, openFallback } (see sendFeedbackReply)
 *       plus routeReport(report): takes a 'done' reply and either calls
 *       report.send() or hands it to a fresh session (epic/reportRouter.cjs).
 */
async function deliverAuthorizedReply(ctx, deps = {}) {
  const {
    replierCwd, yId, y, rt, legacy, eventMode, threadField = {}, targetCwd,
    message, outcome, referencePaths = [], asksLiveCheck, hash, sent, originClaudeSessionId, release, held,
  } = ctx;
  const heldField = held ? { heldReplyId: held.id } : {};
  const releaseField = release ? { release } : {};
  const sendPrompt = deps.sendPrompt || defaultSendPrompt;
  const routeReport = deps.routeReport || defaultRouteReport;
  const appendEvent = deps.appendEvent || defaultAppendEvent;
  const audit = deps.appendAudit || appendAuditEvent;

  if (eventMode) {
    return replyAsEvent({
      appendEvent, audit, sent, rt, targetCwd, replierCwd, yId, y,
      message, outcome, referencePaths, hash, releaseField, heldField,
    });
  }

  // The fallback (default: crossProjectFeedback.openReplyFallbackSession,
  // the only cross-project mint authority) opens a NEW proposed Epic in the
  // asking project. `openFallback: null` disables it (409 fallbackNeeded).
  const openFallback = Object.prototype.hasOwnProperty.call(deps, 'openFallback')
    ? deps.openFallback
    : (args) => feedbackConduit().openReplyFallbackSession(args);
  const fallback = async (reason) => {
    if (typeof openFallback !== 'function') {
      return bad(409, `the asking Epic cannot take a reply: ${reason}`, { fallbackNeeded: true, reason });
    }
    const opened = await openFallback({
      reason,
      toCwd: targetCwd,
      toEpicId: rt.epicId,
      fromCwd: replierCwd,
      fromEpicId: yId,
      message,
      outcome,
      referencePaths,
      originClaudeSessionId,
      original: originalRequest(y),
    });
    if (!opened || !opened.ok || typeof opened.epicId !== 'string') return opened;
    const project = path.basename(targetCwd);
    const reused = opened.reused === true;
    // A reused fallback Epic already carries the first reply in its opening
    // prompt; this one must land in it too, or its text is lost.
    let landedInFallback = null;
    if (reused) {
      landedInFallback = await deliverIntoReusedFallback({
        sendPrompt, appendEvent, targetCwd, epicId: opened.epicId,
        replierCwd, yId, y, outcome, message, referencePaths, heldField,
      });
    }
    // Receipt on Y — counts toward the per-thread cap like a delivered reply.
    const receipt = await appendEvent(replierCwd, yId,
      reused
        ? `Reply to ${rt.epicId} in ${project} fell back into the open session ${opened.epicId} in ${project} (${reason}).`
        : `Reply to ${rt.epicId} in ${project} fell back to a new proposed session ${opened.epicId} in ${project} (${reason}).`,
      {
        notice: RECEIPT_NOTICE,
        allowInactive: true,
        allowArchived: true,
        reply: {
          fromCwd: replierCwd, fromEpicId: yId, outcome, referencePaths, hash,
          delivery: 'fallback', toEpicId: rt.epicId, fallbackEpicId: opened.epicId, reason,
          ...(reused ? { reused: true } : {}),
          ...releaseField,
          ...heldField,
        },
      });
    // Best-effort receipt on X, only while X is still in A's active index.
    let receiptOnAskingEpic = false;
    try {
      if (readActiveIndex(targetCwd).sessions[rt.epicId]) {
        const r = await appendEvent(targetCwd, rt.epicId,
          `A reply from ${path.basename(replierCwd)} (${outcome}) could not be delivered here (${reason}); `
          + (reused ? `it was added to the open session ${opened.epicId}.` : `it opened as a new proposed session ${opened.epicId}.`),
          { notice: FALLBACK_NOTICE, allowInactive: true, reply: { fromCwd: replierCwd, fromEpicId: yId, outcome, fallbackEpicId: opened.epicId, ...heldField } });
        receiptOnAskingEpic = !!(r && r.ok);
      }
    } catch { receiptOnAskingEpic = false; }
    return {
      ok: true,
      delivery: 'fallback',
      reason,
      toCwd: targetCwd,
      toEpicId: rt.epicId,
      fallbackEpicId: opened.epicId,
      ...(reused ? { reused: true, landedInFallback } : {}),
      receiptOnAskingEpic,
      ...threadField,
      ...receiptFields(receipt),
      repliesUsed: sent + 1,
      repliesLeft: MAX_REPLIES_PER_THREAD - sent - 1,
    };
  };

  // 5. Deliver.
  const x = readActiveIndex(targetCwd).sessions[rt.epicId];
  if (!x) return fallback('missing');
  if (x.status !== 'active') return fallback('not-active');
  // Legacy threads carry no session pin; X's own (1:1, life-long) session is the one that asked.
  if (legacy ? !(typeof x.claudeSessionId === 'string' && x.claudeSessionId) : x.claudeSessionId !== rt.claudeSessionId) {
    return fallback('session-mismatch');
  }

  const prompt = composeReplyPrompt({
    fromCwd: replierCwd,
    fromEpicId: yId,
    fromGoalText: y.goalText,
    outcome,
    message,
    referencePaths,
  });
  if (!(held && held.textLanded)) {
    const appended = await appendEvent(targetCwd, x.id, prompt, {
      notice: REPLY_NOTICE,
      reply: { fromCwd: replierCwd, fromEpicId: yId, outcome, referencePaths, ...heldField },
    });
    if (!appended || !appended.ok) return fallback((appended && appended.reason) || 'append-failed');
  }

  // A 'done' reply rarely needs the chat's history, so it must not reload an
  // expired one; 'blocked' and 'question' usually do, so they always go to it. So does a
  // 'done' that asks for a live check: a handler job cannot run one and would hand it back.
  const send = () => sendPrompt(x.id, prompt, { sessionId: x.claudeSessionId, cwd: x.cwd || targetCwd });
  let sendResult;
  try {
    sendResult = outcome === 'done' && !asksLiveCheck
      ? await routeReport({ cwd: targetCwd, epicId: x.id, sessionId: x.claudeSessionId, kind: 'reply', prompt, send })
      : await send();
  } catch (e) {
    sendResult = { disposition: 'unconfirmed', reason: e && e.message ? e.message : 'send-error' };
  }
  const disposition = sendResult && sendResult.disposition;
  if (disposition === 'handed-off') sendResult = { disposition, reason: HANDED_OFF_REASON };
  if (disposition === 'refused') {
    if (held) held.textLanded = true;
    return fallback(`send-refused:${sendResult.reason || 'unknown'}`);
  }
  const delivery = disposition === 'sent' || disposition === 'queued' ? 'delivered' : 'event-only';

  // 6. Receipt on Y (counts toward the cap).
  const receipt = await appendEvent(replierCwd, yId,
    `Reply sent to ${x.id} in ${path.basename(targetCwd)} (${outcome}, ${delivery}).`,
    {
      notice: RECEIPT_NOTICE,
      allowInactive: true,
      allowArchived: true,
      reply: {
        fromCwd: replierCwd, fromEpicId: yId, outcome, referencePaths, hash,
        delivery, toEpicId: x.id,
        ...(delivery === 'event-only' && sendResult && sendResult.reason ? { reason: sendResult.reason } : {}),
        ...releaseField,
        ...heldField,
      },
    });

  // 7. Audit.
  audit('epic_cross_project_reply', {
    cwd: targetCwd,
    epicId: x.id,
    fromCwd: replierCwd,
    fromEpicId: yId,
    outcome,
    delivery,
    ...threadField,
  });

  return {
    ok: true,
    delivery,
    toCwd: targetCwd,
    toEpicId: x.id,
    ...threadField,
    ...receiptFields(receipt),
    repliesUsed: sent + 1,
    repliesLeft: MAX_REPLIES_PER_THREAD - sent - 1,
    ...(delivery === 'event-only' && sendResult && sendResult.reason ? { reason: sendResult.reason } : {}),
  };
}

/**
 * replyAsEvent(ctx) → Promise<result>. Event-mode delivery, run inside the
 * per-Epic lock after the cap check: append the reply event on X only when
 * replyTo.epicId names an active Epic in replyTo.cwd, write the receipt on Y,
 * and put what an outside app needs to match and read the reply into the
 * audit row. Never prompts a chat, never opens a fallback session.
 */
async function replyAsEvent({
  appendEvent, audit, sent, rt, targetCwd, replierCwd, yId, y, message, outcome, referencePaths, hash,
  releaseField = {}, heldField = {},
}) {
  const replyMeta = { fromCwd: replierCwd, fromEpicId: yId, outcome, referencePaths, ...heldField };
  let eventOnAskingEpic = false;
  const x = nonEmpty(rt.epicId) ? readActiveIndex(targetCwd).sessions[rt.epicId] : null;
  if (x && x.status === 'active') {
    const prompt = composeReplyPrompt({
      fromCwd: replierCwd, fromEpicId: yId, fromGoalText: y.goalText, outcome, message, referencePaths,
    });
    try {
      const appended = await appendEvent(targetCwd, x.id, prompt, { notice: REPLY_NOTICE, reply: replyMeta });
      eventOnAskingEpic = !!(appended && appended.ok);
    } catch { eventOnAskingEpic = false; }
  }

  const project = path.basename(targetCwd);
  const receipt = await appendEvent(replierCwd, yId,
    `Reply recorded as an event for ${rt.epicId ? `${rt.epicId} in ` : ''}${project} (${outcome}, event-only).`,
    {
      notice: RECEIPT_NOTICE,
      allowInactive: true,
      allowArchived: true,
      reply: {
        ...replyMeta, hash, delivery: 'event-only', reason: EVENT_MODE_REASON,
        ...(rt.epicId ? { toEpicId: rt.epicId } : {}),
        ...releaseField,
      },
    });

  const externalRef = y.source && y.source.externalRef;
  audit('epic_cross_project_reply', {
    cwd: targetCwd,
    epicId: rt.epicId || null,
    fromCwd: replierCwd,
    fromEpicId: yId,
    outcome,
    delivery: 'event-only',
    mode: 'event',
    ...(externalRef ? { externalRef } : {}),
    message: message.slice(0, AUDIT_MESSAGE_CHARS),
    referencePaths: referencePaths.slice(0, AUDIT_MAX_REFERENCES),
  });

  return {
    ok: true,
    delivery: 'event-only',
    reason: EVENT_MODE_REASON,
    toCwd: targetCwd,
    toEpicId: rt.epicId || null,
    eventOnAskingEpic,
    ...receiptFields(receipt),
    repliesUsed: sent + 1,
    repliesLeft: MAX_REPLIES_PER_THREAD - sent - 1,
  };
}

const nonEmpty = (v) => typeof v === 'string' && v.length > 0;

/**
 * deliverIntoReusedFallback(ctx) → Promise<'delivered'|'event-only'|'event-failed'>
 * A later reply on a thread whose open fallback Epic F was reused: an ACTIVE
 * F gets the same event + prompt as a delivered reply; a PROPOSED F (no chat
 * running yet) gets the reply as an event on its chain (allowInactive).
 */
async function deliverIntoReusedFallback({
  sendPrompt, appendEvent, targetCwd, epicId, replierCwd, yId, y, outcome, message, referencePaths, heldField = {},
}) {
  const f = readActiveIndex(targetCwd).sessions[epicId] || {};
  const active = f.status === 'active';
  const prompt = composeReplyPrompt({
    fromCwd: replierCwd, fromEpicId: yId, fromGoalText: y.goalText, outcome, message, referencePaths,
  });
  let appended;
  try {
    appended = await appendEvent(targetCwd, epicId, prompt, {
      notice: REPLY_NOTICE,
      ...(active ? {} : { allowInactive: true }),
      reply: { fromCwd: replierCwd, fromEpicId: yId, outcome, referencePaths, ...heldField },
    });
  } catch { appended = null; }
  if (!appended || !appended.ok) return 'event-failed';
  if (!active) return 'event-only';
  let sendResult;
  try {
    sendResult = await sendPrompt(epicId, prompt, { sessionId: f.claudeSessionId, cwd: f.cwd || targetCwd });
  } catch { sendResult = null; }
  const d = sendResult && sendResult.disposition;
  return d === 'sent' || d === 'queued' ? 'delivered' : 'event-only';
}

/**
 * resolveThread(src) — pure. The thread a replying Epic's `source` names:
 *   { ok: true, thread: { cwd, epicId, claudeSessionId }, legacy } or { ok: false, error }.
 * A complete replyTo → legacy false; a replyTo with mode 'event' needs only a cwd
 * (→ mode: 'event'). A pre-reply-thread request Epic (no
 * replyTo key, no replyOf, fromCwd + fromEpicId set) → legacy true, no
 * session pin. Every refusal says why and points at feedback_open_session.
 */
function resolveThread(src) {
  const s = src && typeof src === 'object' ? src : {};
  const isRequest = s.producer === 'cross-project-feedback';
  const rt = s.replyTo;
  // Event mode needs only the asker's cwd; epicId/claudeSessionId may be null.
  if (isRequest && rt && typeof rt === 'object' && rt.mode === 'event' && nonEmpty(rt.cwd)) {
    return {
      ok: true,
      thread: {
        cwd: rt.cwd,
        epicId: nonEmpty(rt.epicId) ? rt.epicId : null,
        claudeSessionId: nonEmpty(rt.claudeSessionId) ? rt.claudeSessionId : null,
      },
      legacy: false,
      mode: 'event',
    };
  }
  if (isRequest && rt && typeof rt === 'object'
    && nonEmpty(rt.cwd) && nonEmpty(rt.epicId) && nonEmpty(rt.claudeSessionId)) {
    return { ok: true, thread: { cwd: rt.cwd, epicId: rt.epicId, claudeSessionId: rt.claudeSessionId }, legacy: false };
  }
  if (s.replyOf) {
    return {
      ok: false,
      error: 'this session is itself a reply that could not be delivered, so it has no thread to answer — '
        + 'a new request to another project goes through feedback_open_session',
    };
  }
  const hasReplyTo = Object.prototype.hasOwnProperty.call(s, 'replyTo');
  if (isRequest && !hasReplyTo && nonEmpty(s.fromCwd)) {
    if (nonEmpty(s.fromEpicId)) {
      return { ok: true, thread: { cwd: s.fromCwd, epicId: s.fromEpicId, claudeSessionId: null }, legacy: true };
    }
    return {
      ok: false,
      error: 'the sending session was not identified when this request was opened, so there is no thread to answer — '
        + `send a new request to ${s.fromCwd} with feedback_open_session`,
    };
  }
  return {
    ok: false,
    error: 'this session is not answering a cross-project request with a reply thread — '
      + 'a new request to another project goes through feedback_open_session',
  };
}

/**
 * deliverDueReplies({ appVersion }, deps) → Promise<{ due, delivered, failed, waiting, results }>.
 * An entry carrying release commits is sent only once tag v<appVersion>
 * contains every one (replyClaims.checkReleaseContains); until then it
 * counts as waiting and spends no attempt. A message that still holds a
 * placeholder after {version} is filled is never sent (a failed attempt).
 * Sends every pending-reply ledger entry whose appVersionAbove is now below
 * appVersion: `{version}` in its message becomes appVersion, then it goes
 * through deliverAuthorizedReply (same path + fallback as a live reply) under
 * the same per-Y thread lock. The thread rule was checked when the reply was
 * scheduled; the stored thread is the only target. The scheduling Epic Y may
 * have closed since — the reply still goes, and the receipt on Y is written
 * to its active index row or its archive (neither exists: no receipt). A delivery that throws
 * or returns not-ok stays pending with lastError (attempts + 1); the 24th
 * failure gives up (gaveUpAt) and is audited GAVE_UP_SCHEDULED_AUDIT. Each
 * entry is re-read, sent and marked inside one hold of the thread lock, so a
 * replaceHeld call lands wholly before (the old entry is skipped, counted as
 * waiting; the new one goes next pass) or wholly after (refused if the send started). A pass
 * started while another is still running in this process returns
 * { skipped: true } and sends nothing. The pass never throws.
 *
 * ONE TEXT ONLY. The ledger records sendStartedAt just before the first append
 * or send (a failed write: nothing is sent, no attempt is spent), and from then
 * on replaceHeld is refused for good: nothing takes the stamp back, because a
 * failed attempt can have left its text behind (a fallback session that was
 * written and then failed to finish opening). A failed entry is tried again with
 * the same text until it gives up. textLandedAt (the asking chat refused a reply
 * whose event is on the asking Epic) only tells retries to skip that event.
 * An entry found with sendStartedAt set (an attempt failed, the delivered mark
 * failed, or the app exited) is marked delivered without sending when
 * findDeliveryProof finds its id; when that proof is only an event in the asking
 * project, the missing receipt is written on the replying Epic. No proof can be read once both Epics are out of their active indexes, or
 * when the replying one is and the chat had refused this reply before: it is
 * then sent again. That is accepted: it is the same old text (sendVersion keeps
 * '{version}' the same too), and two different texts stay impossible.
 *
 * deps: deliverAuthorizedReply's deps plus { listDueReplies, markReplySendStarted, markReplyDelivered }
 *       (default: pendingReplies.cjs).
 */
let dueRepliesPassRunning = false;

async function deliverDueReplies(opts = {}, deps = {}) {
  if (dueRepliesPassRunning) return { due: 0, delivered: 0, failed: 0, waiting: 0, results: [], skipped: true };
  dueRepliesPassRunning = true;
  try {
    return await runDueRepliesPass(opts, deps);
  } finally {
    dueRepliesPassRunning = false;
  }
}

/**
 * Log meta for one 'scheduled replies pass' line. `skipped` tells a pass that
 * deliverDueReplies skipped (a previous pass still running) apart from a pass
 * that ran and found nothing due — both report due 0.
 */
function replyPassLogMeta(r, appVersion) {
  return {
    appVersion,
    due: r.due,
    delivered: r.delivered,
    failed: r.failed,
    waiting: Number.isInteger(r.waiting) ? r.waiting : 0,
    skipped: r.skipped === true,
    ...(r.error ? { error: r.error } : {}),
  };
}

async function runDueRepliesPass({ appVersion } = {}, deps = {}) {
  const summary = { due: 0, delivered: 0, failed: 0, waiting: 0, results: [] };
  const listDue = deps.listDueReplies || pendingReplies.listDueReplies;
  const markDelivered = deps.markReplyDelivered || pendingReplies.markReplyDelivered;
  const audit = deps.appendAudit || appendAuditEvent;
  let due;
  try {
    due = listDue(appVersion);
  } catch (e) {
    summary.error = e && e.message ? e.message : String(e);
    return summary;
  }
  if (!Array.isArray(due)) return summary;
  summary.due = due.length;
  const version = String(appVersion);

  for (const entry of due) {
    // A release claim waits — no attempt spent — until tag v<version> holds every commit.
    if (entry && Array.isArray(entry.commits) && entry.commits.length) {
      let checked;
      try {
        checked = await replyClaims.checkReleaseContains(
          { repoCwd: entry.replierCwd, version, commits: entry.commits },
          { runGit: deps.runGit },
        );
      } catch (e) {
        checked = { ok: false, error: e && e.message ? e.message : String(e) };
      }
      if (!checked || !checked.ok) {
        summary.waiting += 1;
        summary.results.push({ id: entry.id, ok: false, waiting: (checked && checked.error) || 'release check failed' });
        continue;
      }
    }
    const lockKey = `${realOr(String((entry && entry.replierCwd) || ''))}\u0000${(entry && entry.yId) || ''}`;
    const { gone, startError, result, ok, marked, markError } = await withThreadLock(lockKey, async () => {
      let sentResult;
      // What this pass did, filled in by deliverOneDueReply even when it throws.
      const progress = { startError: null, held: null };
      try {
        const current = entry && listDue(appVersion).find((e) => e && e.id === entry.id);
        if (entry && !current) return { gone: true };
        sentResult = await deliverOneDueReply(current, version, deps, progress);
      } catch (e) {
        sentResult = { ok: false, error: e && e.message ? e.message : String(e) };
      }
      if (progress.startError) return { startError: progress.startError };
      const sentOk = !!(sentResult && sentResult.ok);
      const out = { result: sentResult, ok: sentOk };
      try {
        out.marked = markDelivered(entry.id, {
          version,
          result: sentOk ? sentResult : { ...(sentResult || {}), ok: false, error: (sentResult && (sentResult.error || sentResult.reason)) || 'delivery failed' },
          textLanded: !!(progress.held && progress.held.textLanded),
        });
      } catch (e) {
        // A failed ledger write leaves the entry due with sendStartedAt set: the next pass looks for proof.
        out.markError = e && e.message ? e.message : String(e);
      }
      return out;
    });
    if (gone) {
      summary.waiting += 1;
      summary.results.push({ id: entry.id, ok: false, waiting: 'replaced by a newer held reply' });
      continue;
    }
    if (startError) {
      summary.waiting += 1;
      summary.error = `could not record the start of a held reply: ${startError}`;
      summary.results.push({ id: entry.id, ok: false, waiting: summary.error });
      continue;
    }
    if (markError) summary.markError = markError;
    if (ok) {
      summary.delivered += 1;
      try {
        audit(DELIVERED_SCHEDULED_AUDIT, {
          cwd: entry.targetCwd || null,
          epicId: (entry.thread && entry.thread.epicId) || null,
          fromCwd: entry.replierCwd || null,
          fromEpicId: entry.yId || null,
          outcome: entry.outcome || null,
          appVersionAbove: entry.appVersionAbove || null,
          appVersion: version,
          delivery: result.delivery || null,
          ...(entry.thread && entry.thread.legacy ? { thread: 'legacy' } : {}),
        });
      } catch { /* audit is best-effort */ }
    } else {
      summary.failed += 1;
    }
    if (!ok && marked && marked.gaveUpAt && !entry.gaveUpAt) {
      try {
        audit(GAVE_UP_SCHEDULED_AUDIT, {
          cwd: entry.targetCwd || null,
          epicId: (entry.thread && entry.thread.epicId) || null,
          fromCwd: entry.replierCwd || null,
          fromEpicId: entry.yId || null,
          outcome: entry.outcome || null,
          appVersionAbove: entry.appVersionAbove || null,
          appVersion: version,
          attempts: marked.attempts,
          lastError: marked.lastError || null,
          ...(entry.thread && entry.thread.legacy ? { thread: 'legacy' } : {}),
        });
      } catch { /* audit is best-effort */ }
    }
    summary.results.push({ id: entry.id, ok, ...(result && result.delivery ? { delivery: result.delivery } : {}), ...(ok ? {} : { error: (result && (result.error || result.reason)) || 'delivery failed' }) });
  }
  return summary;
}

/**
 * findDeliveryProof(entry) → { receipt: true, delivery? }
 *   | { receipt: false, delivery, fallbackEpicId?, reused? } | null.
 * Whether an entry whose send started did arrive: a receipt on the replying
 * Epic, or a reply event or fallback notice in the asking project, that carries
 * this entry's id. Same text or hash is no proof — an earlier live reply can
 * have it. With textLandedAt the reply event on the asking Epic is no proof
 * either: it is there, but the chat refused it. Without a receipt, `delivery` is
 * what the event shows: 'fallback' when it names or sits on a fallback Epic,
 * else 'event-only' (nothing shows whether the asking chat was prompted).
 */
function findDeliveryProof(entry) {
  const mine = (e) => !!(e && e.reply && e.reply.heldReplyId === entry.id);
  const receipt = readReceipts(entry.replierCwd, entry.yId).find(mine);
  if (receipt) {
    const { delivery } = receipt.reply;
    return { receipt: true, ...(delivery ? { delivery } : {}) };
  }
  const refusedOn = entry.textLandedAt ? entry.thread.epicId : null;
  const found = Object.entries(readActiveIndex(entry.targetCwd).events)
    .flatMap(([epicId, list]) => (Array.isArray(list) ? list.filter(mine).map((event) => ({ epicId, event })) : []));
  const notice = found.find(({ event }) => event.notice === FALLBACK_NOTICE);
  const replies = found.filter(({ event }) => event.notice === REPLY_NOTICE);
  // A reply event off the asking Epic sits on a fallback Epic that was already open.
  const inFallback = replies.find(({ epicId }) => epicId !== entry.thread.epicId);
  if (notice || inFallback) {
    const fallbackEpicId = inFallback ? inFallback.epicId : notice.event.reply.fallbackEpicId;
    return {
      receipt: false,
      delivery: 'fallback',
      ...(fallbackEpicId ? { fallbackEpicId } : {}),
      ...(inFallback ? { reused: true } : {}),
    };
  }
  return replies.some(({ epicId }) => epicId !== refusedOn) ? { receipt: false, delivery: 'event-only' } : null;
}

/**
 * Writes the receipt a proved entry is missing on its replying Epic (the cap
 * and sendClosedSessionReply count receipts). Best effort: the reply did
 * arrive, so a failed write is only reported, never a reason to send again.
 */
async function appendProvedReceipt({ entry, proof, message, eventMode, releaseField, appendEvent }) {
  const { replierCwd, yId, thread, outcome, id } = entry;
  const { delivery, fallbackEpicId, reused } = proof;
  const project = path.basename(entry.targetCwd);
  let receipt;
  try {
    receipt = await appendEvent(replierCwd, yId,
      `Reply to ${thread.epicId ? `${thread.epicId} in ` : ''}${project} was found there after its result was lost (${outcome}, ${delivery}).`,
      {
        notice: RECEIPT_NOTICE,
        allowInactive: true,
        allowArchived: true,
        reply: {
          fromCwd: replierCwd, fromEpicId: yId, outcome,
          referencePaths: Array.isArray(entry.referencePaths) ? entry.referencePaths : [],
          hash: replyHash(outcome, message),
          delivery,
          ...(thread.epicId ? { toEpicId: thread.epicId } : {}),
          ...(fallbackEpicId ? { fallbackEpicId } : {}),
          ...(reused ? { reused: true } : {}),
          ...(eventMode ? { reason: EVENT_MODE_REASON } : {}),
          ...releaseField,
          heldReplyId: id,
        },
      });
  } catch (e) {
    receipt = { ok: false, reason: (e && e.message) || String(e) };
  }
  return receiptFields(receipt);
}

/**
 * Sends one due entry. The caller holds the entry's thread lock and passes
 * `progress`, which records why the send could not start (startError) and the
 * `held` object deliverAuthorizedReply updates — readable after a throw.
 */
async function deliverOneDueReply(entry, runningVersion, deps, progress) {
  if (!entry || typeof entry !== 'object') return { ok: false, error: 'ill-shaped ledger entry' };
  const { replierCwd, yId, targetCwd } = entry;
  const thread = entry.thread && typeof entry.thread === 'object' ? entry.thread : {};
  if (!nonEmpty(replierCwd) || !nonEmpty(yId) || !nonEmpty(targetCwd) || !nonEmpty(thread.cwd)) {
    return { ok: false, error: 'ledger entry is missing its thread context' };
  }
  const eventMode = thread.mode === 'event';
  if (!eventMode && !nonEmpty(thread.epicId)) return { ok: false, error: 'ledger entry has no asking Epic' };
  // A retry of a started reply repeats the text of its first attempt.
  const version = nonEmpty(entry.sendVersion) ? entry.sendVersion : runningVersion;
  const message = String(entry.message ?? '').split('{version}').join(version);
  const commits = Array.isArray(entry.commits) && entry.commits.length ? entry.commits.slice() : null;
  const releaseField = commits ? { release: { version, commits } } : {};
  const proof = entry.sendStartedAt ? findDeliveryProof(entry) : null;
  if (proof) {
    const { receipt, ...fields } = proof;
    const written = receipt ? {} : await appendProvedReceipt({
      entry, proof, message, eventMode, releaseField, appendEvent: deps.appendEvent || defaultAppendEvent,
    });
    return { ok: true, alreadyDelivered: true, ...fields, ...written };
  }
  const unfilled = replyClaims.findUnfilledPlaceholders(message);
  if (unfilled.length) {
    return { ok: false, error: `message still holds unfilled placeholder ${unfilled.join(', ')} — not sent` };
  }
  const outcome = entry.outcome;
  const referencePaths = Array.isArray(entry.referencePaths) ? entry.referencePaths : [];
  const legacy = thread.legacy === true;
  const rt = { cwd: thread.cwd, epicId: thread.epicId || null, claudeSessionId: thread.claudeSessionId || null };

  let yLive = null;
  try { yLive = readActiveIndex(replierCwd).sessions[yId] || null; } catch { yLive = null; }
  const yArchived = yLive ? null : readArchivedEpic(replierCwd, yId);
  // A closed Y with no archive is rebuilt from what the ledger stored at
  // scheduling time: its source (externalRef, proposal, replyTo) and the count this reply took.
  const ySource = entry.ySource && typeof entry.ySource === 'object' && !Array.isArray(entry.ySource) ? entry.ySource : {};
  const y = yLive || (yArchived && yArchived.session) || { id: yId, goalText: entry.goalText || '', source: ySource };
  const atScheduling = Number.isInteger(entry.sentAtScheduling) && entry.sentAtScheduling > 0
    ? entry.sentAtScheduling - 1 : 0;
  const sent = yLive || yArchived ? readReceipts(replierCwd, yId).length : atScheduling;
  const baseAppend = deps.appendEvent || defaultAppendEvent;
  // A closed Y with no archive has nowhere to keep a receipt.
  const appendEvent = (cwd, epicId, text, meta) => {
    if (!yLive && !yArchived && epicId === yId && cwd === replierCwd) {
      return Promise.resolve({ ok: false, reason: 'replier-closed' });
    }
    return baseAppend(cwd, epicId, text, meta);
  };
  // Last step before the first append or send: no recorded start, no send.
  const markStarted = deps.markReplySendStarted || pendingReplies.markReplySendStarted;
  try {
    if (!markStarted(entry.id, { version })) progress.startError = 'the entry is no longer waiting in the ledger';
  } catch (e) {
    progress.startError = (e && e.message) || String(e);
  }
  if (progress.startError) return { ok: false, error: progress.startError };
  progress.held = { id: entry.id, textLanded: !!entry.textLandedAt };
  return deliverAuthorizedReply({
    replierCwd, yId, y, rt, legacy, eventMode,
    threadField: legacy ? { thread: 'legacy' } : {},
    targetCwd, message, outcome, referencePaths,
    hash: replyHash(outcome, message), sent, held: progress.held,
    ...releaseField,
    ...(entry.asksLiveCheck === true ? { asksLiveCheck: true } : {}),
  }, { ...deps, appendEvent });
}

/** Registers POST /admin/feedback/reply on the loopback admin transport —
 *  mirrors crossProjectFeedback.registerAdminRoute; auth is the transport's. */
function registerAdminRoute(adminHttp, deps) {
  adminHttp.registerRoute('POST', '/admin/feedback/reply', async (req, res) => {
    const raw = await readBody(req);
    let parsed;
    try {
      parsed = raw ? JSON.parse(raw) : {};
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid JSON body' });
      return;
    }
    const result = await sendFeedbackReply(parsed, deps);
    if (!result.ok) {
      const { ok: _ok, status, ...rest } = result;
      sendJson(res, status ?? 400, { ok: false, ...rest });
      return;
    }
    sendJson(res, 200, result);
  });
}

const SEND_BACK_MAX_CHARS = 4000;
const SEND_BACK_AUDIT = 'cross-project-send-back';

/** Replies already counted against a thread's cap: receipts on Y plus
 *  replies still held in the pending-reply ledger (as sendFeedbackReply counts). */
function threadRepliesUsed(cwd, yId) {
  return readReceipts(cwd, yId).length + countPendingForThread(cwd, yId);
}

/**
 * sendBackProposal({ cwd, epicId, comment }, deps) → Promise<result>
 *
 * HUMAN-ONLY (desktop IPC; no admin route, no MCP tool). Sends a human's
 * comment on a still-`proposed` cross-project proposal Y back to the asking
 * Epic through the reply leg (thread lock, cap, deliverAuthorizedReply,
 * fallback). Y stays proposed and unstarted: deliverAuthorizedReply's own
 * receipt append sites pass allowInactive: true, so no flag is passed here.
 * deps: as deliverAuthorizedReply.
 */
async function sendBackProposal({ cwd, epicId, comment } = {}, deps = {}) {
  const audit = deps.appendAudit || appendAuditEvent;
  const text = typeof comment === 'string' ? comment.trim() : '';
  if (!text) return bad(400, 'comment is empty');
  if (text.length > SEND_BACK_MAX_CHARS) return bad(400, `comment is over ${SEND_BACK_MAX_CHARS} characters`);
  const replierCwd = typeof cwd === 'string' && cwd ? resolveProjectContext({ cwd }).cwd : null;
  if (!replierCwd || typeof epicId !== 'string' || !epicId) return bad(404, 'unknown Epic');
  const y = readActiveIndex(replierCwd).sessions[epicId];
  if (!y) return bad(404, `unknown Epic ${epicId}`);
  if (y.status !== 'proposed') return bad(409, `Epic ${epicId} is ${y.status}, not proposed`);
  const src = y.source || {};
  if (src.producer !== 'cross-project-feedback') return bad(409, 'this proposal did not come from another project');
  const resolved = resolveThread(src);
  if (!resolved.ok) return bad(409, resolved.error);
  const rt = resolved.thread;
  const legacy = resolved.legacy;
  const threadField = legacy ? { thread: 'legacy' } : {};
  let targetCwd;
  try {
    targetCwd = config.validatePath(path.resolve(rt.cwd));
  } catch (e) {
    return bad(409, `thread cwd rejected: ${e.message}`);
  }

  const project = path.basename(replierCwd);
  const message = `The owner of ${project} commented on your proposal "${y.goalText || epicId}" instead of starting it:\n\n`
    + `${text}\n\n`
    + `The proposal stays proposed and unstarted in ${project}. `
    + 'Please send a revised proposal with feedback_open_session.';

  return withThreadLock(`${realOr(replierCwd)}\u0000${epicId}`, async () => {
    const used = threadRepliesUsed(replierCwd, epicId);
    if (used >= MAX_REPLIES_PER_THREAD) {
      return bad(429, `reply limit of ${MAX_REPLIES_PER_THREAD} reached for this thread`);
    }
    const outcome = 'question';
    const result = await deliverAuthorizedReply({
      replierCwd, yId: epicId, y, rt, legacy, eventMode: resolved.mode === 'event', threadField, targetCwd,
      message, outcome, referencePaths: [], hash: replyHash(outcome, message), sent: used,
    }, deps);
    if (!result || !result.ok) return result;
    audit(SEND_BACK_AUDIT, {
      cwd: replierCwd, epicId, toCwd: targetCwd, toEpicId: result.toEpicId || rt.epicId || null, delivery: result.delivery,
    });
    return result;
  });
}

const CHECK_TITLE_CHARS = 200;
const CHECK_REASON_CHARS = 400;

/** One line of check text with every version string or version placeholder
 *  made neutral: this reply proves no release, so it may not name one. */
function versionFree(raw, max) {
  let text = singleLine(raw);
  for (const token of replyClaims.findUnfilledPlaceholders(text)) text = text.split(token).join('this version');
  return text.replace(/(?:\bv)?\d+(?:\.\d+){2,}/gi, 'this version').slice(0, max);
}

/** Pure: the 'done' message for a closed session whose late checks all passed. */
function composeClosedSessionMessage(results) {
  const lines = results.map((r) => {
    const title = versionFree(r.title || r.slug || 'Check', CHECK_TITLE_CHARS);
    const reason = versionFree(r.reason, CHECK_REASON_CHARS);
    return `- ${title}: passed${reason ? ` — ${reason}` : ''}`;
  });
  return `The work you asked for is finished, and its last waiting checks passed:\n\n${lines.join('\n')}`
    .slice(0, feedbackConduit().MAX_BODY_CHARS);
}

/**
 * sendClosedSessionReply({ cwd, epicId, results }, deps) → Promise<result>
 *
 * SCHEDULER-ONLY (no admin route, no MCP tool): cwd + epicId are trusted, so an
 * agent must never supply them. Sends the one 'done' reply session Y still owes
 * once its last waiting checks passed after it closed, when no chat is left to
 * write it. results: [{ slug, title, verdict, reason }].
 *
 * Returns deliverAuthorizedReply's result when sent; { ok: true, skipped } with
 * 'not-cross-project' | 'checks-not-passed' | 'already-replied' | 'reply-pending'
 * when nothing was sent. 'checks-not-passed' (also for empty results) always means
 * that a reply is still owed. { ok: false, error } when refused (cap, bad
 * thread) or failed. Never throws. deps: as deliverAuthorizedReply.
 */
async function sendClosedSessionReply({ cwd, epicId, results } = {}, deps = {}) {
  try {
    const result = await closedSessionReply({ cwd, epicId, results }, deps);
    if (result && result.ok) return result;
    return { ok: false, error: (result && (result.error || result.reason)) || 'delivery failed' };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

async function closedSessionReply({ cwd, epicId, results }, deps) {
  const replierCwd = nonEmpty(cwd) ? resolveProjectContext({ cwd }).cwd : null;
  if (!replierCwd || !nonEmpty(epicId)) return bad(404, 'unknown session');
  const y = readActiveIndex(replierCwd).sessions[epicId] || (readArchivedEpic(replierCwd, epicId) || {}).session;
  if (!y) return bad(404, `unknown session ${epicId}`);
  const resolved = resolveThread(y.source);
  if (!resolved.ok) return { ok: true, skipped: 'not-cross-project' };
  const { thread: rt, legacy } = resolved;
  const checks = Array.isArray(results) ? results : [];

  return withThreadLock(`${realOr(replierCwd)}\u0000${epicId}`, async () => {
    const receipts = readReceipts(replierCwd, epicId);
    if (receipts.some((e) => e.reply && e.reply.outcome === 'done')) return { ok: true, skipped: 'already-replied' };
    if (countPendingForThread(replierCwd, epicId) > 0) return { ok: true, skipped: 'reply-pending' };
    // The message says every check passed, so it goes only when that is true. Callers read
    // this answer as "a reply is still owed": keep it after the two tests above.
    if (!checks.length || !checks.every((r) => r && String(r.verdict).toLowerCase() === 'verified')) {
      return { ok: true, skipped: 'checks-not-passed' };
    }
    const target = resolveTargetCwd(rt, legacy, replierCwd);
    if (!target.ok) return target;
    if (receipts.length >= MAX_REPLIES_PER_THREAD) {
      return bad(429, `reply limit of ${MAX_REPLIES_PER_THREAD} reached for this thread`);
    }
    const outcome = 'done';
    const message = composeClosedSessionMessage(checks);
    return deliverAuthorizedReply({
      replierCwd, yId: epicId, y, rt, legacy, eventMode: resolved.mode === 'event',
      threadField: legacy ? { thread: 'legacy' } : {}, targetCwd: target.targetCwd,
      message, outcome, referencePaths: [], hash: replyHash(outcome, message), sent: receipts.length,
    }, deps);
  });
}

module.exports = {
  sendClosedSessionReply,
  sendBackProposal,
  MAX_REPLIES_PER_THREAD,
  REPLY_OUTCOMES,
  composeReplyPrompt,
  validateReplyInput,
  sendFeedbackReply,
  deliverAuthorizedReply,
  deliverDueReplies,
  replyPassLogMeta,
  registerAdminRoute,
};
