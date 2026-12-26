'use strict';
const { sendIfAlive } = require('./lib/sendToRenderer.cjs');

/**
 * Main-process counterpart to promptSessions.ts's event chain, used by the
 * scheduler's PRD-finished notification path (notifyOriginatingTab,
 * scheduler.cjs) and by macros:dispatch-job (macroJobIpc.cjs), which appends a
 * durable 'job-not-queued' notice when a macro's background build could not be
 * queued for its Epic (PRD 2950). The renderer owns the live in-memory PromptSession store
 * and its own persistActiveIndex; this module never touches that store — it
 * reads/writes the SAME on-disk active-index.json directly, read-modify-
 * write, so a scheduler job (which runs in the main process, with no
 * renderer store to append to) can chain a 'response' event onto a known
 * session's tail without routing a synthetic prompt into an unrelated tab
 * (PRD 814).
 */

const config = require('./config.cjs');
// activeIndexPath/withPathLock come from epicMint.cjs so this module's
// read-modify-write of active-index.json (appendResponseEventIfKnown, below)
// serializes through the EXACT SAME lock instance as ensureEpic/
// appendPrdCreatedEvent and lib/epic/activeIndexMerge.cjs's mergeActiveIndex — one
// lock across all three writers of this file, not three independent maps
// that could still interleave a stale read-modify-write past each other.
const { activeIndexPath: promptSessionActiveIndexPath, withPathLock } = require('./lib/epic/epicMint.cjs');

// IPC channel broadcast whenever an event is appended to a PromptSession's
// chain from the main process (the scheduler's and macroJobIpc's
// response-event appends below). Mirrors chatRunner.cjs's attachWindow/broadcast pattern.
const EVENT_APPENDED_CHANNEL = 'promptSession:event-appended';

let mainWindow = null;
function attachWindow(win) { mainWindow = win; }

function broadcast(channel, payload) {
  sendIfAlive(mainWindow, channel, payload);
}

let seq = 0;
function mintEventId() {
  seq += 1;
  return `pevt-${Date.now().toString(36)}-${seq}`;
}

/**
 * If `sourcePromptId` resolves to a known, still-active PromptSession under
 * `cwd`'s active-index.json, appends a 'response' event chained to that
 * session's current tail and returns `{ ok: true }`. Returns `{ ok: false,
 * reason }` (never throws) for every case the caller must fall back on:
 *
 *   'missing-args' — cwd or sourcePromptId not given.
 *   'no-index'     — no active-index.json for this cwd, or it has no data.
 *   'no-session'   — sourcePromptId is not a known session.
 *   'not-active'   — the session exists but has already completed.
 *   'no-events'    — the session has no event chain to append onto.
 *   'error'        — a caught exception (e.g. a disk read/write failure).
 *
 * `'error'` is the only reason worth retrying — every other reason means the
 * session or event chain genuinely is not there to append to, and trying
 * again later cannot change that. flushDueReviewNotices (scheduler.cjs)
 * uses exactly that split to decide whether to hold a notice back for one
 * more pass or give up on it.
 *
 * The optional 4th argument stamps `prdSlug`/`outcome` onto the appended
 * event (PRD 976) — which PRD checked in and whether it completed, failed,
 * or needs review — so the Epic's own event chain keeps that signal even
 * after the job is archived out of queue.json. PRD 986 extends the same
 * meta arg (not a fifth positional parameter) with `validation`: a
 * scheduler check-in is born `'unvalidated'` — never `'verified'` —
 * regardless of the job's self-reported outcome; the authoring Epic's own
 * validation pass is what may later move it to 'verified'/'refuted'. `agentType`
 * (the job's agent) and `digestKey` (the settle digest's stable key) ride the
 * same meta arg and are copied the same way, as is `notice` (PRD 2950 — a
 * marker like 'job-not-queued', or PRD 3116's 'build-done'/'build-failed', the
 * renderer turns into a distinct notice) and `buildOutput` (PRD 3116 — `{ kind,
 * id, title }` of a macro build's saved entry), and `reply` (`{ fromCwd,
 * fromEpicId, outcome, referencePaths }` — a cross-project reply's origin, plus
 * a receipt's optional `hash`/`delivery`/`toEpicId`/`fallbackEpicId`/`reason`/
 * `reused`/`release`). A 'verified'/'refuted' verdict also keeps its
 * `validator`, `reason` and `missKinds`. All
 * keys are added to the event object only when present in `meta`, never as
 * `undefined`-valued keys, so events appended without them serialize
 * identically to before.
 */
async function appendResponseEventWithReason(cwd, sourcePromptId, text, meta = {}) {
  if (!cwd || !sourcePromptId) return { ok: false, reason: 'missing-args' };
  const path = promptSessionActiveIndexPath(cwd);
  try {
    return await withPathLock(path, async () => {
      const result = await config.readJson(path);
      if (!result.exists || !result.data) return { ok: false, reason: 'no-index' };
      const data = result.data;
      const session = data.sessions && data.sessions[sourcePromptId];
      if (!session) return { ok: false, reason: 'no-session' };
      if (session.status !== 'active' && !(meta && meta.allowInactive === true)) return { ok: false, reason: 'not-active' };
      const events = (data.events && data.events[sourcePromptId]) || [];
      const tail = events.length > 0 ? events[events.length - 1] : null;
      if (!tail) return { ok: false, reason: 'no-events' };
      const event = {
        id: mintEventId(),
        promptSessionId: sourcePromptId,
        kind: 'response',
        causedByEventId: tail.id,
        at: new Date().toISOString(),
        text,
      };
      if (meta && meta.prdSlug) event.prdSlug = meta.prdSlug;
      if (meta && meta.outcome) event.outcome = meta.outcome;
      if (meta && meta.validation) event.validation = meta.validation;
      // Verdict-only keys, read by lib/scheduler/validationQuality.cjs. An empty
      // missKinds is kept: [] = classified with no miss, absent = legacy event.
      if (meta && (meta.validation === 'verified' || meta.validation === 'refuted')) {
        for (const k of ['validator', 'reason']) {
          if (typeof meta[k] === 'string' && meta[k]) event[k] = meta[k];
        }
        if (Array.isArray(meta.missKinds)) event.missKinds = meta.missKinds.filter((m) => typeof m === 'string');
      }
      if (meta && meta.agentType) event.agentType = meta.agentType;
      if (meta && meta.digestKey) event.digestKey = meta.digestKey;
      if (meta && meta.notice) event.notice = meta.notice;
      if (meta && meta.buildOutput && typeof meta.buildOutput === 'object') {
        const { kind, id, title } = meta.buildOutput;
        event.buildOutput = { kind, id, title };
      }
      // 'artifact-ready' notice rows (lib/epic/artifactNotice.cjs) — whitelisted keys only.
      if (meta && Array.isArray(meta.artifacts)) {
        event.artifacts = meta.artifacts.map((a) => ({ title: a.title, kind: a.kind, path: a.path, size: a.size }));
        if (Number.isInteger(meta.moreCount) && meta.moreCount > 0) event.moreCount = meta.moreCount;
      }
      // Cross-project reply provenance (crossProjectReply.cjs) — whitelisted
      // keys only, so a caller can't smuggle arbitrary fields onto the chain.
      if (meta && meta.reply && typeof meta.reply === 'object') {
        const { fromCwd, fromEpicId, outcome, referencePaths } = meta.reply;
        event.reply = { fromCwd, fromEpicId, outcome, referencePaths };
        // Receipt-only keys (the replier's dedupe hash + the delivery it
        // recorded) — copied only when present, as strings / a boolean.
        for (const k of ['hash', 'delivery', 'toEpicId', 'fallbackEpicId', 'reason']) {
          if (typeof meta.reply[k] === 'string' && meta.reply[k]) event.reply[k] = meta.reply[k];
        }
        if (meta.reply.reused === true) event.reply.reused = true;
        // A verified release claim (crossProjectReply.cjs): { version, commits }.
        const rel = meta.reply.release;
        if (rel && typeof rel === 'object' && typeof rel.version === 'string'
          && Array.isArray(rel.commits) && rel.commits.every((c) => typeof c === 'string')) {
          event.reply.release = { version: rel.version, commits: rel.commits.slice() };
        }
      }
      // Owner comment on a proposal (lib/epic/ownerComment.cjs) — { mode } plus
      // a string delivery only; nothing else rides along.
      if (meta && meta.ownerComment && typeof meta.ownerComment === 'object') {
        event.ownerComment = { mode: meta.ownerComment.mode };
        if (typeof meta.ownerComment.delivery === 'string' && meta.ownerComment.delivery) {
          event.ownerComment.delivery = meta.ownerComment.delivery;
        }
      }
      data.events[sourcePromptId] = [...events, event];
      await config.writeJson(path, data, { writer: 'scheduler' });
      broadcast(EVENT_APPENDED_CHANNEL, { cwd, promptSessionId: sourcePromptId, event });
      // Outside-state poke (lib/epic/epicStateEmitter.cjs): a verdict or PRD
      // check-in on this chain writes no event-log kind the emitter listens
      // for, so poke it here. Only after a successful write; never changes
      // the result.
      try {
        require('./lib/epic/epicStateEmitter.cjs').pokeEpicState(cwd, sourcePromptId);
      } catch (e) {
        console.error('[promptSessionEvents] pokeEpicState failed', cwd, sourcePromptId, e);
      }
      return { ok: true };
    });
  } catch (e) {
    console.error('[promptSessionEvents] appendResponseEventWithReason error', cwd, sourcePromptId, e);
    return { ok: false, reason: 'error' };
  }
}

/**
 * appendResponseEventIfKnown(cwd, sourcePromptId, text, meta) → Promise<boolean>
 *
 * Boolean-only wrapper around appendResponseEventWithReason, for every
 * caller that only needs "did it go out", not why — notifyOriginatingTab's
 * existing tab-external-ticket fallback stays keyed on this boolean.
 */
async function appendResponseEventIfKnown(cwd, sourcePromptId, text, meta = {}) {
  const result = await appendResponseEventWithReason(cwd, sourcePromptId, text, meta);
  return result.ok;
}

module.exports = {
  appendResponseEventIfKnown,
  appendResponseEventWithReason,
  promptSessionActiveIndexPath,
  attachWindow,
  EVENT_APPENDED_CHANNEL,
};
