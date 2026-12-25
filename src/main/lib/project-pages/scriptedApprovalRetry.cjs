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
 *
 * Several entries for one video build once: the winner is approved, and a
 * duplicate is closed (videoReview.writeSuperseded) only when another entry of
 * its group is saved, or approved with a final job that has not failed. Until
 * then it stays waiting, so it can take over when the winner's final job
 * failed or its approval failed MAX_FAILURES times in this process.
 *
 * At most one build starts per project per pass: the queue row appears only
 * on the next reconcile, so a second press in the same pass would not see the
 * first. "Already building" just waits for a later pass and is no failure.
 */

const fs = require('node:fs');
const path = require('node:path');
const { opsPath } = require('../opsOwnership.cjs');

const MAX_FAILURES = 3;

/** failureKey -> failed approvals other than "already building", this process. */
const failures = new Map();
/** abs cwd -> tail of its settle queue: one at a time, so two duplicates cannot both win. */
const settling = new Map();
let running = false;

/** A new draft (new savedAt) starts with a clean count. */
const failureKey = (cwd, entry) => `${path.resolve(cwd)}\0${entry.entryId}\0${entry.savedAt}`;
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
 * The other entries for the same video: `built` (approved or saved) and
 * `waiting`. scriptedEntries groups entries without an externalRef only while
 * they wait, so an approved one counts here only when it was approved after
 * this draft was saved: the two were waiting side by side.
 */
async function groupFor(cwd, self, entries, videoReview) {
  const built = [];
  const waiting = [];
  for (const e of entries) {
    if (e.entryId === self.entryId) continue;
    const same = self.externalRef
      ? e.externalRef === self.externalRef
      : !e.externalRef && !!self.kind && e.kind === self.kind && e.target === self.target;
    if (!same || e.status === 'superseded') continue;
    if (e.status === 'approved' || isSaved(cwd, e.entryId)) {
      if (!self.externalRef) {
        const decision = (await videoReview.readReview(cwd, e.entryId))?.decision;
        if (decision?.decision !== 'approve' || !(ms(decision.decidedAt) > ms(self.savedAt))) continue;
      }
      built.push(e);
    } else if (e.status === 'waiting') waiting.push(e);
  }
  return { built, waiting };
}

/** -> { closeFor: entry } (a duplicate of it) | { build: entry | null } (null = every member was given up). */
async function chooseFor(cwd, self, entries, lookup) {
  if (isSaved(cwd, self.entryId)) return { build: gaveUp(cwd, self) ? null : self }; // a rebuild of its own video
  const { built, waiting } = await groupFor(cwd, self, entries, lookup.videoReview);
  let standing = built.filter((e) => isSaved(cwd, e.entryId));
  if (!standing.length && built.length) {
    const failed = await failedFinalIds(cwd);
    standing = built.filter((e) => !failed.has(e.entryId));
  }
  if (standing.length) return { closeFor: newest(standing) };
  const candidates = [self, ...waiting].filter((e) => !gaveUp(cwd, e));
  // A failed approved winner hands over to the newest waiting entry, like one that was given up.
  const winner = built.length ? null : await require('./scriptedEntries.cjs').winnerOf(cwd, self, lookup);
  return { build: candidates.find((e) => e.entryId === winner?.entryId) || newest(candidates) };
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
  let r;
  try {
    if (closeFor) {
      const by = caller ? { via: 'script', caller } : { via: 'script' };
      const closed = await videoReview.writeSuperseded(cwd, entryId, { supersededBy: closeFor.entryId, by });
      r = closed.ok ? { ok: true, supersededBy: closeFor.entryId } : { ok: false, error: closed.error };
    } else {
      const autoApprove = deps.autoApproveScripted || require('./videoReviewIpc.cjs').autoApproveScripted;
      const a = await autoApprove(cwd, entryId, caller ? { caller } : {});
      r = a?.ok
        ? { ok: true, stage: a.stage ?? null, slug: a.slug }
        : { ok: false, error: String(a?.error ?? 'auto-approve failed'), ...(a?.activeSlug ? { activeSlug: a.activeSlug } : {}) };
    }
  } catch (e) {
    r = { ok: false, error: e?.message ?? 'auto-approve failed' };
  }

  if (!closeFor && r.ok) recordRun(cwd, self, press, deps);
  if (!closeFor && !r.ok && !r.activeSlug) {
    const key = failureKey(cwd, self);
    failures.set(key, (failures.get(key) || 0) + 1);
  }
  if (r.activeSlug && deps.route === 'retry') return r; // tried again every pass: not worth an audit line each time
  try {
    const audit = deps.appendAuditEvent || require('../telemetry/auditLog.cjs').appendAuditEvent;
    audit('admin_video_script_auto_approve', {
      route: deps.route, cwd, entryId, epicId: self.epicId ?? null, ok: r.ok,
      ...(!r.ok ? { error: r.error } : closeFor ? { supersededBy: r.supersededBy } : { stage: r.stage }),
      ...(caller ? { caller } : {}),
    });
  } catch { /* audit is best-effort */ }
  return r;
}

/**
 * settleScriptedEntry(cwd, entry, deps) -> { ok, stage?, slug?, supersededBy?, waitingFor?, error?, activeSlug? }
 *   ok + stage/slug      approved, its final build is queued
 *   ok + supersededBy    closed as a duplicate of that entry
 *   waitingFor           left waiting: that entry is the one to build
 *   error (activeSlug)   the approval failed (something else is building)
 *   ok: false alone      nothing to do now: not waiting, given up, or startBuild is false
 * `entry` is a scriptedEntries.cjs entry; its state is read again here.
 * deps: { route, startBuild? (false = close only), appendAuditEvent?, autoApproveScripted?,
 *   videoReview?, videoScriptPress?, readActiveIndex?, writeLog? }. Throws when the entries cannot be listed.
 */
function settleScriptedEntry(cwd, entry, deps = {}) {
  const key = path.resolve(cwd);
  const result = (settling.get(key) || Promise.resolve()).then(() => settle(cwd, entry, deps));
  const tail = result.catch(() => {}).then(() => { if (settling.get(key) === tail) settling.delete(key); });
  settling.set(key, tail);
  return result;
}

/** One project's pass. Entries whose Epic is no longer active are closed as duplicates but never approved. */
async function retryProject(cwd, out, deps) {
  const readActiveIndex = deps.readActiveIndex || require('../epic/epicMint.cjs').readActiveIndex;
  const entries = await require('./scriptedEntries.cjs').listScriptedEntries(cwd, deps);
  let open = entries.filter((e) => e.status === 'waiting');
  let mayStart = true;
  const pass = async () => {
    const left = [];
    for (const entry of open) {
      try {
        const startBuild = mayStart && epicActive(readActiveIndex, cwd, entry.dispatch?.epicId);
        const r = await settleScriptedEntry(cwd, entry, { ...deps, route: 'retry', startBuild });
        if (!r.ok) left.push(entry);
        if (r.activeSlug || (r.ok && !r.supersededBy)) mayStart = false;
        if (r.ok && !r.supersededBy) out.approved.push(entry.entryId);
        else if (r.error && !r.activeSlug) out.failed.push(entry.entryId);
      } catch (e) {
        logError(deps, 'scripted entry not settled', { cwd, entryId: entry.entryId, error: e?.message });
      }
    }
    open = left;
  };
  const before = out.approved.length;
  await pass();
  if (out.approved.length > before) await pass(); // a winner builds now: close the duplicates seen before it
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

module.exports = { settleScriptedEntry, retryScriptedApprovals, MAX_FAILURES, _resetForTests: () => failures.clear() };
