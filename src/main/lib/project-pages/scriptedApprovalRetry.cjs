'use strict';

/**
 * scriptedApprovalRetry.cjs — second chance for a scripted Demo Video whose
 * automatic approval failed when its review material was written
 * (projectHomeAdminRoutes.cjs maybeAutoApproveScripted tries exactly once).
 *
 * One pass (index.cjs: 30 s after boot, then every 5 min) walks the
 * scripted-press ledger and re-runs videoReviewIpc.autoApproveScripted for
 * every entry still waiting for review, while the project's 'Scripts may run
 * Demo Video' switch is on and the entry's Epic is active. At most one build
 * starts per project per pass: the queue row appears only on the next
 * reconcile, so a second press in the same pass would not see the first.
 * "Already building" just waits for a later pass; any other failure is audited
 * and, after MAX_FAILURES in this process, left alone.
 */

const MAX_FAILURES = 3;

/** `${cwd}\0${entryId}` -> failures other than "already building", this process. */
const failures = new Map();
let running = false;

function epicActive(readActiveIndex, cwd, epicId) {
  const sessions = readActiveIndex(cwd)?.sessions || {};
  return Object.prototype.hasOwnProperty.call(sessions, epicId) && sessions[epicId]?.status === 'active';
}

/**
 * retryScriptedApprovals(deps?) -> { approved: string[], failed: string[] } (entry ids).
 * One entry's error never stops the others. An overlapping call does nothing.
 */
async function retryScriptedApprovals(deps = {}) {
  const press = deps.videoScriptPress || require('./videoScriptPress.cjs');
  const videoReview = deps.videoReview || require('./videoReview.cjs');
  const autoApprove = deps.autoApproveScripted || require('./videoReviewIpc.cjs').autoApproveScripted;
  const readActiveIndex = deps.readActiveIndex || require('../epic/epicMint.cjs').readActiveIndex;
  const audit = deps.appendAuditEvent || require('../telemetry/auditLog.cjs').appendAuditEvent;
  const out = { approved: [], failed: [] };
  if (running) return out;
  running = true;
  try {
    for (const [cwd, runs] of Object.entries(press.listScriptRuns())) {
      if (!press.isVideoScriptSwitchOn(cwd)) continue;
      for (const run of runs) {
        const { entryId, epicId, caller } = run;
        const key = `${cwd}\0${entryId}`;
        if ((failures.get(key) || 0) >= MAX_FAILURES) continue;
        let r;
        try {
          const review = await videoReview.readReview(cwd, entryId);
          if (!review || review.status !== 'waiting') continue;
          if (!epicActive(readActiveIndex, cwd, review.dispatch?.epicId)) continue;
          r = await autoApprove(cwd, entryId, caller === undefined ? {} : { caller });
        } catch (e) {
          r = { ok: false, error: e?.message ?? 'auto-approve failed' };
        }
        const ok = !!(r && r.ok);
        if (!ok && r?.activeSlug) break; // something is building in this project: next pass
        if (ok) out.approved.push(entryId);
        else {
          out.failed.push(entryId);
          failures.set(key, (failures.get(key) || 0) + 1);
        }
        try {
          audit('admin_video_script_auto_approve', {
            route: 'retry', cwd, entryId, epicId, ok,
            ...(ok ? { stage: r.stage ?? null } : { error: String(r?.error ?? 'auto-approve failed') }),
            ...(caller ? { caller } : {}),
          });
        } catch { /* audit is best-effort */ }
        if (ok) break;
      }
    }
  } finally {
    running = false;
  }
  return out;
}

module.exports = { retryScriptedApprovals, MAX_FAILURES, _resetForTests: () => failures.clear() };
