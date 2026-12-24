'use strict';

/**
 * desktopSettings.cjs — the owner's desktop-control (FreeFall) choices.
 *
 * Storage: ~/.claude/session-manager/desktop.json (machine-global, outside the
 * operations root, like voice.json). Re-read on every call — never cached — so
 * a flip on disk takes effect on the next request. A missing or malformed
 * file reads as DEFAULTS (desktop control off).
 *
 * Audit: appendDesktopAudit(entry) appends one JSON line to
 * ~/.claude/session-manager/desktop-audit.jsonl, rolling at 1 MB to
 * desktop-audit.1.jsonl. Never throws.
 *
 * Every function takes an optional `home` (tests); default os.homedir().
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { z } = require('zod');
const { writeJsonAtomicSync, readJsonOrSync } = require('../util/atomicFs.cjs');

const MODES = ['dry-run', 'guide', 'background', 'drive'];
const DEFAULTS = Object.freeze({ enabled: false, provider: 'ollama:qwen3-vl:4b-instruct', defaultMode: 'dry-run', hostedConsent: false });
const AUDIT_ROLL_BYTES = 1024 * 1024;

const SettingsSchema = z.object({
  enabled: z.boolean(),
  provider: z.string().min(1).max(100),
  defaultMode: z.enum(MODES),
  hostedConsent: z.boolean(),
}).strict();
const PatchSchema = SettingsSchema.partial().strict();
/** Keys older versions wrote into desktop.json: ignored on read, dropped by the next write. */
const LEGACY_KEYS = ['macPrefsWrittenAt'];

function dirOf(home) { return path.join(home || os.homedir(), '.claude', 'session-manager'); }
function settingsPath(home) { return path.join(dirOf(home), 'desktop.json'); }
function auditPath(home) { return path.join(dirOf(home), 'desktop-audit.jsonl'); }

/** -> the stored settings, or DEFAULTS when missing/malformed. */
function readDesktopSettings(home) {
  const raw = readJsonOrSync(settingsPath(home), null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULTS };
  const merged = { ...DEFAULTS, ...raw };
  for (const k of LEGACY_KEYS) delete merged[k];
  const r = SettingsSchema.safeParse(merged);
  return r.success ? r.data : { ...DEFAULTS };
}

/** Merge `patch` over the current settings and write atomically. -> {ok, settings} | {ok:false, reason, detail}. */
function writeDesktopSettings(patch, home) {
  const p = PatchSchema.safeParse(patch);
  if (!p.success) return { ok: false, reason: 'invalid-input', detail: p.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ') };
  const next = SettingsSchema.parse({ ...readDesktopSettings(home), ...p.data });
  try {
    fs.mkdirSync(dirOf(home), { recursive: true });
    writeJsonAtomicSync(settingsPath(home), next);
  } catch (e) {
    return { ok: false, reason: 'write-failed', detail: e && e.message };
  }
  return { ok: true, settings: next };
}

/**
 * The ONE settings-apply path (desktop:set-settings IPC and desktop.set_settings op), same on every
 * platform: write desktop.json. -> { ok, settings, restartNeeded: false } | { ok:false, reason }.
 */
async function applyDesktopSettings(patch, opts = {}) {
  const w = writeDesktopSettings(patch, opts.home);
  if (!w.ok) return w;
  // Turning desktop control off stops every kernel process, on every platform.
  if (patch.enabled === false) {
    const stopAll = opts.stopAll || (() => require('./desktopAdminRoutes.cjs').getDesktopRuntime().stopAll());
    try { await stopAll(); } catch { /* still ok */ }
  }
  return { ok: true, settings: w.settings, restartNeeded: false };
}

function appendDesktopAudit(entry, home) {
  try {
    const file = auditPath(home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      if (fs.statSync(file).size >= AUDIT_ROLL_BYTES) fs.renameSync(file, path.join(path.dirname(file), 'desktop-audit.1.jsonl'));
    } catch { /* no file yet */ }
    fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
  } catch { /* never throws */ }
}

module.exports = {
  readDesktopSettings, writeDesktopSettings, appendDesktopAudit, applyDesktopSettings,
  settingsPath, auditPath, SettingsSchema, DEFAULTS, MODES, AUDIT_ROLL_BYTES,
};
