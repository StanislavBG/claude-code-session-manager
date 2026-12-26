'use strict';

/**
 * desktopContract.cjs — the ONE run-task contract shared by /admin/desktop/run-task
 * (desktopAdminRoutes.cjs) and desktop:run-task IPC (desktopIpc.cjs), so the two
 * entry points cannot drift: schema, issue text, audit line, not-installed rule.
 */

const { z } = require('zod');
const { MODES } = require('./desktopSettings.cjs');

/** Longest time limit for a non-drive task, and for a supervised drive task. */
const TASK_MAX_SECONDS = 300;
const DRIVE_MAX_SECONDS = 900;

const RunTaskSchema = z.object({
  text: z.string().min(1).max(500),
  mode: z.enum(MODES),
  app: z.string().max(80).nullable().optional(),
  seconds: z.number().int().min(5).max(DRIVE_MAX_SECONDS).optional(),
}).strict().superRefine((v, ctx) => {
  if (v.mode !== 'drive' && typeof v.seconds === 'number' && v.seconds > TASK_MAX_SECONDS) {
    ctx.addIssue({ code: 'custom', path: ['seconds'], message: `must be at most ${TASK_MAX_SECONDS} unless mode is drive` });
  }
});

/** Zod error -> "path: message; ..." */
function issueText(err) {
  return err.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
}

/**
 * Audit line from the RAW, unparsed body (so refused invalid bodies audit the same
 * on both paths). The task text is never logged, only its length.
 */
function buildAuditEntry({ body, outcome = 'refused', origin, ts }) {
  const line = { ts, textLength: 0, mode: null, app: null, outcome, origin };
  if (body && typeof body === 'object') {
    if (typeof body.text === 'string') line.textLength = body.text.length;
    if (typeof body.mode === 'string') line.mode = body.mode.slice(0, 20);
    if (typeof body.app === 'string') line.app = body.app.slice(0, 80);
  }
  return line;
}

/** Outcome string for a runtime.runTask() result. */
function outcomeOf(r) {
  return r && r.ok ? (r.outcome || 'done') : (r && (r.outcome || r.reason)) || 'error';
}

const NOT_INSTALLED = { ok: false, reason: 'not-installed' };

/**
 * Not-installed pre-check; never downloads. Returns NOT_INSTALLED or null (go on).
 * A refused Mac (freefallPin.macRefusal) answers its own reason without probing the install.
 * o: { isInstalled, platform?, arch?, osRelease?, readPin? } (defaults: this host, the lock file)
 */
async function notInstalledCheck({ isInstalled, platform = process.platform, arch = process.arch, osRelease, readPin } = {}) {
  const refused = require('./freefallPin.cjs').macRefusalFromLock({ platform, arch, osRelease, readPin });
  if (refused) return { ok: false, reason: refused };
  let installed = false;
  try {
    const r = await isInstalled();
    installed = !!(r && r.installed === true);
  } catch { installed = false; }
  if (installed) return null;
  return NOT_INSTALLED;
}

/** Default isInstalled for an entry point's deps: fakes (injected runtime) skip the check. */
function defaultIsInstalled(deps) {
  if (deps.isInstalled) return deps.isInstalled;
  if (deps.runtime) return () => ({ installed: true });
  return () => require('./freefallInstall.cjs').isInstalled();
}

/** `{ pinnedTag }` from the FreeFall lock, or `{}` when it is unreadable — never throws.
 *  Shared by GET /admin/desktop/status and the desktop:status IPC. */
function pinnedTagOf(readPin = () => require('./freefallPin.cjs').readPin()) {
  try {
    const tag = readPin().tag;
    return tag ? { pinnedTag: tag } : {};
  } catch {
    return {};
  }
}

const REFUSAL_TEXT = Object.freeze(Object.fromEntries(Object.entries(require('./desktopRefusals.json')).filter(([k]) => k !== '_unknown')));
const UNKNOWN_TEXT = require('./desktopRefusals.json')._unknown;

/** Plain sentence for a refusal code; an unknown code gets a generic sentence, never the raw code. */
function refusalText(code, detail) {
  const known = typeof code === 'string' && Object.prototype.hasOwnProperty.call(REFUSAL_TEXT, code);
  if (!known) return UNKNOWN_TEXT;
  // kernel-failed speaks the kernel's last line: home -> '~', one line, <=240 chars, a cut marked with '…'.
  if (code === 'kernel-failed' && typeof detail === 'string') {
    const home = require('os').homedir();
    let d = detail;
    if (home) d = d.split(home).join('~');
    d = d.replace(/\s+/g, ' ').trim();
    if (d.length > 240) d = `${d.slice(0, 239).trim()}…`;
    if (d) return `${REFUSAL_TEXT[code].replace(/\.$/, '')}: ${d}${/[.…]$/.test(d) ? '' : '.'}`;
  }
  return REFUSAL_TEXT[code];
}

/** Copy of a reply with message: refusalText(reason) added when it carries a reason. */
function withMessage(r) {
  if (!r || typeof r !== 'object' || typeof r.reason !== 'string' || !r.reason) return r;
  return { ...r, message: refusalText(r.reason, r.detail) };
}

module.exports = { TASK_MAX_SECONDS, DRIVE_MAX_SECONDS, REFUSAL_TEXT, refusalText, withMessage, pinnedTagOf, RunTaskSchema, issueText, buildAuditEntry, outcomeOf, notInstalledCheck, defaultIsInstalled, NOT_INSTALLED };
