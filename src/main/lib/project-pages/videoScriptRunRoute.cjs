/**
 * videoScriptRunRoute.cjs — a project's own script presses Demo Video.
 *
 *   POST /admin/project-home/videos/run  (body ≤ 64 KiB)
 *     { cwd, kind, target?, length?, style?, character?, voiceId?, focus?, reviewFirst?, externalRef?,
 *       caller?: { pipeline?, runId?, step?, attempt? } }
 *   curl -s -X POST "http://127.0.0.1:$(jq -r .port ~/.claude/session-manager/admin-api.json)/admin/project-home/videos/run" -H "Authorization: Bearer $(jq -r .token ~/.claude/session-manager/admin-api.json)" -H 'Content-Type: application/json' -d '{"cwd":"/abs/project","kind":"blog-post","target":"posts/hello.md","externalRef":"post:hello"}'
 *
 * Starts ONE builtin-demo-video job for the cwd through the same renderer
 * press path as POST /admin/macros/run (deps.startExternalNewSession ->
 * launchSession run 'job'), so persona, checks, review stage and the single
 * mint authority are the human press's own. Checks, in order, each refusal
 * launching nothing:
 *   1. 400 — body/cwd (resolveCwd from projectHomeAdminRoutes.cjs), or a caller
 *      failing CallerSchema (epic/scriptStartedBy.cjs). caller names the script;
 *      every press sends startedBy (+ the resolved calling chat) so the minted
 *      Epic's source says a script started it; ledger + audit record the caller;
 *   2. 403 scripts_not_allowed — the project's 'Scripts may run Demo Video'
 *      switch is off (videoScriptPress.isVideoScriptSwitchOn);
 *   3. 400 — the press choices (videoPressLines.parseScriptPress), a voiceId
 *      not in voiceLibrary.listVoices(cwd), or a bad externalRef;
 *   4. with externalRef: scriptedEntries.findScriptedByRef looks in the run
 *      record and in the Epics. An entry answers 200 { ok, existing:true,
 *      entryId, epicId }, an Epic that has no entry yet 409 already_building, a
 *      failed lookup 503 (concurrent identical calls share one launch under
 *      withExternalRefLock);
 *   5. 409 already_building — this same press is still starting: a launch with
 *      the same cwd + externalRef (or both without one) is in flight here. A
 *      launch that timed out stays in flight until its late result or its expiry.
 * Several videos may be queued at once: a Demo Video already queued or running
 * never refuses a press, the scheduler orders the jobs.
 * Every press runs the review stage (reviewStage: true — no video without a
 * script) and its prompt names 'Script format: video-script/v1'; body
 * reviewFirst is still accepted and ignored. The review-write route
 * auto-approves the draft of any script-started entry (scriptedEntries.cjs), in
 * the run record or not (projectHomeAdminRoutes.cjs).
 * Success: 200 { ok, entryId, epicId, slug, stage }, the run recorded with
 * videoScriptPress.recordScriptRun and one 'admin_video_script_run' audit
 * event. A launch failure, or a result without entryId, is 503. So is a launch
 * that times out, but its late ok result is still recorded, with late: true in
 * the audit event.
 *
 *   GET /admin/project-home/videos/status?cwd=&id=
 *
 * One Demo Video run's outcome by entry id, read-only. id must match
 * STATUS_ID_RE before any fs call; paths are built only under the resolved
 * project's session-manager-operations/project-pages/videos/<id>/. State, in
 * order: outcome.json -> 'season-complete' (reason = its text); index.html +
 * meta.json -> 'saved' (files {index, meta, mp4?, poster?}, absolute, only
 * those that exist); a superseded decision -> 'failed' (reason names the
 * replacing entry, also in supersededBy); a cancelled decision -> 'failed'
 * ('The draft was cancelled'); review/material.json not yet approved
 * -> 'awaiting_review'; else the job row (macroJobStatus.jobStatusesBySlug, slug
 * of the final run once approved, else from the videoScriptPress ledger, else
 * from scriptedEntries.scriptedEntryOf) -> 'queued' | 'running' | 'failed'
 * (reason = its one-line reason; a completed row with nothing saved is
 * 'failed'). An id with neither a
 * ledger run nor an entry folder is 404 { ok:false, error:'not found' }.
 * Registered by adminRouteRegistry.cjs.
 */
'use strict';

const { readBody, sendJson } = require('../feedback-remote/localAdminHttp.cjs');
const { normalizeExternalRef } = require('../epic/externalRef.cjs');
const { parseScriptPress, pressLines } = require('./videoPressLines.cjs');
const { CallerSchema } = require('../epic/scriptStartedBy.cjs');

const fs = require('node:fs');
const path = require('node:path');
const ROUTE_PATH = '/admin/project-home/videos/run';
const STATUS_ROUTE_PATH = '/admin/project-home/videos/status';
const STATUS_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_RUN_BODY_BYTES = 64 * 1024;
const MACRO_ID = 'builtin-demo-video';
const PRESS_KEYS = ['kind', 'target', 'length', 'style', 'character', 'voiceId', 'focus', 'reviewFirst'];
const ALLOWED_KEYS = new Set(['cwd', 'externalRef', 'caller', ...PRESS_KEYS]);
const SCRIPT_FORMAT_LINE = 'Script format: video-script/v1';
const SWITCH_REASON = "the 'Scripts may run Demo Video' switch is off for this project; a human turns it on in Project Home > Video";

/** inFlightKey -> the launch's own token; one launch at a time per project + externalRef. */
const inFlight = new Map();

/** @param {string} cwd @param {string} [externalRef] */
function inFlightKey(cwd, externalRef) {
  return JSON.stringify([cwd, externalRef ?? '']);
}

function oneLine(s) {
  return String(s).replace(/[\r\n]+/g, ' ').slice(0, 300);
}

function launchError(result) {
  if (result && result.ok && !result.entryId) return 'the session started but did not report a Demo Video entry id';
  return oneLine(result?.reason === 'timeout'
    ? 'timed out waiting for the window; the job may still start, check Project Home > Video before retrying'
    : result?.error || 'launch failed');
}

/**
 * @param {{ registerRoute: Function }} adminHttp
 * @param {{ startExternalNewSession?: (p: object, opts?: { onLateResult?: (result: any) => void }) => Promise<any>,
 *   findScriptedByRef?: (cwd: string, externalRef: string, deps?: object) => Promise<any>, isTabBusy?: (id: string) => boolean,
 *   listJobRows?: () => Promise<any[]>, resolveCwd?: (c: unknown) => any, videoScriptPress?: any,
 *   listVoices?: (cwd: string) => { voices: Array<{ id: string }> }, builtinMacros?: any[],
 *   appendAuditEvent?: Function, withExternalRefLock?: Function, now?: () => number,
 *   readHistoryTail?: (cwd: string) => Promise<string>, startedByFromRequest?: Function }} [deps]
 */
function registerAdminRoute(adminHttp, deps = {}) {
  const resolveCwd = deps.resolveCwd
    || ((/** @type {any} */ c) => require('../feedback-remote/projectHomeAdminRoutes.cjs').resolveCwd(c));
  const store = () => deps.videoScriptPress || require('./videoScriptPress.cjs');
  const listVoices = deps.listVoices
    || ((/** @type {string} */ c) => require('../demo-video-kit/voiceLibrary.cjs').listVoices(c));
  const builtins = () => deps.builtinMacros || require('../persona-macro/builtinMacros.cjs').BUILTIN_MACROS;
  const audit = deps.appendAuditEvent
    || ((/** @type {string} */ k, /** @type {any} */ f) => require('../telemetry/auditLog.cjs').appendAuditEvent(k, f));
  const withLock = deps.withExternalRefLock
    || ((/** @type {any} */ k, /** @type {any} */ fn) => require('../epic/externalRefIndex.cjs').withExternalRefLock(k, fn));
  const isTabBusy = deps.isTabBusy || (() => false);
  const listJobRows = deps.listJobRows || (async () => []);
  const now = deps.now || Date.now;
  const findScriptedByRef = deps.findScriptedByRef
    || ((/** @type {string} */ c, /** @type {string} */ ref) => require('./scriptedEntries.cjs')
      .findScriptedByRef(c, ref, { videoScriptPress: store(), now }));

  adminHttp.registerRoute('POST', ROUTE_PATH, async (/** @type {any} */ req, /** @type {any} */ res) => {
    const bad = (/** @type {string} */ error) => sendJson(res, 400, { ok: false, error: oneLine(error) });

    let raw;
    try {
      raw = await readBody(req, MAX_RUN_BODY_BYTES);
    } catch (e) {
      bad(`request body rejected: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    let body;
    try { body = JSON.parse(raw || '{}'); } catch {
      bad('body is not valid JSON');
      return;
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return bad('body must be a JSON object');
    const unknown = Object.keys(body).find((k) => !ALLOWED_KEYS.has(k));
    if (unknown) return bad(`unknown field: ${unknown}`);

    let caller;
    if (body.caller !== undefined) {
      const c = CallerSchema.safeParse(body.caller);
      if (!c.success) return bad(`invalid caller: ${c.error.issues.map((i) => `${i.path.join('.') || 'caller'} ${i.message}`).join('; ')}`);
      caller = c.data;
    }

    const resolved = resolveCwd(body.cwd);
    if (!resolved || !resolved.ok) {
      sendJson(res, resolved?.status || 400, { ok: false, error: oneLine(resolved?.error || 'cwd rejected') });
      return;
    }
    const cwd = resolved.cwd;

    if (!store().isVideoScriptSwitchOn(cwd)) {
      sendJson(res, 403, { ok: false, error: 'scripts_not_allowed', reason: SWITCH_REASON });
      return;
    }

    /** @type {Record<string, unknown>} */
    const pressBody = {};
    for (const k of PRESS_KEYS) if (body[k] !== undefined) pressBody[k] = body[k];
    const parsed = parseScriptPress(pressBody);
    if (!parsed.ok) return bad(parsed.error);
    const cfg = parsed.cfg;

    if (cfg.voice) {
      let ids;
      try {
        const lib = listVoices(cwd);
        ids = new Set(((lib && lib.voices) || []).map((v) => v && v.id));
      } catch (e) {
        return bad(`could not read the voice library: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (!ids.has(cfg.voice)) return bad(`unknown voice '${cfg.voice}': not in this project's voice library (GET /admin/voices)`);
    }

    const ref = normalizeExternalRef(body.externalRef);
    if (!ref.ok) return bad(ref.error);
    const externalRef = ref.value;

    const macro = builtins().find((/** @type {any} */ m) => m && m.id === MACRO_ID);
    if (!macro) {
      sendJson(res, 503, { ok: false, error: `${MACRO_ID} is not a built-in macro in this build` });
      return;
    }

    const flightKey = inFlightKey(cwd, externalRef);
    const press = async () => {
      // Read before the lookup: a late result landing while the lookup reads
      // clears inFlight, and the lookup may already have missed its record.
      const wasInFlight = inFlight.has(flightKey);
      if (externalRef !== undefined) {
        let hit;
        try {
          hit = await findScriptedByRef(cwd, externalRef);
        } catch (e) {
          sendJson(res, 503, { ok: false, error: oneLine(`could not look up externalRef: ${e instanceof Error ? e.message : String(e)}`) });
          return;
        }
        const found = hit?.entry;
        if (found) {
          sendJson(res, 200, {
            ok: true, existing: true, entryId: found.entryId, epicId: found.epicId,
            slug: found.slug, alreadyRunning: !!isTabBusy(found.epicId), externalRef,
          });
          return;
        }
        if (hit?.pendingEpicId) {
          sendJson(res, 409, { ok: false, error: 'already_building', activeSlug: null });
          return;
        }
      }
      if (wasInFlight || inFlight.has(flightKey)) {
        sendJson(res, 409, { ok: false, error: 'already_building', activeSlug: null });
        return;
      }
      // Claimed before any await, so two presses at once cannot both pass.
      const token = {};
      const clearInFlight = () => { if (inFlight.get(flightKey) === token) inFlight.delete(flightKey); };
      inFlight.set(flightKey, token);

      const startedByFn = deps.startedByFromRequest
        || ((/** @type {any} */ a, /** @type {any} */ d) => require('../epic/scriptStartedBy.cjs').startedByFromRequest(a, d));
      let startedBy;
      try {
        startedBy = await startedByFn({ route: ROUTE_PATH, caller, socket: req.socket }, deps);
      } catch (e) {
        clearInFlight();
        throw e;
      }
      const payload = {
        cwd,
        agentName: macro.agentName,
        tag: macro.tag,
        title: macro.label,
        prompt: `${macro.prompt}\n\nAdditional instructions: ${[...pressLines(cfg), SCRIPT_FORMAT_LINE].join('\n')}`,
        macroId: MACRO_ID,
        via: 'script',
        startedBy,
        reviewStage: true,
        ...(externalRef !== undefined ? { externalRef } : {}),
      };

      /** Records and audits a usable launch result; null when it is not one. */
      const recordRun = (/** @type {any} */ result, { late = false } = {}) => {
        if (!result || !result.ok || typeof result.entryId !== 'string' || !result.entryId || !result.epicId) return null;
        const slug = typeof result.slug === 'string' && result.slug ? result.slug : null;
        const stage = result.stage ?? null;
        let recorded = true;
        try {
          store().recordScriptRun(cwd, {
            entryId: result.entryId,
            epicId: result.epicId,
            slug: slug || result.entryId,
            kind: cfg.kind,
            at: new Date(now()).toISOString(),
            ...(externalRef !== undefined ? { externalRef } : {}),
            ...(caller ? { caller } : {}),
            ...(startedBy.fromEpicId ? { fromEpicId: startedBy.fromEpicId } : {}),
          });
        } catch (e) {
          recorded = false;
          console.warn('[videoScriptRunRoute] could not record the scripted run:', e instanceof Error ? e.message : e);
        }
        try {
          audit('admin_video_script_run', {
            route: ROUTE_PATH, cwd, macroId: MACRO_ID, kind: cfg.kind,
            entryId: result.entryId, epicId: result.epicId, slug, stage,
            ...(externalRef !== undefined ? { externalRef } : {}),
            ...(caller ? { caller } : {}),
            ...(startedBy.fromEpicId ? { fromEpicId: startedBy.fromEpicId } : {}),
            ...(late ? { late: true } : {}),
          });
        } catch { /* audit is best-effort */ }
        return { slug, stage, recorded };
      };

      let lateSettled = false;
      const onLateResult = (/** @type {any} */ lateResult) => {
        lateSettled = true;
        try { recordRun(lateResult, { late: true }); } finally { clearInFlight(); }
      };
      let result;
      try {
        result = await deps.startExternalNewSession?.(payload, { onLateResult });
      } catch (e) {
        result = { ok: false, reason: 'launch-failed', error: e instanceof Error ? e.message : 'launch failed' };
      }
      // A timed-out launch may still start: onLateResult frees the key.
      if (result?.reason !== 'timeout' || lateSettled) clearInFlight();
      const run = recordRun(result);
      if (!run) {
        sendJson(res, 503, { ok: false, error: launchError(result) });
        return;
      }
      sendJson(res, 200, {
        ok: true, entryId: result.entryId, epicId: result.epicId, slug: run.slug, stage: run.stage,
        ...(run.recorded ? {} : { runRecorded: false }),
      });
    };

    if (externalRef !== undefined) await withLock({ cwd, externalRef }, press);
    else await press();
  });

  adminHttp.registerRoute('GET', STATUS_ROUTE_PATH, async (/** @type {any} */ _req, /** @type {any} */ res, /** @type {any} */ query) => {
    const q = query instanceof URLSearchParams ? query : new URLSearchParams();
    const id = q.get('id') || '';
    if (!STATUS_ID_RE.test(id)) {
      sendJson(res, 400, { ok: false, error: 'id must match /^[a-z0-9][a-z0-9-]{0,63}$/' });
      return;
    }
    const resolved = resolveCwd(q.get('cwd'));
    if (!resolved || !resolved.ok) {
      sendJson(res, resolved?.status || 400, { ok: false, error: oneLine(resolved?.error || 'cwd rejected') });
      return;
    }
    const cwd = resolved.cwd;
    let status;
    try {
      status = await readRunStatus(cwd, id, {
        findScriptRun: (/** @type {string} */ c, /** @type {any} */ qq) => store().findScriptRun(c, qq),
        listJobRows,
        readHistoryTail: deps.readHistoryTail,
      });
    } catch (e) {
      sendJson(res, 503, { ok: false, error: oneLine(`could not read the run: ${e instanceof Error ? e.message : String(e)}`) });
      return;
    }
    if (!status) {
      sendJson(res, 404, { ok: false, error: 'not found' });
      return;
    }
    sendJson(res, 200, { ok: true, ...status });
  });
}

/** @param {string} p */
function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

/** @param {string} p */
function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

/** outcome.json's text, or null when absent/invalid. @param {string} file @param {string} id */
function outcomeText(file, id) {
  let rec;
  try { rec = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return null;
  if (rec.id !== undefined && rec.id !== id) return null;
  if (rec.outcome !== 'season-complete' || typeof rec.text !== 'string' || !rec.text.trim()) return null;
  return oneLine(rec.text.trim());
}

/**
 * One run's status, or null when the id has no ledger run and no entry folder.
 * An entry the ledger missed takes its epicId and slug from scriptedEntryOf.
 * Read-only. `id` must already match STATUS_ID_RE.
 * @param {string} cwd
 * @param {string} id
 * @param {{ findScriptRun: (cwd: string, q: object) => any, listJobRows: () => Promise<any[]>,
 *   readHistoryTail?: (cwd: string) => Promise<string> }} io
 */
async function readRunStatus(cwd, id, io) {
  if (!STATUS_ID_RE.test(id)) throw new Error('bad entry id');
  const { opsPath } = require('../opsOwnership.cjs');
  const dir = opsPath(cwd, 'project-pages', 'videos', id);
  const recorded = io.findScriptRun(cwd, { entryId: id });
  const hasDir = isDir(dir);
  if (!recorded && !hasDir) return null;
  const run = recorded || await require('./scriptedEntries.cjs').scriptedEntryOf(cwd, id);
  const slug = run && typeof run.slug === 'string' && run.slug ? run.slug : null;
  const base = { entryId: id, epicId: (run && run.epicId) || null, slug };

  const outcome = path.join(dir, 'outcome.json');
  if (isFile(outcome)) {
    const text = outcomeText(outcome, id);
    if (text) return { ...base, state: 'season-complete', reason: text, files: null };
  }

  const index = path.join(dir, 'index.html');
  const meta = path.join(dir, 'meta.json');
  if (isFile(index) && isFile(meta)) {
    /** @type {Record<string, string>} */
    const files = { index, meta };
    const mp4 = path.join(dir, 'video.mp4');
    const poster = path.join(dir, 'poster.png');
    if (isFile(mp4)) files.mp4 = mp4;
    if (isFile(poster)) files.poster = poster;
    return { ...base, state: 'saved', reason: null, files };
  }

  const review = hasDir ? await require('./videoReview.cjs').readReview(cwd, id) : null;
  if (review?.status === 'superseded') {
    const supersededBy = review.decision.supersededBy;
    return { ...base, state: 'failed', reason: `Replaced by ${supersededBy}, another entry for the same video`, supersededBy, files: null };
  }
  if (review?.status === 'cancelled') {
    return { ...base, state: 'failed', reason: 'The draft was cancelled', files: null };
  }

  let jobSlug = slug;
  if (isFile(path.join(dir, 'review', 'material.json'))) {
    const finalSlug = review && review.status === 'approved' && review.dispatch && review.dispatch.stage === 'final'
      ? review.dispatch.slug : null;
    if (!finalSlug) return { ...base, state: 'awaiting_review', reason: null, files: null };
    jobSlug = finalSlug;
  }

  if (!jobSlug) return { ...base, state: 'queued', reason: 'no job row for this entry (not a scripted run)', files: null };
  const { jobStatusesBySlug } = require('../persona-macro/macroJobStatus.cjs');
  const byslug = await jobStatusesBySlug({ cwd, slugs: [jobSlug] }, {
    loadJobs: io.listJobRows,
    ...(io.readHistoryTail ? { readHistoryTail: io.readHistoryTail } : {}),
  });
  const row = byslug[jobSlug];
  if (!row) return { ...base, state: 'queued', reason: null, files: null };
  if (row.state === 'running') return { ...base, state: 'running', reason: null, files: null };
  if (row.state === 'failed') return { ...base, state: 'failed', reason: row.reason || `Ended as ${row.status}`, files: null };
  if (row.state === 'done') return { ...base, state: 'failed', reason: 'The job completed without saving the video', files: null };
  return { ...base, state: 'queued', reason: null, files: null };
}

module.exports = { registerAdminRoute, readRunStatus, ROUTE_PATH, STATUS_ROUTE_PATH, STATUS_ID_RE, MAX_RUN_BODY_BYTES };
