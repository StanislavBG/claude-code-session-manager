'use strict';
/**
 * Settings agent ops — Claude config, app settings files, app options, scheduler
 * config. Settings is SUBSTRATE: never use these for per-Epic behavior (that is a
 * Tag, persona or PRD). Every set op calls the SAME function its IPC handler calls
 * and emits one renderer channel via ctx.deps.sendToRenderer. Sets keep the
 * default humanQuote:true — they change the gear that bounds agents.
 * Test seam: ctx.deps.settingsImpl overrides any function in defaultImpl().
 */
const { z } = require('zod');
const { defineOp } = require('../agentOps.cjs');
const { schemas } = require('../../../ipcSchemas.cjs');

const SUBSTRATE = 'Settings are substrate — never use them for per-Epic behavior (use a Tag, persona or PRD).';

/** The renderer-owned files written through appSettingsFile.ts (appPrefs.ts and its siblings). */
const APP_SETTINGS_FILES = Object.freeze({
  appPrefs: '~/.claude/session-manager/app-prefs.json',
  uiSettingsPrefs: '~/.claude/session-manager/ui-settings-prefs.json',
  chatPrefs: '~/.claude/session-manager/chat-prefs.json',
  epicsPrefs: '~/.claude/session-manager/epics-prefs.json',
  uiChromePrefs: '~/.claude/session-manager/ui-chrome-prefs.json',
});
const FILE_KEYS = /** @type {[string, ...string[]]} */ (Object.keys(APP_SETTINGS_FILES));

const OPTIONS = /** @type {const} */ (['telemetry', 'otel', 'toolRisk', 'opsRetention', 'updater', 'loginItem']);

/** Channel each set path emits (exactly once per successful set). */
const CHANNELS = Object.freeze({
  'claude.patch': 'config:changed',
  'app.settings_set': 'config:changed',
  'scheduler.config_set': 'schedule:config-changed',
  telemetry: 'config:changed',
  otel: 'config:changed',
  toolRisk: 'config:changed',
  opsRetention: 'config:changed',
  updater: 'updater:status',
  loginItem: 'loginItem:status',
});

function defaultImpl() {
  const config = () => require('../../../config.cjs');
  return {
    validatePath: (/** @type {string} */ p) => config().validatePath(p),
    claudeRead: (/** @type {any} */ p) => require('../../claudeConfig.cjs').read(p),
    claudePatch: (/** @type {any} */ p) => require('../../claudeConfig.cjs').patch(p),
    readJson: (/** @type {string} */ p) => config().readJson(p),
    writeRendererJson: (/** @type {string} */ p, /** @type {any} */ d) => config().writeRendererJson(p, d, {}),
    getTelemetry: () => require('../../telemetry/telemetrySettings.cjs').load(),
    setTelemetry: (/** @type {any} */ v) => require('../../../telemetryIpc.cjs').setTelemetryConfig(v),
    telemetryPath: () => require('../../telemetry/telemetrySettings.cjs').storePath(),
    getOtel: () => require('../../../otelSettings.cjs').load(),
    setOtel: (/** @type {any} */ v) => require('../../../telemetryIpc.cjs').setOtelConfig(v),
    otelPath: () => require('../../../otelSettings.cjs').storePath(),
    getToolRisk: (/** @type {any} */ v) => require('../../claude/toolRiskIpc.cjs').readToolRisk(v),
    setToolRisk: (/** @type {any} */ v) => require('../../claude/toolRiskIpc.cjs').writeToolRisk(v),
    getOpsRetention: () => require('../../opsRetentionSettings.cjs').read(),
    setOpsRetention: (/** @type {any} */ v) => require('../../opsRetentionSettings.cjs').write(v),
    opsRetentionPath: () => require('../../opsRetentionSettings.cjs').storePath(),
    getUpdater: () => require('../../../updaterIpc.cjs').getUpdaterStatus(),
    setUpdater: (/** @type {boolean} */ v) => require('../../../updaterIpc.cjs').setUpdaterEnabled(v),
    getLoginItem: () => require('../../../loginItemIpc.cjs').getLoginItemStatus(),
    setLoginItem: (/** @type {boolean} */ v) => require('../../../loginItemIpc.cjs').setLoginItemEnabled({ enabled: v }),
    getScheduler: () => require('../../../scheduler.cjs').getSchedulerConfig(),
    setScheduler: (/** @type {any} */ v) => require('../../../scheduler.cjs').setSchedulerConfig(v),
  };
}

/** @param {any} ctx */
function impl(ctx) {
  return { ...defaultImpl(), ...((ctx && ctx.deps && ctx.deps.settingsImpl) || {}) };
}

/** @param {any} ctx @param {string} channel @param {any} payload */
function emit(ctx, channel, payload) {
  const send = ctx && ctx.deps && ctx.deps.sendToRenderer;
  if (typeof send === 'function') send(channel, payload);
}

const changed = (/** @type {string} */ p) => ({ path: p, mtimeMs: Date.now(), kind: 'change' });

const optionGetArgs = z.discriminatedUnion('option', [
  z.object({ option: z.literal('toolRisk'), value: schemas.toolRiskRead }).strict(),
  ...OPTIONS.filter((o) => o !== 'toolRisk').map((o) => z.object({ option: z.literal(o) }).strict()),
]);

const optionSetArgs = z.discriminatedUnion('option', [
  z.object({ option: z.literal('telemetry'), value: schemas.telemetrySetConfig }).strict(),
  z.object({ option: z.literal('otel'), value: z.record(z.string(), z.unknown()) }).strict(),
  z.object({ option: z.literal('toolRisk'), value: schemas.toolRiskWrite }).strict(),
  z.object({ option: z.literal('opsRetention'), value: z.record(z.string(), z.unknown()) }).strict(),
  z.object({ option: z.literal('updater'), value: z.boolean() }).strict(),
  z.object({ option: z.literal('loginItem'), value: z.boolean() }).strict(),
]);

module.exports = [
  defineOp({
    name: 'claude.config',
    kind: 'get',
    summary: `Read a Claude Code config file ({ fileId, scope, cwd? }). ${SUBSTRATE}`,
    args: schemas.claudeConfigRead,
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => {
      const d = impl(ctx);
      if (a.cwd) d.validatePath(a.cwd);
      return d.claudeRead(a);
    },
  }),
  defineOp({
    name: 'claude.patch',
    kind: 'set',
    summary: `Set/delete one key path in a Claude Code config file (as claudeConfig:patch). ${SUBSTRATE}`,
    args: schemas.claudeConfigPatch,
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => {
      const d = impl(ctx);
      if (a.cwd) d.validatePath(a.cwd);
      const result = await d.claudePatch(a);
      emit(ctx, CHANNELS['claude.patch'], changed(result.path));
      return result;
    },
  }),
  defineOp({
    name: 'app.settings',
    kind: 'get',
    summary: `Read an app settings file (${FILE_KEYS.join('|')}). ${SUBSTRATE}`,
    args: z.object({ file: z.enum(FILE_KEYS) }).strict(),
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => {
      const r = await impl(ctx).readJson(/** @type {any} */ (APP_SETTINGS_FILES)[a.file]);
      return (r && r.exists && r.data && typeof r.data === 'object') ? r.data : {};
    },
  }),
  defineOp({
    name: 'app.settings_set',
    kind: 'set',
    summary: `Shallow-merge { patch } into an app settings file (config:write-json path). ${SUBSTRATE}`,
    args: z.object({ file: z.enum(FILE_KEYS), patch: z.record(z.string(), z.unknown()) }).strict(),
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => {
      const d = impl(ctx);
      const p = /** @type {any} */ (APP_SETTINGS_FILES)[a.file];
      const r = await d.readJson(p);
      const cur = (r && r.exists && r.data && typeof r.data === 'object') ? r.data : {};
      const next = { ...cur, ...a.patch };
      const result = await d.writeRendererJson(p, next);
      emit(ctx, CHANNELS['app.settings_set'], changed(p));
      return { result, data: next };
    },
  }),
  defineOp({
    name: 'app.option',
    kind: 'get',
    summary: `Read an app option (${OPTIONS.join('|')}; toolRisk needs value {scope,cwd?}). ${SUBSTRATE}`,
    args: optionGetArgs,
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => {
      const d = impl(ctx);
      switch (a.option) {
        case 'telemetry': return d.getTelemetry();
        case 'otel': return d.getOtel();
        case 'toolRisk': return d.getToolRisk(a.value);
        case 'opsRetention': return d.getOpsRetention();
        case 'updater': return d.getUpdater();
        default: return d.getLoginItem();
      }
    },
  }),
  defineOp({
    name: 'app.option_set',
    kind: 'set',
    summary: `Set an app option { option: ${OPTIONS.join('|')}, value } through its IPC setter. ${SUBSTRATE}`,
    args: optionSetArgs,
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => {
      const d = impl(ctx);
      const ch = /** @type {any} */ (CHANNELS)[a.option];
      /** @type {any} */
      let result;
      switch (a.option) {
        case 'telemetry':
          result = await d.setTelemetry(a.value);
          emit(ctx, ch, changed(d.telemetryPath()));
          return result;
        case 'otel':
          result = await d.setOtel(a.value);
          if (result && result.error === 'invalid config') throw new Error('invalid otel config');
          emit(ctx, ch, changed(d.otelPath()));
          return result;
        case 'toolRisk':
          result = await d.setToolRisk(a.value);
          if (!result || !result.ok) throw new Error((result && result.error) || 'toolRisk write failed');
          emit(ctx, ch, changed(result.path));
          return result;
        case 'opsRetention':
          result = await d.setOpsRetention(a.value);
          emit(ctx, ch, changed(d.opsRetentionPath()));
          return result;
        case 'updater':
          result = await d.setUpdater(a.value);
          emit(ctx, ch, result);
          return result;
        default:
          result = await d.setLoginItem(a.value);
          if (!result || !result.ok) throw new Error((result && result.error) || 'loginItem set failed');
          emit(ctx, ch, result.status);
          return result;
      }
    },
  }),
  defineOp({
    name: 'scheduler.config',
    kind: 'get',
    summary: `Read the scheduler config. ${SUBSTRATE}`,
    args: z.object({}).strict(),
    run: (/** @type {any} */ _a, /** @type {any} */ ctx) => impl(ctx).getScheduler(),
  }),
  defineOp({
    name: 'scheduler.config_set',
    kind: 'set',
    summary: `Patch the scheduler config (as schedule:set-config). ${SUBSTRATE}`,
    args: schemas.setConfigSchema,
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => {
      const result = await impl(ctx).setScheduler(a);
      emit(ctx, CHANNELS['scheduler.config_set'], { config: result && result.config });
      return result;
    },
  }),
];

module.exports.APP_SETTINGS_FILES = APP_SETTINGS_FILES;
module.exports.CHANNELS = CHANNELS;
