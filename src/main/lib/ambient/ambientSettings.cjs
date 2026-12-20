'use strict';

/**
 * ambientSettings.cjs — the Ambient Agent's machine-global settings.
 *
 * Storage: ~/.claude/session-manager/ambient.json (os.homedir(); never under a
 * project's operations root). Off by default. Re-read on every call. A missing,
 * unreadable or invalid file reads as DEFAULTS. Nothing here throws.
 */

const os = require('node:os');
const path = require('node:path');
const { z } = require('zod');
const { readJsonOrSync, writeJsonAtomic } = require('../util/atomicFs.cjs');

const DEFAULTS = Object.freeze({ enabled: false, model: 'claude-haiku-5-5', voiceName: null, stopHotkey: 'CmdOrCtrl+Alt+Escape' });

const SettingsSchema = z.object({
  enabled: z.boolean(),
  model: z.enum(['claude-haiku-5-5', 'sonnet']),
  voiceName: z.string().max(100).nullable(),
  stopHotkey: z.string().min(1).max(60),
}).strict();
const PatchSchema = SettingsSchema.partial().strict();

function defaultPath() { return path.join(os.homedir(), '.claude', 'session-manager', 'ambient.json'); }

/** -> DEFAULTS merged with a valid file; DEFAULTS otherwise. */
function readAmbientSettings({ path: file } = {}) {
  try {
    const raw = readJsonOrSync(file || defaultPath(), null);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULTS };
    const r = SettingsSchema.safeParse({ ...DEFAULTS, ...raw });
    return r.success ? r.data : { ...DEFAULTS };
  } catch {
    return { ...DEFAULTS };
  }
}

/** Merge a partial patch and write atomically. -> {ok:true, settings} | {ok:false, reason}. */
async function writeAmbientSettings(patch, { path: file } = {}) {
  const p = PatchSchema.safeParse(patch);
  if (!p.success || Object.keys(p.data).length === 0) return { ok: false, reason: 'invalid-settings' };
  const target = file || defaultPath();
  const settings = { ...readAmbientSettings({ path: target }), ...p.data };
  try {
    await writeJsonAtomic(target, settings);
  } catch {
    return { ok: false, reason: 'write-failed' };
  }
  return { ok: true, settings };
}

module.exports = { readAmbientSettings, writeAmbientSettings, DEFAULTS, defaultPath };
