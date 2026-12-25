'use strict';

/**
 * scriptedApprovalRetry.cjs — approves a script-started Demo Video's draft
 * without a person, and closes its duplicates. Which entries a script started
 * is scriptedEntries.cjs's answer, whether or not the run record lists them.
 *
 * settleScriptedEntry is the one path; two callers use it:
 *   - projectHomeAdminRoutes.cjs, once, when review material is written;
 *   - retryScriptedApprovals (index.cjs: 30 s after boot, then every 5 min),
 *     for every waiting script-started entry of each project whose 'Scripts
 *     may run Demo Video' switch is on.
 * autoApprovingIds answers which waiting entries that will happen to, for the
 * review list and the job status.
 *
 * Several entries for one video build once: the winner is approved, and a
 * duplicate is closed (videoReview.writeSuperseded) only when another entry of
 * its group is saved, or approved with a final job that has not failed. Until
 * then it stays waiting, so it can take over when the winner's final job
 * failed or its approval failed MAX_FAILURES times in this process.
 *
 * A cancel by the owner covers the video, not just the entry: a waiting
 * duplicate of a cancelled entry is closed too, never approved. Without an
 * externalRef, a draft saved after the cancel is a new request and is built.
 *
 * Every waiting video of a project is approved in the same pass; the scheduler
 * queues the builds. "Already building" (this same video) just waits for a
 * later pass and is no failure.
 *
 * An entry whose Epic was completed is built in a fresh session (freshEpicFor),
 * opened through the renderer's New Session path and marked with externalRef
 * 'rebuild:<entryId>', so a later pass or an app restart finds and reuses it.
 * The entry id and its recorded externalRef stay the same.
 */

const fs = require('node:fs');
const path = require('node:path');
const { opsPath } = require('../opsOwnership.cjs');
const { pushPagesChanged } = require('./pagesChangedPush.cjs');

const MAX_FAILURES = 3;
const MACRO_ID = 'builtin-demo-video';
/** A rebuild Epic still proposed after this long was never approved. */
const PROPOSED_MS = 15 * 60 * 1000;
/** Launch answers that say nothing about the entry: try again on a later pass. */
const LAUNCH_WAITS = new Set(['no-window', 'timeout']);

/** failureKey -> failed approvals other than "already building", this process. */
const failures = new Map();
/** abs cwd -> tail of its settle queue: one at a time, so two duplicates cannot both win. */
const settling = new Map();
/** abs cwd + entryId with a session launch still unanswered (its late result clears it). */
const launching = new Set();
/** Rebuild Epic ids already counted as never approved. */
const countedStuck = new Set();
/** abs cwd -> the last ids autoApprovingIds found, its answer while a lookup fails. */
const lastAutoIds = new Map();
let running = false;

/** A new draft (new savedAt) starts with a clean count. */
const failureKey = (cwd, entry) => `${path.resolve(cwd)}\0${entry.entryId}\0${entry.savedAt}`;
/** The failure that reaches MAX_FAILURES also refreshes the page: the draft needs a person's OK from now on. */
const countFailure = (cwd, entry, deps) => {
  const key = failureKey(cwd, entry);
  const count = (failures.get(key) || 0) + 1;
  failures.set(key, count);
  if (count === MAX_FAILURES) pushPagesChanged(cwd, deps.notifyPagesChanged);
};
const gaveUp = (cwd, entry) => (failures.get(failureKey(cwd, entry)) || 0) >= MAX_FAILURES;

const ms = (iso) => {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : -Infinity;
};
const newest = (entries) => entries.reduce((a, b) => (!a || ms(b.savedAt) > ms(a.savedAt) ? b : a), null);

function epicActive(readActiveIndex, cwd, epicId) {
  const sessions = readActiveIndex(cwd)?.sessions || {};
  return Object.prototype.hasOwnProperty.call(sessions, epicId) && sessions[epicId]?.status === 'active';
}

function isSaved(cwd, entryId) {
  const dir = opsPath(cwd, 'project-pages', 'videos', entryId);
  return fs.existsSync(path.join(dir, 'index.html')) && fs.existsSync(path.join(dir, 'meta.json'));
}

function logError(deps, message, meta) {
  const write = deps.writeLog || require('../../logs.cjs').writeLine;
  try { write({ scope: 'video-script', level: 'error', message, meta }); } catch { /* best-effort */ }
}

/** Entry ids whose approved final run failed (videoReviewIpc.retryable). */
async function failedFinalIds(cwd) {
  const ipc = require('./videoReviewIpc.cjs');
  const registered = ipc.getRegisteredDeps();
  if (!registered) throw new Error('video review IPC is not registered');
  return new Set((await ipc.listReviews(registered, cwd)).filter((r) => r.canRetry).map((r) => r.entryId));
}

/**
 * The other entries for the same video: `built` (approved or saved),
 * `cancelled` and `waiting`. scriptedEntries groups entries without an externalRef only while
 * they wait, so an approved or cancelled one counts here only when that was decided
 * after this draft was saved: the two were waiting side by side.
 */
async function groupFor(cwd, self, entries, videoReview) {
  const { sameRefless } = require('./scriptedEntries.cjs');
  const built = [];
  const cancelled = [];
  const waiting = [];
  for (const e of entries) {
    if (e.entryId === self.entryId) continue;
    const same = self.externalRef ? e.externalRef === self.externalRef : !e.externalRef && sameRefless(self, e);
    if (!same || e.status === 'superseded') continue;
    const isCancelled = e.status === 'cancelled';
    if (isCancelled || e.status === 'approved' || isSaved(cwd, e.entryId)) {
      if (!self.externalRef) {
        const decision = (await videoReview.readReview(cwd, e.entryId))?.decision;
        if (decision?.decision !== (isCancelled ? 'cancel' : 'approve') || !(ms(decision.decidedAt) > ms(self.savedAt))) continue;
      }
      (isCancelled ? cancelled : built).push(e);
    } else if (e.status === 'waiting') waiting.push(e);
  }
  return { built, cancelled, waiting };
}

/** -> { closeFor: entry } (a duplicate of it) | { build: entry | null } (null = every member was given up). */
async function chooseFor(cwd, self, entries, lookup) {
  if (isSaved(cwd, self.entryId)) return { build: gaveUp(cwd, self) ? null : self }; // a rebuild of its own video
  const { built, cancelled, waiting } = await groupFor(cwd, self, entries, lookup.videoReview);
  let standing = built.filter((e) => isSaved(cwd, e.entryId));
  if (!standing.length && built.length) {
    const failed = await failedFinalIds(cwd);
    standing = built.filter((e) => !failed.has(e.entryId));
  }
  if (standing.length) return { closeFor: newest(standing) };
  if (cancelled.length) return { closeFor: newest(cancelled) };
  const candidates = [self, ...waiting].filter((e) => !gaveUp(cwd, e));
  // A failed approved winner hands over to the newest waiting entry, like one that was given up.
  const winner = built.length ? null : await require('./scriptedEntries.cjs').winnerOf(cwd, self, lookup);
  return { build: candidates.find((e) => e.entryId === winner?.entryId) || newest(candidates) };
}

/** The builtin-demo-video press that opens a session for `entry` and queues nothing. */
function rebuildPayload(cwd, entry) {
  const macro = require('../persona-macro/builtinMacros.cjs').BUILTIN_MACROS.find((m) => m.id === MACRO_ID);
  const { replaceEntryInstructions } = require('./videoReviewIpc.cjs');
  const { buildStartedBy } = require('../epic/scriptStartedBy.cjs');
  return {
    cwd,
    agentName: macro.agentName,
    tag: macro.tag,
    title: macro.label,
    prompt: `${macro.prompt}\n\nAdditional instructions: ${replaceEntryInstructions(entry.dispatch?.extraInstructions, entry.entryId)}`,
    macroId: MACRO_ID,
    via: 'script',
    mintOnly: true,
    startedBy: buildStartedBy({ route: require('./videoScriptRunRoute.cjs').ROUTE_PATH, caller: entry.caller }),
    externalRef: `rebuild:${entry.entryId}`,
  };
}

/**
 * The session to build `entry` in, its own being closed: its active rebuild Epic, else a new one.
 * -> { epicId } | { waiting: reason } (a later pass tries again, no failure) | { error }.
 */
async function freshEpicFor(cwd, entry, press, deps) {
  if (!press.isVideoScriptSwitchOn(cwd)) return { waiting: 'switch-off' };
  const readActiveIndex = deps.readActiveIndex || require('../epic/epicMint.cjs').readActiveIndex;
  const rebuilds = Object.entries(readActiveIndex(cwd)?.sessions || {})
    .filter(([, s]) => s?.source?.externalRef === `rebuild:${entry.entryId}`);
  const active = rebuilds.find(([, s]) => s.status === 'active');
  if (active) return { epicId: active[0] };

  const launchKey = `${path.resolve(cwd)}\0${entry.entryId}`;
  if (launching.has(launchKey)) return { waiting: 'launch-unanswered' };
  const now = (deps.now || Date.now)();
  const proposed = rebuilds.filter(([, s]) => s.status === 'proposed');
  if (proposed.some(([, s]) => now - ms(s.createdAt) < PROPOSED_MS)) return { waiting: 'not-approved-yet' };
  for (const [epicId, s] of proposed) {
    // One left from before this draft was saved says nothing about it.
    if (countedStuck.has(epicId) || Date.parse(s.createdAt) < ms(entry.savedAt)) continue;
    countedStuck.add(epicId);
    countFailure(cwd, entry, deps);
    logError(deps, 'session opened to build a scripted entry was never approved', { cwd, entryId: entry.entryId, epicId });
  }
  if (gaveUp(cwd, entry)) return { waiting: 'given-up' };

  const launch = deps.startExternalNewSession || ((p, o) => require('../../chatRunner.cjs').startExternalNewSession(p, o));
  const payload = rebuildPayload(cwd, entry);
  const onLateResult = (late) => {
    launching.delete(launchKey);
    if (!late?.ok && !LAUNCH_WAITS.has(late?.reason)) countFailure(cwd, entry, deps);
  };
  launching.add(launchKey);
  let result;
  try {
    result = await launch(payload, { onLateResult });
  } catch (e) {
    result = { ok: false, error: e?.message };
  }
  if (result?.reason !== 'timeout') launching.delete(launchKey);
  if (result?.ok && result.epicId) return { epicId: result.epicId };
  if (LAUNCH_WAITS.has(result?.reason)) return { waiting: result.reason };
  return { error: String(result?.error || 'the session could not be opened') };
}

/** Points the run record at the Epic that builds the entry now; the rest of the record, its externalRef included, stays. */
function moveRun(cwd, entry, epicId, press, deps) {
  const run = entry.recorded ? press.findScriptRun(cwd, { entryId: entry.entryId }) : null;
  if (!run) {
    recordRun(cwd, { ...entry, epicId, recorded: false }, press, deps);
    return;
  }
  try {
    press.recordScriptRun(cwd, { ...run, epicId });
  } catch (e) {
    logError(deps, 'run record not moved to the new session', { cwd, entryId: entry.entryId, epicId, error: e?.message });
  }
}

/** After an approval: the status route knows an entry only through the run record. */
function recordRun(cwd, entry, press, deps) {
  if (entry.recorded) return;
  const dispatchedAt = entry.dispatch?.dispatchedAt;
  try {
    press.recordScriptRun(cwd, {
      entryId: entry.entryId,
      epicId: entry.epicId,
      slug: entry.slug || entry.entryId,
      kind: entry.kind || 'Demo Video',
      at: Number.isFinite(Date.parse(dispatchedAt)) ? dispatchedAt : new Date().toISOString(),
      ...(entry.externalRef ? { externalRef: entry.externalRef } : {}),
      ...(entry.caller ? { caller: entry.caller } : {}),
    });
  } catch (e) {
    logError(deps, 'approved scripted entry not added to the run record', { cwd, entryId: entry.entryId, error: e?.message });
  }
}

async function settle(cwd, entry, deps) {
  const videoReview = deps.videoReview || require('./videoReview.cjs');
  const press = deps.videoScriptPress || require('./videoScriptPress.cjs');
  const lookup = { videoReview, videoScriptPress: press, readActiveIndex: deps.readActiveIndex };
  const entries = await require('./scriptedEntries.cjs').listScriptedEntries(cwd, lookup);
  const self = entries.find((e) => e.entryId === entry.entryId);
  if (self?.status !== 'waiting') return { ok: false }; // settled meanwhile, or not a script's entry

  const { closeFor, build } = await chooseFor(cwd, self, entries, lookup);
  if (!closeFor && build?.entryId !== self.entryId) return { ok: false, ...(build ? { waitingFor: build.entryId } : {}) };
  if (!closeFor && deps.startBuild === false) return { ok: false };

  const { entryId, caller } = self;
  let { epicId } = self;
  let r;
  try {
    if (closeFor) {
      const by = caller ? { via: 'script', caller } : { via: 'script' };
      const closed = await videoReview.writeSuperseded(cwd, entryId, { supersededBy: closeFor.entryId, by });
      r = closed.ok ? { ok: true, supersededBy: closeFor.entryId } : { ok: false, error: closed.error };
    } else {
      const autoApprove = deps.autoApproveScripted || require('./videoReviewIpc.cjs').autoApproveScripted;
      let a = await autoApprove(cwd, entryId, caller ? { caller } : {});
      if (!a?.ok && a?.error === require('./videoReviewIpc.cjs').INACTIVE_ERROR && self.dispatch?.macroId === MACRO_ID) {
        const fresh = await freshEpicFor(cwd, self, press, deps);
        if (fresh.waiting) return { ok: false, waiting: fresh.waiting };
        if (fresh.epicId) epicId = fresh.epicId;
        a = fresh.epicId ? await autoApprove(cwd, entryId, { ...(caller ? { caller } : {}), epicId }) : { ok: false, error: fresh.error };
      }
      r = a?.ok
        ? { ok: true, stage: a.stage ?? null, slug: a.slug }
        : { ok: false, error: String(a?.error ?? 'auto-approve failed'), ...(a?.activeSlug ? { activeSlug: a.activeSlug } : {}) };
    }
  } catch (e) {
    r = { ok: false, error: e?.message ?? 'auto-approve failed' };
  }

  if (!closeFor && r.ok) {
    if (epicId === self.epicId) recordRun(cwd, self, press, deps);
    else moveRun(cwd, self, epicId, press, deps);
  }
  if (!closeFor && !r.ok && !r.activeSlug) countFailure(cwd, self, deps);
  if (r.activeSlug && deps.route === 'retry') return r; // tried again every pass: not worth an audit line each time
  try {
    const audit = deps.appendAuditEvent || require('../telemetry/auditLog.cjs').appendAuditEvent;
    audit('admin_video_script_auto_approve', {
      route: deps.route, cwd, entryId, epicId: epicId ?? null, ok: r.ok,
      ...(!r.ok ? { error: r.error } : closeFor ? { supersededBy: r.supersededBy } : { stage: r.stage }),
      ...(caller ? { caller } : {}),
    });
  } catch { /* audit is best-effort */ }
  return r;
}

/**
 * settleScriptedEntry(cwd, entry, deps) -> { ok, stage?, slug?, supersededBy?, waitingFor?, waiting?, error?, activeSlug? }
 *   ok + stage/slug      approved, its final build is queued
 *   ok + supersededBy    closed as a duplicate of that entry (built or cancelled)
 *   waitingFor           left waiting: that entry is the one to build
 *   waiting              its session is closed and no fresh one can be used yet (freshEpicFor's reason); no failure
 *   error (activeSlug)   the approval failed (activeSlug: this same video is already building)
 *   ok: false alone      nothing to do now: not waiting, given up, or startBuild is false
 * `entry` is a scriptedEntries.cjs entry; its state is read again here.
 * deps: { route, startBuild? (false = close only), appendAuditEvent?, autoApproveScripted?,
 *   videoReview?, videoScriptPress?, readActiveIndex?, writeLog?,
 *   startExternalNewSession?, now?, notifyPagesChanged? }. Throws when the entries cannot be listed.
 */
function settleScriptedEntry(cwd, entry, deps = {}) {
  const key = path.resolve(cwd);
  const result = (settling.get(key) || Promise.resolve()).then(() => settle(cwd, entry, deps));
  const tail = result.catch(() => {}).then(() => { if (settling.get(key) === tail) settling.delete(key); });
  settling.set(key, tail);
  return result;
}

/** One project's pass. A closed Epic's entry is built only when it is a Demo Video (freshEpicFor); else it can only be closed as a duplicate. */
async function retryProject(cwd, out, deps) {
  const readActiveIndex = deps.readActiveIndex || require('../epic/epicMint.cjs').readActiveIndex;
  const entries = await require('./scriptedEntries.cjs').listScriptedEntries(cwd, deps);
  let open = entries.filter((e) => e.status === 'waiting');
  const pass = async (mayBuild) => {
    const left = [];
    for (const entry of open) {
      try {
        const startBuild = mayBuild
          && (entry.dispatch?.macroId === MACRO_ID || epicActive(readActiveIndex, cwd, entry.dispatch?.epicId));
        const r = await settleScriptedEntry(cwd, entry, { ...deps, route: 'retry', startBuild });
        if (!r.ok) left.push(entry);
        if (r.ok && !r.supersededBy) out.approved.push(entry.entryId);
        else if (r.error && !r.activeSlug) out.failed.push(entry.entryId);
      } catch (e) {
        logError(deps, 'scripted entry not settled', { cwd, entryId: entry.entryId, error: e?.message });
      }
    }
    open = left;
  };
  const before = out.approved.length;
  await pass(true);
  // A winner builds now: close the duplicates seen before it. Close only, so a failed entry is not tried twice in one pass.
  if (out.approved.length > before) await pass(false);
}

/**
 * retryScriptedApprovals(deps?) -> { approved: string[], failed: string[] } (entry ids).
 * One entry's or project's error never stops the others. An overlapping call does nothing.
 */
async function retryScriptedApprovals(deps = {}) {
  const press = deps.videoScriptPress || require('./videoScriptPress.cjs');
  const out = { approved: [], failed: [] };
  if (running) return out;
  running = true;
  try {
    for (const cwd of press.listSwitchedOnProjects()) {
      try {
        await retryProject(cwd, out, deps);
      } catch (e) {
        logError(deps, 'scripted entries of a project could not be listed', { cwd, error: e?.message });
      }
    }
  } finally {
    running = false;
  }
  return out;
}

/**
 * autoApprovingIds(cwd, reviews, deps?) -> Set of the entry ids among `reviews` (videoReview.listReviews
 * records the caller already read) that the app approves without a person: waiting, script-started, the
 * project's switch on and not given up. Reads nothing more when nothing waits or the switch is off.
 * Never throws: a failed lookup logs one line and keeps the last answer for drafts still waiting (none before
 * the first good lookup), so one read error never tells a person their OK is needed.
 * deps: { videoScriptPress?, readActiveIndex?, writeLog? }.
 */
async function autoApprovingIds(cwd, reviews, deps = {}) {
  try {
    if (!reviews.some((r) => r.status === 'waiting')) return new Set();
    const press = deps.videoScriptPress || require('./videoScriptPress.cjs');
    if (!press.isVideoScriptSwitchOn(cwd)) return new Set();
    const entries = await require('./scriptedEntries.cjs').listScriptedEntries(cwd, {
      videoScriptPress: press,
      readActiveIndex: deps.readActiveIndex,
      videoReview: { listReviews: async () => reviews },
    });
    const ids = new Set(entries.filter((e) => e.status === 'waiting' && !gaveUp(cwd, e)).map((e) => e.entryId));
    lastAutoIds.set(path.resolve(cwd), ids);
    return ids;
  } catch (e) {
    logError(deps, 'script-started entries could not be listed for the review list', { cwd, error: e?.message });
    const last = lastAutoIds.get(path.resolve(cwd));
    return new Set(reviews
      .filter((r) => r.status === 'waiting' && last?.has(r.entryId) && !gaveUp(cwd, { entryId: r.entryId, savedAt: r.material?.savedAt ?? null }))
      .map((r) => r.entryId));
  }
}

module.exports = { settleScriptedEntry, retryScriptedApprovals, autoApprovingIds, MAX_FAILURES, _resetForTests: () => { for (const c of [failures, launching, countedStuck, lastAutoIds]) c.clear(); } };
