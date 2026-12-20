'use strict';

/**
 * ambientSettings.cjs — the Ambient Agent's machine-global settings.
 *
 * Storage: schedulerPaths.ambientSettingsPath() (machine-global; never under a
 * project's operations root). Off by default. Re-read on every call. A missing,
 * unreadable or invalid file reads as DEFAULTS. Nothing here throws.
 */

const { z } = require('zod');
const { readJsonOrSync, writeJsonAtomic } = require('../util/atomicFs.cjs');

const WIDGET_DEFAULTS = Object.freeze({ corner: 'bottom-right', offsetX: 24, offsetY: 24, mode: 'mini' });
const DEFAULTS = Object.freeze({ enabled: false, model: 'claude-haiku-5-5', voiceName: null, stopHotkey: 'CmdOrCtrl+Alt+Escape', projectsDir: null, widget: WIDGET_DEFAULTS });

const WidgetSchema = z.object({
  corner: z.enum(['top-left', 'top-right', 'bottom-left', 'bottom-right']),
  offsetX: z.number().int().min(0).max(400),
  offsetY: z.number().int().min(0).max(400),
  mode: z.enum(['mini', 'panel']),
}).strict();

const SettingsSchema = z.object({
  enabled: z.boolean(),
  model: z.enum(['claude-haiku-5-5', 'sonnet']),
  voiceName: z.string().max(100).nullable(),
  stopHotkey: z.string().min(1).max(60),
  projectsDir: z.string().min(1).max(1000).refine((v) => require('path').isAbsolute(v), 'projectsDir must be absolute').nullable(),
  widget: WidgetSchema,
}).strict();
const PatchSchema = SettingsSchema.extend({ widget: WidgetSchema.partial().strict() }).partial().strict();

function fresh() { return { ...DEFAULTS, widget: { ...WIDGET_DEFAULTS } }; }

function defaultPath() { return require('../scheduler/schedulerPaths.cjs').ambientSettingsPath(); }

/** -> DEFAULTS merged with a valid file; DEFAULTS otherwise. */
function readAmbientSettings({ path: file } = {}) {
  try {
    const raw = readJsonOrSync(file || defaultPath(), null);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fresh();
    const w = raw.widget && typeof raw.widget === 'object' && !Array.isArray(raw.widget) ? raw.widget : {};
    const r = SettingsSchema.safeParse({ ...DEFAULTS, ...raw, widget: { ...WIDGET_DEFAULTS, ...w } });
    return r.success ? r.data : fresh();
  } catch {
    return fresh();
  }
}

/** Merge a partial patch and write atomically. -> {ok:true, settings} | {ok:false, reason}. */
async function writeAmbientSettings(patch, { path: file } = {}) {
  const p = PatchSchema.safeParse(patch);
  if (!p.success || Object.keys(p.data).length === 0) return { ok: false, reason: 'invalid-settings' };
  const target = file || defaultPath();
  const cur = readAmbientSettings({ path: target });
  const settings = { ...cur, ...p.data, widget: { ...cur.widget, ...(p.data.widget || {}) } };
  try {
    await writeJsonAtomic(target, settings);
  } catch {
    return { ok: false, reason: 'write-failed' };
  }
  return { ok: true, settings };
}

module.exports = { readAmbientSettings, writeAmbientSettings, DEFAULTS, WIDGET_DEFAULTS, defaultPath };
