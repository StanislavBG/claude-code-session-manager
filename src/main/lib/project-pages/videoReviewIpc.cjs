'use strict';

/**
 * videoReviewIpc.cjs — IPC handlers `project-videos:review-list`,
 * `project-videos:review-decide`, `project-videos:rebuild-with-script` and `project-videos:review-retry`: the human
 * review step of a project Video tool entry or a built-in Demo Video entry
 * (dispatch.macroId 'builtin-demo-video') — decide/retry re-dispatch whatever
 * macroId dispatch.json recorded, with no tool lookup of their own. Renderer IPC only — no admin route or MCP tool reaches a
 * decision, and nothing here mints an Epic.
 *
 *   approve  — starts the tool's final run in the Epic that built the entry
 *              (runToolJob, review { decision: 'approved', at }), then writes
 *              decision.json with that same `at`.
 *              A Video Studio approve may carry the owner's edited `script` (written first as
 *              review/script.json, named to the builder as an 'Approved script:' line) and the
 *              build-pass `style` / `voice` picks, which replace the recorded press's lines.
 *   changes  — re-runs the review stage with the owner's note, then writes
 *              decision.json with the note.
 *   cancel   — writes decision.json only: no run, nothing deleted. Works when the
 *              Epic is closed or dispatch.json is missing.
 *
 *   retry    — an approved entry whose final run failed: re-dispatches the
 *              final stage with the recorded approval `at` and inputs; writes
 *              no decision; archives the old failed slug (best effort).
 *
 *   rebuild  — 'Edit script & rebuild' of a finished entry: dispatches the final
 *              run, then records it as the owner's approval with that same `at`
 *              (writeRebuildApproval), over any earlier decision.
 *
 * An approve, changes or rebuild decision is written only after an ok dispatch. One decide/retry per entry
 * at a time (module-level in-flight set), so a double click dispatches one run.
 * review-list adds each entry's `job` (jobStatusesBySlug for dispatch.slug, or
 * null), `canRetry` (retryable()) and `autoApproves` (scriptedApprovalRetry.autoApprovingIds:
 * the app approves this waiting draft itself).
 *
 * deps: the same deps registerMacroJobIpc gets ({ schemas, validatePath,
 *       readActiveIndex, createPrd, loadJobs, archivePrd, ... }), plus
 *       optional readHistoryTail, and videoReview / runToolJob /
 *       jobStatusesBySlug / now overrides for tests.
 */

const { hasSavedVideo } = require('./videoReview.cjs');

const NOT_RETRYABLE_ERROR = 'only an approved entry whose final run failed can be retried';
const IN_FLIGHT_ERROR = 'a decision or retry for this entry is already in progress';
const INACTIVE_ERROR = 'the session that built this entry is no longer active — press the tool again';

/** In-flight decides and retries (they share one slot per entry), keyed `${cwd}\0${entryId}`. */
const inFlight = new Set();

function defaultVideoReview() {
  return require('./videoReview.cjs');
}

function defaultJobStatusesBySlug() {
  return require('../persona-macro/macroJobStatus.cjs').jobStatusesBySlug;
}

/**
 * retryable(review, job) -> boolean. Pure. True only for an approved entry
 * (decision 'approve' with a non-empty at) whose recorded final-stage run's
 * job ended failed. No job row counts as not failed.
 */
function retryable(review, job) {
  if (!review || review.status !== 'approved') return false;
  const d = review.decision;
  if (!d || d.decision !== 'approve' || typeof d.at !== 'string' || !d.at.trim()) return false;
  if (!review.dispatch || review.dispatch.stage !== 'final') return false;
  return !!job && job.state === 'failed';
}

/** { [slug]: job | null } for the given reviews' dispatch slugs. */
async function jobsFor(deps, cwd, reviews) {
  const bySlug = deps.jobStatusesBySlug || defaultJobStatusesBySlug();
  const slugs = reviews.map((r) => r && r.dispatch && r.dispatch.slug).filter((s) => typeof s === 'string' && s);
  if (!slugs.length) return {};
  const io = { loadJobs: deps.loadJobs };
  if (typeof deps.readHistoryTail === 'function') io.readHistoryTail = deps.readHistoryTail;
  try {
    return (await bySlug({ cwd, slugs }, io)) || {};
  } catch {
    return {};
  }
}

function jobOf(jobs, review) {
  const slug = review && review.dispatch && review.dispatch.slug;
  return (typeof slug === 'string' && slug && jobs[slug]) || null;
}

function defaultRunToolJob() {
  return require('../persona-macro/macroJobIpc.cjs').runToolJob;
}

/** '2026-11-22 13:05 PST' — the machine's local zone, 24-hour clock. */
function formatLocalAt(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    timeZoneName: 'short',
  }).formatToParts(date);
  const get = (type) => (parts.find((p) => p.type === type) || {}).value || '';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')} ${get('timeZoneName')}`.trim();
}

/** Drop every 'Replace entry:' line, then name this entry. */
function replaceEntryInstructions(extra, entryId) {
  const kept = (typeof extra === 'string' ? extra : '')
    .split(/\r?\n/)
    .filter((l) => !/^\s*replace entry:/i.test(l))
    .join('\n')
    .trim();
  return [kept, `Replace entry: ${entryId}`].filter(Boolean).join('\n');
}

function epicIsActive(readActiveIndex, cwd, epicId) {
  if (typeof epicId !== 'string' || !epicId) return false;
  const index = readActiveIndex(cwd);
  const sessions = index && index.sessions ? index.sessions : {};
  if (!Object.prototype.hasOwnProperty.call(sessions, epicId)) return false;
  const entry = sessions[epicId];
  return !!entry && entry.status === 'active';
}

/**
 * buildPassInstructions(extra, { style, voice, scriptRel }) — the recorded press's lines with the
 * studio's build-pass picks: `Video style:` / `Voice:` replaced (voice '' = Default, no line), and an
 * 'Approved script:' line naming the owner's script, and one 'Saved style:' line (replacing any
 * earlier one) naming the saved look to match. Pure.
 */
/** videoStyles store, or null when the module is unavailable (guarded runtime require). */
function defaultVideoStyles() {
  try { return require('./videoStyles.cjs'); } catch { return null; }
}

function buildPassInstructions(extra, { style, voice, scriptRel, savedStyleRel } = {}) {
  let lines = (typeof extra === 'string' ? extra : '').split(/\r?\n/).filter((l) => !/^\s*approved script:/i.test(l));
  const oneLine = (v) => String(v).replace(/[\r\n]+/g, ' ').trim();
  if (typeof style === 'string' && oneLine(style)) {
    const at = lines.findIndex((l) => /^\s*video style:/i.test(l));
    const line = `Video style: ${oneLine(style)}`;
    if (at >= 0) lines[at] = line; else lines.push(line);
  }
  if (typeof voice === 'string') {
    const kept = lines.filter((l) => !/^\s*voice:/i.test(l));
    const at = kept.findIndex((l) => /^\s*video style:/i.test(l));
    if (oneLine(voice)) kept.splice(at >= 0 ? at + 1 : kept.length, 0, `Voice: ${oneLine(voice)}`);
    lines = kept;
  }
  if (typeof savedStyleRel === 'string' && savedStyleRel) {
    lines = lines.filter((l) => !/^\s*saved style:/i.test(l));
    lines.push(`Saved style: ${oneLine(savedStyleRel)}`);
  }
  if (scriptRel) lines.push(`Approved script: ${scriptRel}`);
  return lines.join('\n').trim();
}

/**
 * decide(deps, { cwd, entryId, decision, note, script, style, voice }) — `cwd` already validated.
 * `epicId` (autoApproveScripted only; never from the renderer IPC) runs in that Epic, not the recorded one.
 */
async function decide(deps, { cwd, entryId, decision, note, script, style, voice, savedStyle, by, ignoreOwnReviewRow, epicId }) {
  const videoReview = deps.videoReview || defaultVideoReview();
  const runToolJob = deps.runToolJob || defaultRunToolJob();
  const key = `${cwd}\0${entryId}`;
  if (inFlight.has(key)) return { ok: false, error: IN_FLIGHT_ERROR };
  inFlight.add(key);
  try {
    const trimmedNote = typeof note === 'string' ? note.trim() : '';
    if (decision === 'changes' && !trimmedNote) return { ok: false, error: 'a note is required to ask for changes' };

    const rev = await videoReview.readReview(cwd, entryId);
    if (!rev || rev.status !== 'waiting') {
      return { ok: false, error: `entry ${entryId} is not waiting for review (${rev ? rev.status : 'no review'})` };
    }
    if (decision === 'cancel') {
      const cancelled = await videoReview.writeDecision(cwd, entryId, { decision: 'cancel', ...(by ? { by } : {}) });
      if (!cancelled || cancelled.ok !== true) return { ok: false, error: (cancelled && cancelled.error) || 'the decision was not recorded' };
      return { ok: true, decision: cancelled.decision };
    }
    const dispatch = rev.dispatch && epicId ? { ...rev.dispatch, epicId } : rev.dispatch;
    if (!dispatch || typeof dispatch.macroId !== 'string' || !dispatch.macroId) {
      return { ok: false, error: `entry ${entryId} has no recorded tool run` };
    }
    if (!epicIsActive(deps.readActiveIndex, cwd, dispatch.epicId)) return { ok: false, error: INACTIVE_ERROR };

    const at = decision === 'approve' ? formatLocalAt(deps.now ? deps.now() : new Date()) : null;
    const review = decision === 'approve'
      ? { decision: 'approved', at }
      : { decision: 'changes', note: trimmedNote };

    const result = await dispatchRun(deps, videoReview, runToolJob, {
      cwd, entryId, dispatch, review, by,
      buildPass: decision === 'approve', script, style, voice, savedStyle,
      ignoreActiveSlug: ignoreOwnReviewRow && typeof dispatch.slug === 'string' ? dispatch.slug : undefined,
    });
    if (!result || result.ok !== true) {
      return {
        ok: false,
        error: (result && result.error) || 'dispatch failed',
        ...(result && result.activeSlug ? { activeSlug: result.activeSlug } : {}),
      };
    }

    const decisionInput = decision === 'approve'
      ? { decision: 'approve', at }
      : { decision: 'changes', note: trimmedNote };
    if (by) decisionInput.by = by;
    const written = await videoReview.writeDecision(cwd, entryId, decisionInput);
    if (!written || written.ok !== true) {
      return { ok: false, error: `run queued (${result.slug}) but the decision was not recorded: ${(written && written.error) || 'unknown error'}` };
    }
    return { ok: true, slug: result.slug, stage: result.stage, decision: written.decision };
  } finally {
    inFlight.delete(key);
  }
}

/**
 * dispatchRun — the one dispatch path for decide and rebuild-with-script: when `buildPass`, saves the
 * approved script (writeApprovedScript, `allowFinished` passed through) and applies the build-pass
 * lines (buildPassInstructions), then runs the recorded tool with `Replace entry: <id>`.
 * -> runToolJob's result | { ok: false, error }.
 */
async function dispatchRun(deps, videoReview, runToolJob, {
  cwd, entryId, dispatch, review, by, buildPass, script, style, voice, savedStyle, allowFinished, ignoreActiveSlug,
}) {
  let extra = dispatch.extraInstructions;
  let savedStyleRel = null;
  if (buildPass && typeof savedStyle === 'string' && savedStyle) {
    const videoStyles = deps.videoStyles || defaultVideoStyles();
    if (!videoStyles) return { ok: false, error: 'saved video styles are unavailable' };
    const styles = await videoStyles.listStyles(cwd);
    if (!Array.isArray(styles) || !styles.some((s) => s && s.id === savedStyle)) {
      return { ok: false, error: `saved style ${savedStyle} not found` };
    }
    savedStyleRel = `session-manager-operations/project-pages/videos/_styles/${savedStyle}.json`;
  }
  if (buildPass && (typeof script === 'string' || typeof style === 'string' || typeof voice === 'string' || savedStyleRel)) {
    let scriptRel = null;
    if (typeof script === 'string') {
      const opts = by ? { by } : {};
      if (allowFinished) opts.allowFinished = true;
      const saved = await videoReview.writeApprovedScript(cwd, entryId, script, opts);
      if (!saved || saved.ok !== true) return { ok: false, error: (saved && saved.error) || 'script not saved' };
      scriptRel = saved.rel;
    }
    extra = buildPassInstructions(extra, { style, voice, scriptRel, savedStyleRel });
  }
  return runToolJob(deps, {
    cwd,
    macroId: dispatch.macroId,
    epicId: dispatch.epicId,
    inputValues: dispatch.inputValues && typeof dispatch.inputValues === 'object' ? dispatch.inputValues : {},
    extraInstructions: replaceEntryInstructions(extra, entryId),
    review,
    ...(ignoreActiveSlug ? { ignoreActiveSlug } : {}),
  });
}

/**
 * rebuildWithScript(deps, { cwd, entryId, script, style, voice, savedStyle }) — 'Edit script & rebuild'
 * for a finished entry (videos/<id>/meta.json + review/dispatch.json): saves the owner's script
 * (by human, allowFinished) and dispatches the final run in place, then records the rebuild
 * as the owner's approval (writeRebuildApproval, same `at`).
 */
async function rebuildWithScript(deps, { cwd, entryId, script, style, voice, savedStyle }) {
  const videoReview = deps.videoReview || defaultVideoReview();
  const runToolJob = deps.runToolJob || defaultRunToolJob();
  const key = `${cwd}\0${entryId}`;
  if (inFlight.has(key)) return { ok: false, error: IN_FLIGHT_ERROR };
  inFlight.add(key);
  try {
    if (!hasSavedVideo(cwd, entryId)) {
      return { ok: false, error: `entry ${entryId} is not a finished video` };
    }
    const rev = await videoReview.readReview(cwd, entryId);
    const dispatch = rev && rev.dispatch;
    if (!dispatch || typeof dispatch.macroId !== 'string' || !dispatch.macroId) {
      return { ok: false, error: `entry ${entryId} has no recorded tool run` };
    }
    const parsed = videoReview.parseApprovedScript(script);
    if (!parsed || !parsed.ok) return { ok: false, error: (parsed && parsed.error) || 'invalid script' };
    if (!epicIsActive(deps.readActiveIndex, cwd, dispatch.epicId)) return { ok: false, error: INACTIVE_ERROR };
    const at = formatLocalAt(deps.now ? deps.now() : new Date());
    const by = { via: 'human' };
    const result = await dispatchRun(deps, videoReview, runToolJob, {
      cwd, entryId, dispatch, review: { decision: 'approved', at }, by,
      buildPass: true, script, style, voice, savedStyle, allowFinished: true,
    });
    if (!result || result.ok !== true) return { ok: false, error: (result && result.error) || 'dispatch failed' };
    let written;
    try {
      written = await videoReview.writeRebuildApproval(cwd, entryId, { at, by });
    } catch (e) {
      written = { ok: false, error: e?.message ?? String(e) };
    }
    if (!written || written.ok !== true) {
      return { ok: false, error: `run queued (${result.slug}) but the decision was not recorded: ${(written && written.error) || 'unknown error'}` };
    }
    return { ok: true, slug: result.slug, stage: result.stage };
  } finally {
    inFlight.delete(key);
  }
}

/** retry(deps, { cwd, entryId }) — `cwd` already validated. Writes no decision. */
async function retry(deps, { cwd, entryId }) {
  const videoReview = deps.videoReview || defaultVideoReview();
  const runToolJob = deps.runToolJob || defaultRunToolJob();
  const key = `${cwd}\0${entryId}`;
  if (inFlight.has(key)) return { ok: false, error: IN_FLIGHT_ERROR };
  inFlight.add(key);
  try {
    const rev = await videoReview.readReview(cwd, entryId);
    const job = rev ? jobOf(await jobsFor(deps, cwd, [rev]), rev) : null;
    if (!retryable(rev, job)) return { ok: false, error: NOT_RETRYABLE_ERROR };
    const dispatch = rev.dispatch;
    if (typeof dispatch.macroId !== 'string' || !dispatch.macroId) return { ok: false, error: NOT_RETRYABLE_ERROR };
    const oldSlug = dispatch.slug;

    const result = await runToolJob(deps, {
      cwd,
      macroId: dispatch.macroId,
      epicId: dispatch.epicId,
      inputValues: dispatch.inputValues && typeof dispatch.inputValues === 'object' ? dispatch.inputValues : {},
      extraInstructions: replaceEntryInstructions(dispatch.extraInstructions, entryId),
      review: { decision: 'approved', at: rev.decision.at },
    });
    if (result && result.ok === true && typeof deps.archivePrd === 'function' && oldSlug && oldSlug !== result.slug) {
      try { await deps.archivePrd(oldSlug, cwd); } catch { /* best effort */ }
    }
    return result;
  } finally {
    inFlight.delete(key);
  }
}

/** deps captured by registerVideoReviewIpc, for autoApproveScripted. */
let registeredDeps = null;

/**
 * autoApproveScripted(cwd, entryId, { caller, epicId }) -> { ok: true, stage: 'final', slug } | { ok: false, error }.
 * A scripted press's auto-approval: the drafted material text is the approved script when it parses
 * as video-script/v1 (else the material is approved verbatim, no script.json). Same lock, refusals
 * and dispatch as a human approve (decide()), recorded as by { via: 'script', caller }.
 * `epicId` runs the final build in that active Epic instead of the recorded one.
 */
async function autoApproveScripted(cwd, entryId, { caller, epicId } = {}) {
  const deps = registeredDeps;
  if (!deps) return { ok: false, error: 'video review IPC is not registered' };
  const videoReview = deps.videoReview || defaultVideoReview();
  const rev = await videoReview.readReview(cwd, entryId);
  if (!rev || !rev.material) return { ok: false, error: `entry ${entryId} has no drafted material` };
  const text = typeof rev.material.text === 'string' ? rev.material.text : '';
  const parsed = videoReview.parseApprovedScript(text);
  const by = caller === undefined ? { via: 'script' } : { via: 'script', caller };
  const result = await decide(deps, {
    cwd, entryId, decision: 'approve', by, ignoreOwnReviewRow: true, epicId,
    script: parsed && parsed.ok ? text : undefined,
  });
  if (!result || result.ok !== true) return result;
  return { ok: true, stage: result.stage || 'final', slug: result.slug };
}

/**
 * The review list + job state the review-list channel returns (also the video.reviews agent op).
 * Superseded entries are left out, and so is a cancelled one without a saved video. A cancelled entry
 * with one stays: the Video page finds a video's tool, script and Regenerate target only here.
 */
async function listReviews(deps, cwd) {
  const videoReview = deps.videoReview || defaultVideoReview();
  const reviews = await videoReview.listReviews(cwd);
  const list = (Array.isArray(reviews) ? reviews : [])
    .filter((r) => r.status !== 'superseded' && (r.status !== 'cancelled' || hasSavedVideo(cwd, r.entryId)));
  const jobs = await jobsFor(deps, cwd, list);
  const autoIds = await require('./scriptedApprovalRetry.cjs').autoApprovingIds(cwd, list, deps);
  return list.map((r) => {
    const job = jobOf(jobs, r);
    return { ...r, job, canRetry: retryable(r, job), autoApproves: autoIds.has(r.entryId) };
  });
}

/** deps the IPC was registered with (agent ops reuse them); null before registration. */
function getRegisteredDeps() {
  return registeredDeps;
}

function registerVideoReviewIpc(ipcMain, deps = {}) {
  registeredDeps = deps;
  ipcMain.handle('project-videos:review-list', async (_event, rawPayload) => {
    const payload = deps.schemas.projectVideosReviewList.parse(rawPayload);
    const cwd = deps.validatePath(payload.cwd);
    return listReviews(deps, cwd);
  });

  ipcMain.handle('project-videos:review-decide', async (_event, rawPayload) => {
    const payload = deps.schemas.projectVideosReviewDecide.parse(rawPayload);
    const cwd = deps.validatePath(payload.cwd);
    return decide(deps, {
      cwd,
      entryId: payload.entryId,
      decision: payload.decision,
      note: payload.note,
      script: payload.script,
      style: payload.style,
      voice: payload.voice,
      savedStyle: payload.savedStyle,
    });
  });

  ipcMain.handle('project-videos:rebuild-with-script', async (_event, rawPayload) => {
    const payload = deps.schemas.projectVideosRebuildWithScript.parse(rawPayload);
    const cwd = deps.validatePath(payload.cwd);
    return rebuildWithScript(deps, {
      cwd, entryId: payload.entryId, script: payload.script,
      style: payload.style, voice: payload.voice, savedStyle: payload.savedStyle,
    });
  });

  ipcMain.handle('project-videos:review-retry', async (_event, rawPayload) => {
    const payload = deps.schemas.projectVideosReviewRetry.parse(rawPayload);
    const cwd = deps.validatePath(payload.cwd);
    return retry(deps, { cwd, entryId: payload.entryId });
  });
}

module.exports = {
  registerVideoReviewIpc, autoApproveScripted, listReviews, decide, retry, rebuildWithScript, getRegisteredDeps, formatLocalAt, replaceEntryInstructions, buildPassInstructions, retryable,
  INACTIVE_ERROR, NOT_RETRYABLE_ERROR,
};
