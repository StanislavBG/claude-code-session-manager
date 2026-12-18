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

function dirOf(home) { return path.join(home || os.homedir(), '.claude', 'session-manager'); }
function settingsPath(home) { return path.join(dirOf(home), 'desktop.json'); }
function auditPath(home) { return path.join(dirOf(home), 'desktop-audit.jsonl'); }

/** -> the stored settings, or DEFAULTS when missing/malformed. */
function readDesktopSettings(home) {
  const raw = readJsonOrSync(settingsPath(home), null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULTS };
  const r = SettingsSchema.safeParse({ ...DEFAULTS, ...raw });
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

// Freefall BrainLaunch providers at v0.3.0 (app/Sources/FreefallCore/BrainLaunch.swift).
const MAC_PROVIDERS = ['OpenRouter', 'OpenAI', 'Anthropic', 'Gemini', 'DeepSeek', 'Local', 'ChatGPT plan', 'Demo'];
const LOCAL_MAC_PROVIDERS = ['Local'];
const HOSTED_VENDOR_NAMES = { openrouter: 'OpenRouter', openai: 'OpenAI', anthropic: 'Anthropic', gemini: 'Gemini', deepseek: 'DeepSeek' };
const MAC_DOMAIN = 'ai.freefall.app';
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

let macPrefsWrittenAt = null; // ms of the last prefs write made while Freefall.app was running
function getMacPrefsWrittenAt() { return macPrefsWrittenAt; }
function clearMacPrefsWrittenAt() { macPrefsWrittenAt = null; }

/** SM provider -> { provider, model } | { skip: reason } | { error: reason }. */
function macPrefsFor(settings) {
  const raw = String(settings.provider || '');
  const i = raw.indexOf(':');
  const vendor = (i < 0 ? raw : raw.slice(0, i)).toLowerCase();
  const model = i < 0 ? '' : raw.slice(i + 1);
  if (model && (model.startsWith('-') || CONTROL_RE.test(model))) return { error: 'invalid-model' };
  if (vendor === 'ollama') return model ? { provider: 'Local', model } : { error: 'invalid-model' };
  if (vendor === 'lmstudio' || vendor === 'vllm') return { skip: 'provider-unsupported-on-mac' };
  const name = HOSTED_VENDOR_NAMES[vendor];
  if (!name) return { skip: 'provider-unknown' };
  if (settings.hostedConsent !== true) return { skip: 'hosted-provider-needs-consent' };
  return model ? { provider: name, model } : { provider: name };
}

function defaultExecFile(cmd, args) {
  return new Promise((resolve, reject) => {
    require('node:child_process').execFile(cmd, args, { timeout: 5000 }, (err, out) => (err ? reject(err) : resolve(String(out))));
  });
}

/**
 * The ONE settings-apply path (desktop:set-settings IPC and desktop.set_settings op):
 * write desktop.json, then on darwin write SM's provider into Freefall's prefs
 * (execFile argv, never a shell). -> { ok, settings, restartNeeded, macPrefs? } | { ok:false, reason }.
 */
async function applyDesktopSettings(patch, opts = {}) {
  const platform = opts.platform || process.platform;
  if (platform === 'darwin' && patch && typeof patch.provider === 'string') {
    const pre = macPrefsFor({ provider: patch.provider, hostedConsent: true });
    if (pre.error) return { ok: false, reason: pre.error };
  }
  const w = writeDesktopSettings(patch, opts.home);
  if (!w.ok) return w;
  if (platform !== 'darwin') return { ok: true, settings: w.settings, restartNeeded: false };
  const m = macPrefsFor(w.settings);
  if (m.error || m.skip) return { ok: true, settings: w.settings, restartNeeded: false, macPrefs: { written: false, reason: m.error || m.skip } };
  const execFile = opts.execFile || defaultExecFile;
  const now = opts.now || (() => Date.now());
  const readiness = opts.macReadiness || (() => require('./freefallMacReadiness.cjs').readMacReadiness({ platform, execFile }));
  let running = false;
  try { running = !!(await readiness()).running; } catch { running = false; }
  try {
    await execFile('defaults', ['write', MAC_DOMAIN, 'provider', '-string', m.provider]);
    if (m.model) await execFile('defaults', ['write', MAC_DOMAIN, 'model', '-string', m.model]);
  } catch (e) {
    return { ok: false, reason: 'prefs-write-failed', detail: String((e && e.message) || e).slice(0, 200) };
  }
  if (running) macPrefsWrittenAt = now();
  return { ok: true, settings: w.settings, restartNeeded: running, macPrefs: { written: true } };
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
  readDesktopSettings, writeDesktopSettings, appendDesktopAudit, applyDesktopSettings, macPrefsFor,
  getMacPrefsWrittenAt, clearMacPrefsWrittenAt, MAC_PROVIDERS, LOCAL_MAC_PROVIDERS,
  settingsPath, auditPath, SettingsSchema, DEFAULTS, MODES, AUDIT_ROLL_BYTES,
};
