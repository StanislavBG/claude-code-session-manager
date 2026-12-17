'use strict';
/**
 * epicMarkCompletedRoute.cjs — an agent closes its OWN session, exactly like the
 * human pressing 'Mark completed' (owner decision 2026-12-17).
 *
 *   POST /admin/epic/mark-completed  { originClaudeSessionId, originProjectRoot? }
 *     400 invalid_request   — bad body.
 *     404 epic_not_found    — the session resolves to no Epic (jobs, Tasks).
 *     409 already_completed — the Epic is already completed.
 *     409 not_active        — any other status than 'active'.
 *     503 app_window_unavailable — no live renderer window to run the flow.
 *     202 { ok, epicId, cwd, scheduled: true } — handed to the renderer, which
 *       owns the markCompleted flow (merge, archive, PTY/chat kill). Main never
 *       writes Epic status itself. One epic_complete_requested audit row.
 */

const { z } = require('zod');
const { readBody, sendJson } = require('../feedback-remote/localAdminHttp.cjs');

const MAX_BODY_BYTES = 16 * 1024;
const bodySchema = z.object({
  originClaudeSessionId: z.string().min(1).max(128),
  originProjectRoot: z.string().min(1).max(4096).optional(),
}).strict();

/** Status of epicId in cwd's active index, or null. */
function defaultReadEpicStatus(/** @type {string} */ cwd, /** @type {string} */ epicId) {
  const { readActiveIndex } = require('./epicMint.cjs');
  const { sessions } = readActiveIndex(cwd);
  const row = sessions && sessions[epicId];
  if (row) return row.status ?? null;
  for (const s of Object.values(sessions || {})) {
    if (s && /** @type {any} */ (s).id === epicId) return /** @type {any} */ (s).status ?? null;
  }
  return null;
}

/**
 * @param {{ registerRoute: Function }} adminHttp
 * @param {{ resolveProjectContext?: Function, readEpicStatus?: Function,
 *   appendAuditEvent?: Function, onMarkCompletedRequested?: Function }} [deps]
 */
function registerEpicMarkCompletedRoute(adminHttp, deps = {}) {
  const resolveContext = deps.resolveProjectContext
    || ((/** @type {any} */ o) => require('../projectRootResolve.cjs').resolveProjectContext(o));
  const readStatus = deps.readEpicStatus || defaultReadEpicStatus;
  const audit = deps.appendAuditEvent
    || ((/** @type {string} */ k, /** @type {any} */ f) => require('../telemetry/auditLog.cjs').appendAuditEvent(k, f));
  const onRequested = deps.onMarkCompletedRequested || (() => false);

  adminHttp.registerRoute('POST', '/admin/epic/mark-completed', async (/** @type {any} */ req, /** @type {any} */ res) => {
    const bad = (/** @type {any} */ details) => sendJson(res, 400, { ok: false, error: 'invalid_request', details });
    let raw;
    try { raw = await readBody(req, MAX_BODY_BYTES); } catch (e) {
      bad(e instanceof Error ? e.message : String(e));
      return;
    }
    let json;
    try { json = JSON.parse(raw || '{}'); } catch { bad('body is not valid JSON'); return; }
    const parsed = bodySchema.safeParse(json);
    if (!parsed.success) { bad(parsed.error.issues); return; }
    const { originClaudeSessionId, originProjectRoot } = parsed.data;

    /** @type {any} */
    let ctx = null;
    try { ctx = resolveContext({ originClaudeSessionId, originProjectRoot }); } catch { ctx = null; }
    const epicId = ctx && ctx.epicId;
    const cwd = ctx && (ctx.epicCwd || ctx.cwd);
    if (!epicId || !cwd) {
      sendJson(res, 404, { ok: false, error: 'epic_not_found', reason: 'the calling session is not an Epic session' });
      return;
    }
    let status = null;
    try { status = readStatus(cwd, epicId); } catch { status = null; }
    if (status === 'completed') {
      sendJson(res, 409, { ok: false, error: 'already_completed', epicId, status });
      return;
    }
    if (status !== 'active') {
      sendJson(res, 409, { ok: false, error: 'not_active', epicId, status });
      return;
    }
    let alive = false;
    try { alive = onRequested({ cwd, epicId, claudeSessionId: originClaudeSessionId }) !== false; } catch { alive = false; }
    if (!alive) {
      sendJson(res, 503, { ok: false, error: 'app_window_unavailable' });
      return;
    }
    try { audit('epic_complete_requested', { cwd, epicId, claudeSessionId: originClaudeSessionId }); } catch { /* audit is best-effort */ }
    sendJson(res, 202, { ok: true, epicId, cwd, scheduled: true });
  });
}

module.exports = { registerEpicMarkCompletedRoute };
