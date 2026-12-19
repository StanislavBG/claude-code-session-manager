'use strict';

/**
 * desktopSettings.cjs — the owner's desktop-control (FreeFall) choices.
 *
 * Storage: ~/.claude/session-manager/desktop.json (machine-global, outside the
 * operations root, like voice.json). Re-read on every call — never cached — so
 * a flip on disk takes effect on the next request. A missing or malformed
 * file reads as DEFAULTS (desktop control off). The file also holds
 * macPrefsWrittenAt (ms of the last Freefall prefs write made while Freefall.app
 * ran), kept out of the settings object so it survives an SM restart.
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
const FileSchema = SettingsSchema.extend({ macPrefsWrittenAt: z.number().finite().nullable().optional() }).strict();

function dirOf(home) { return path.join(home || os.homedir(), '.claude', 'session-manager'); }
function settingsPath(home) { return path.join(dirOf(home), 'desktop.json'); }
function auditPath(home) { return path.join(dirOf(home), 'desktop-audit.jsonl'); }

/** -> the stored settings, or DEFAULTS when missing/malformed. */
function readFile(home) {
  const raw = readJsonOrSync(settingsPath(home), null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULTS };
  const merged = { ...DEFAULTS, ...raw };
  // A malformed macPrefsWrittenAt alone must not discard the settings: treat it as absent.
  if (!FileSchema.shape.macPrefsWrittenAt.safeParse(merged.macPrefsWrittenAt).success) delete merged.macPrefsWrittenAt;
  const r = FileSchema.safeParse(merged);
  return r.success ? r.data : { ...DEFAULTS };
}

function writeFile(data, home) {
  fs.mkdirSync(dirOf(home), { recursive: true });
  writeJsonAtomicSync(settingsPath(home), data);
}

let settingsGeneration = 0; // bumped on every write; readers holding a cache compare it
function getSettingsGeneration() { return settingsGeneration; }

/** -> the stored settings, or DEFAULTS when missing/malformed. */
function readDesktopSettings(home) {
  const { macPrefsWrittenAt: _w, ...s } = readFile(home);
  void _w;
  return s;
}

/** Merge `patch` over the current settings and write atomically. -> {ok, settings} | {ok:false, reason, detail}. */
function writeDesktopSettings(patch, home) {
  const p = PatchSchema.safeParse(patch);
  if (!p.success) return { ok: false, reason: 'invalid-input', detail: p.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ') };
  const cur = readFile(home);
  const next = SettingsSchema.parse({ ...readDesktopSettings(home), ...p.data });
  try {
    writeFile(cur.macPrefsWrittenAt != null ? { ...next, macPrefsWrittenAt: cur.macPrefsWrittenAt } : next, home);
  } catch (e) {
    return { ok: false, reason: 'write-failed', detail: e && e.message };
  }
  settingsGeneration += 1;
  return { ok: true, settings: next };
}

// Freefall BrainLaunch providers at v0.3.0 (app/Sources/FreefallCore/BrainLaunch.swift).
const MAC_PROVIDERS = ['OpenRouter', 'OpenAI', 'Anthropic', 'Gemini', 'DeepSeek', 'Local', 'ChatGPT plan', 'Demo'];
const LOCAL_MAC_PROVIDERS = ['Local'];
const HOSTED_VENDOR_NAMES = { openrouter: 'OpenRouter', openai: 'OpenAI', anthropic: 'Anthropic', gemini: 'Gemini', deepseek: 'DeepSeek' };
const MAC_DOMAIN = 'ai.freefall.app';
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

/** ms of the last prefs write made while Freefall.app was running (persisted in desktop.json), or null. */
function getMacPrefsWrittenAt(home) {
  const w = readFile(home).macPrefsWrittenAt;
  return typeof w === 'number' ? w : null;
}
function setMacPrefsWrittenAt(ms, home) {
  const cur = readFile(home);
  const { macPrefsWrittenAt: _w, ...rest } = cur;
  void _w;
  try { writeFile(ms === null ? rest : { ...rest, macPrefsWrittenAt: ms }, home); } catch { /* best effort */ }
}
function clearMacPrefsWrittenAt(home) {
  if (getMacPrefsWrittenAt(home) !== null) setMacPrefsWrittenAt(null, home);
}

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
  const r = await applyDesktopSettingsInner(patch, opts);
  // Turning desktop control off stops every kernel process, on every platform.
  if (patch && patch.enabled === false && r && r.ok && r.settings && r.settings.enabled === false) {
    const stopAll = opts.stopAll || (() => require('./desktopAdminRoutes.cjs').getDesktopRuntime().stopAll());
    try { await stopAll(); } catch { /* still ok */ }
  }
  return r;
}

async function applyDesktopSettingsInner(patch, opts) {
  const platform = opts.platform || process.platform;
  if (platform === 'darwin') {
    // Mac: the Freefall.app prefs bridge is retired until the embedded kernel ships.
    const w0 = writeDesktopSettings(patch, opts.home);
    if (!w0.ok) return w0;
    return { ok: true, settings: w0.settings, restartNeeded: false };
  }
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
  let rd = null;
  try { rd = await readiness(); } catch { rd = null; }
  const running = !!(rd && rd.running);
  const curModel = rd && typeof rd.model === 'string' && rd.model ? rd.model : null;
  if (rd && rd.provider === m.provider && curModel === (m.model || null)) {
    return { ok: true, settings: w.settings, restartNeeded: false, macPrefs: { written: false, unchanged: true } };
  }
  try {
    await execFile('defaults', ['write', MAC_DOMAIN, 'provider', '-string', m.provider]);
    if (m.model) await execFile('defaults', ['write', MAC_DOMAIN, 'model', '-string', m.model]);
  } catch (e) {
    return { ok: false, reason: 'prefs-write-failed', detail: String((e && e.message) || e).slice(0, 200) };
  }
  // A hosted provider with no model: drop any stale model (absent key -> defaults errors; harmless).
  if (!m.model) { try { await execFile('defaults', ['delete', MAC_DOMAIN, 'model']); } catch { /* no model key */ } }
  settingsGeneration += 1;
  if (running) setMacPrefsWrittenAt(now(), opts.home);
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
  getMacPrefsWrittenAt, setMacPrefsWrittenAt, clearMacPrefsWrittenAt, getSettingsGeneration, MAC_PROVIDERS, LOCAL_MAC_PROVIDERS,
  settingsPath, auditPath, SettingsSchema, DEFAULTS, MODES, AUDIT_ROLL_BYTES,
};
