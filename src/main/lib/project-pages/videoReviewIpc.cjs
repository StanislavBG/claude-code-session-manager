'use strict';

/**
 * videoReviewIpc.cjs — IPC handlers `project-videos:review-list`,
 * `project-videos:review-decide`, `project-videos:rebuild-with-script` and `project-videos:review-retry`: the human
 * review step of a project Video tool entry or a built-in Demo Video entry
 * (dispatch.macroId 'builtin-demo-video') — decide/retry re-dispatch whatever
 * macroId dispatch.json recorded. Renderer IPC only — no admin route or MCP tool reaches a
 * decision.
 *
 * Closed sessions: a person's approve, changes, rebuild or retry on an entry whose Epic is no
 * longer active runs in a fresh session under the same entry id (activeDispatchFor): its active
 * 'rebuild:<entryId>' session, else a new one opened through the renderer's New Session path
 * (freshVideoSession.cjs), whatever the 'Scripts may run Demo Video' switch says. While that
 * session is still opening the call is refused and nothing is written or queued. Only the three
 * person IPC handlers opt in (openFresh); autoApproveScripted answers INACTIVE_ERROR, and
 * scriptedApprovalRetry.cjs opens its own session.
 *
 *   approve  — starts the tool's final run in the Epic that built the entry, or its fresh one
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
 *       optional readHistoryTail, startExternalNewSession, and videoReview / runToolJob /
 *       jobStatusesBySlug / now overrides for tests.
 */

const { hasSavedVideo } = require('./videoReview.cjs');

const NOT_RETRYABLE_ERROR = 'only an approved entry whose final run failed can be retried';
const IN_FLIGHT_ERROR = 'a decision or retry for this entry is already in progress';
const INACTIVE_ERROR = 'the session that built this entry is closed';
const STILL_OPENING_ERROR = 'a new session for this video is still opening, try again in a minute';
const NO_WINDOW_ERROR = 'the Session Manager window is not open';
const TOOL_GONE_ERROR = 'the tool that made this video no longer exists';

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

/** The recorded tool as the session opener needs it, a library tool's prompt filled in. -> { macro } | { error } (gone, cannot run, inputs) */
async function macroForSession(deps, cwd, dispatch) {
  const builtins = deps.builtins || require('../persona-macro/builtinMacros.cjs').BUILTIN_MACROS;
  const builtin = builtins.find((m) => m && m.id === dispatch.macroId);
  if (builtin) return { macro: builtin };
  const { isProjectVideoTool, renderMacroPrompt } = require('../persona-macro/macroLibrary.cjs');
  const { listLibraryMacros, projectVideoRefusal } = require('../persona-macro/macroJobIpc.cjs');
  const macros = await listLibraryMacros(deps);
  const tool = macros.find((m) => m && m.id === dispatch.macroId);
  if (!tool || tool.builtin || !isProjectVideoTool(tool, cwd)) return { error: TOOL_GONE_ERROR };
  const refusal = await projectVideoRefusal(deps, macros, cwd, dispatch.macroId);
  if (refusal) return { error: refusal };
  const filled = renderMacroPrompt(tool.prompt, tool.inputs, dispatch.inputValues);
  return filled.ok ? { macro: { ...tool, prompt: filled.prompt } } : { error: filled.error };
}

/** The Epic to run a person's click in when the recorded one is closed. -> { epicId } | { error } */
async function freshEpicId(deps, cwd, entryId, dispatch) {
  const fresh = require('./freshVideoSession.cjs');
  const { activeEpicId, proposed } = fresh.rebuildSessionsOf(cwd, entryId, deps.readActiveIndex);
  if (activeEpicId) return { epicId: activeEpicId };
  const now = Number(deps.now ? deps.now() : Date.now());
  if (proposed.some((s) => now - Date.parse(s.createdAt) < fresh.PROPOSED_MS)) return { error: STILL_OPENING_ERROR };

  const found = await macroForSession(deps, cwd, dispatch);
  if (found.error) return { error: found.error };
  const opened = await fresh.openFreshVideoSession(cwd, {
    entryId, macro: found.macro, extraInstructions: dispatch.extraInstructions,
  }, { startExternalNewSession: deps.startExternalNewSession });
  if (opened.error) return { error: opened.error };
  if (opened.waiting === 'no-window') return { error: NO_WINDOW_ERROR };
  if (opened.waiting || !epicIsActive(deps.readActiveIndex, cwd, opened.epicId)) return { error: STILL_OPENING_ERROR };
  return { epicId: opened.epicId };
}

/**
 * activeDispatchFor(deps, cwd, entryId, dispatch, openFresh) -> { dispatch, scripted? } | { error }.
 * `dispatch` names an active Epic: the recorded one, else (openFresh) a fresh one. `scripted` is the
 * script-started entry whose run record must follow to that Epic (keepScripted); it is read here
 * because after the dispatch the entry's source is no longer the script's.
 */
async function activeDispatchFor(deps, cwd, entryId, dispatch, openFresh) {
  if (epicIsActive(deps.readActiveIndex, cwd, dispatch.epicId)) return { dispatch };
  if (!openFresh) return { error: INACTIVE_ERROR };
  const { epicId, error } = await freshEpicId(deps, cwd, entryId, dispatch);
  if (error) return { error };
  let scripted = null;
  try {
    scripted = await require('./scriptedEntries.cjs').scriptedEntryOf(cwd, entryId, deps);
  } catch (e) {
    logScriptedError(deps, { cwd, entryId, epicId, error: e?.message });
  }
  return { dispatch: { ...dispatch, epicId }, scripted };
}

function logScriptedError(deps, meta) {
  require('./scriptedApprovalRetry.cjs').logError(deps, 'script-started entry not kept in the run record', meta);
}

/** After an ok dispatch in a fresh Epic: the entry stays known as script-started. Never throws. */
function keepScripted(deps, cwd, { dispatch, scripted }) {
  if (!scripted) return;
  try {
    const press = deps.videoScriptPress || require('./videoScriptPress.cjs');
    require('./scriptedApprovalRetry.cjs').moveRun(cwd, scripted, dispatch.epicId, press, deps);
  } catch (e) {
    logScriptedError(deps, { cwd, entryId: scripted.entryId, epicId: dispatch.epicId, error: e?.message });
  }
}

/** Why the picks of a build pass cannot be used, or null. Checked before any session is opened. */
async function buildPassError(deps, videoReview, cwd, { script, savedStyle }) {
  if (typeof script === 'string') {
    const parsed = videoReview.parseApprovedScript(script);
    if (!parsed || !parsed.ok) return (parsed && parsed.error) || 'invalid script';
  }
  if (typeof savedStyle === 'string' && savedStyle) {
    const videoStyles = deps.videoStyles || defaultVideoStyles();
    if (!videoStyles) return 'saved video styles are unavailable';
    const styles = await videoStyles.listStyles(cwd);
    if (!Array.isArray(styles) || !styles.some((s) => s && s.id === savedStyle)) return `saved style ${savedStyle} not found`;
  }
  return null;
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
 * `openFresh` (the person IPC only) runs a closed session's entry in a fresh one.
 */
async function decide(deps, { cwd, entryId, decision, note, script, style, voice, savedStyle, by, ignoreOwnReviewRow, epicId, openFresh }) {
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
    const recorded = rev.dispatch && epicId ? { ...rev.dispatch, epicId } : rev.dispatch;
    if (!recorded || typeof recorded.macroId !== 'string' || !recorded.macroId) {
      return { ok: false, error: `entry ${entryId} has no recorded tool run` };
    }
    const refused = decision === 'approve' ? await buildPassError(deps, videoReview, cwd, { script, savedStyle }) : null;
    if (refused) return { ok: false, error: refused };
    const target = await activeDispatchFor(deps, cwd, entryId, recorded, openFresh);
    if (target.error) return { ok: false, error: target.error };
    const { dispatch } = target;
    if (dispatch !== recorded) {
      // Opening a session takes a while: the entry may have been closed as a duplicate meanwhile.
      const status = (await videoReview.readReview(cwd, entryId))?.status;
      if (status !== 'waiting') return { ok: false, error: `entry ${entryId} is not waiting for review (${status || 'no review'})` };
    }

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
    keepScripted(deps, cwd, target);

    const decisionInput = decision === 'approve'
      ? { decision: 'approve', at }
      : { decision: 'changes', note: trimmedNote };
    if (by) decisionInput.by = by;
    const written = await videoReview.writeDecision(cwd, entryId, decisionInput);
    if (!written || written.ok !== true) {
      // `slug` tells scriptedApprovalRetry.cjs that this very call queued a run.
      return { ok: false, slug: result.slug, error: `run queued (${result.slug}) but the decision was not recorded: ${(written && written.error) || 'unknown error'}` };
    }
    return { ok: true, slug: result.slug, stage: result.stage, decision: written.decision };
  } finally {
    inFlight.delete(key);
  }
}

/**
 * dispatchRun — the one dispatch path for decide and rebuild-with-script: when `buildPass`, saves the
 * approved script (writeApprovedScript, `allowFinished` passed through) and applies the build-pass
 * lines (buildPassInstructions; the picks were checked by buildPassError), then runs the recorded tool with `Replace entry: <id>`.
 * -> runToolJob's result | { ok: false, error }.
 */
async function dispatchRun(deps, videoReview, runToolJob, {
  cwd, entryId, dispatch, review, by, buildPass, script, style, voice, savedStyle, allowFinished, ignoreActiveSlug,
}) {
  let extra = dispatch.extraInstructions;
  const savedStyleRel = buildPass && typeof savedStyle === 'string' && savedStyle
    ? `session-manager-operations/project-pages/videos/_styles/${savedStyle}.json`
    : null;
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
 * as the owner's approval (writeRebuildApproval, same `at`). `openFresh` as in decide().
 */
async function rebuildWithScript(deps, { cwd, entryId, script, style, voice, savedStyle, openFresh }) {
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
    const recorded = rev && rev.dispatch;
    if (!recorded || typeof recorded.macroId !== 'string' || !recorded.macroId) {
      return { ok: false, error: `entry ${entryId} has no recorded tool run` };
    }
    const refused = await buildPassError(deps, videoReview, cwd, { script: String(script), savedStyle });
    if (refused) return { ok: false, error: refused };
    const target = await activeDispatchFor(deps, cwd, entryId, recorded, openFresh);
    if (target.error) return { ok: false, error: target.error };
    const { dispatch } = target;
    const at = formatLocalAt(deps.now ? deps.now() : new Date());
    const by = { via: 'human' };
    const result = await dispatchRun(deps, videoReview, runToolJob, {
      cwd, entryId, dispatch, review: { decision: 'approved', at }, by,
      buildPass: true, script, style, voice, savedStyle, allowFinished: true,
    });
    if (!result || result.ok !== true) return { ok: false, error: (result && result.error) || 'dispatch failed' };
    keepScripted(deps, cwd, target);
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

/** retry(deps, { cwd, entryId, openFresh }) — `cwd` already validated. Writes no decision. `openFresh` as in decide(). */
async function retry(deps, { cwd, entryId, openFresh }) {
  const videoReview = deps.videoReview || defaultVideoReview();
  const runToolJob = deps.runToolJob || defaultRunToolJob();
  const key = `${cwd}\0${entryId}`;
  if (inFlight.has(key)) return { ok: false, error: IN_FLIGHT_ERROR };
  inFlight.add(key);
  try {
    const rev = await videoReview.readReview(cwd, entryId);
    const job = rev ? jobOf(await jobsFor(deps, cwd, [rev]), rev) : null;
    if (!retryable(rev, job)) return { ok: false, error: NOT_RETRYABLE_ERROR };
    if (typeof rev.dispatch.macroId !== 'string' || !rev.dispatch.macroId) return { ok: false, error: NOT_RETRYABLE_ERROR };
    const oldSlug = rev.dispatch.slug;
    const target = await activeDispatchFor(deps, cwd, entryId, rev.dispatch, openFresh);
    if (target.error) return { ok: false, error: target.error };
    const { dispatch } = target;

    const result = await runToolJob(deps, {
      cwd,
      macroId: dispatch.macroId,
      epicId: dispatch.epicId,
      inputValues: dispatch.inputValues && typeof dispatch.inputValues === 'object' ? dispatch.inputValues : {},
      extraInstructions: replaceEntryInstructions(dispatch.extraInstructions, entryId),
      review: { decision: 'approved', at: rev.decision.at },
    });
    if (result && result.ok === true) keepScripted(deps, cwd, target);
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
      openFresh: true,
    });
  });

  ipcMain.handle('project-videos:rebuild-with-script', async (_event, rawPayload) => {
    const payload = deps.schemas.projectVideosRebuildWithScript.parse(rawPayload);
    const cwd = deps.validatePath(payload.cwd);
    return rebuildWithScript(deps, {
      cwd, entryId: payload.entryId, script: payload.script,
      style: payload.style, voice: payload.voice, savedStyle: payload.savedStyle, openFresh: true,
    });
  });

  ipcMain.handle('project-videos:review-retry', async (_event, rawPayload) => {
    const payload = deps.schemas.projectVideosReviewRetry.parse(rawPayload);
    const cwd = deps.validatePath(payload.cwd);
    return retry(deps, { cwd, entryId: payload.entryId, openFresh: true });
  });
}

module.exports = {
  registerVideoReviewIpc, autoApproveScripted, listReviews, decide, retry, rebuildWithScript, getRegisteredDeps, formatLocalAt, replaceEntryInstructions, buildPassInstructions, retryable,
  INACTIVE_ERROR, NOT_RETRYABLE_ERROR, IN_FLIGHT_ERROR,
};
