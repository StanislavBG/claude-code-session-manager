'use strict';
/**
 * Extensions agent ops — personas, plugins, macro project visibility, web-remote
 * relay toggle. Each op calls the SAME exported function its IPC handler calls
 * (agentsIpc / pluginInstall / macroLibrary / webRemote) and emits that path's
 * renderer refresh once. The relay is only toggled, never removed; pairing and
 * revoking web-remote devices is human-only (on-screen code) and NOT an op.
 * A function result of { ok:false } throws => 500 op_failed.
 * Test seam: ctx.deps.extensionsImpl overrides any function in defaultImpl().
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { z } = require('zod');
const { defineOp } = require('../agentOps.cjs');
const { schemas } = require('../../../ipcSchemas.cjs');

function defaultImpl() {
  const agents = () => require('../../../agentsIpc.cjs');
  const plugins = () => require('../../../pluginInstall.cjs');
  const macros = () => require('../../persona-macro/macroLibrary.cjs');
  const remote = () => require('../../../webRemote.cjs');
  return {
    agentsDir: /** @type {string|undefined} */ (undefined),
    savePersona: (/** @type {any} */ p, /** @type {any} */ emit, /** @type {any} */ o) => agents().savePersonaAndNotify(p, emit, o),
    deletePersona: (/** @type {any} */ p, /** @type {any} */ emit, /** @type {any} */ o) => agents().deletePersonaAndNotify(p, emit, o),
    installPlugin: (/** @type {any} */ p) => plugins().installPlugin(p),
    setPluginEnabled: (/** @type {any} */ p) => plugins().setPluginEnabled(p),
    uninstallPlugin: (/** @type {any} */ p) => plugins().uninstallPlugin(p),
    setMacroProject: (/** @type {any} */ p) => macros().setMacroProject(p),
    removeMacroFromProject: (/** @type {any} */ p) => macros().removeMacroFromProject(p),
    getRemoteStatus: () => remote().getRemoteStatus(),
    setRemoteEnabled: (/** @type {boolean} */ v) => remote().setRemoteEnabled(v),
    claudeHome: () => path.join(os.homedir(), '.claude'),
  };
}

/** @param {any} ctx */
function impl(ctx) {
  return { ...defaultImpl(), ...((ctx && ctx.deps && ctx.deps.extensionsImpl) || {}) };
}

/** @param {any} ctx @returns {(ch: string, p: any) => void} */
function sender(ctx) {
  const send = ctx && ctx.deps && ctx.deps.sendToRenderer;
  return typeof send === 'function' ? send : () => {};
}

/** @param {any} r @param {string} what */
function okOrThrow(r, what) {
  if (!r || r.ok !== true) throw new Error((r && r.error) || `${what} failed`);
  return r;
}

/** Plugin ops are file-less on the wire: path '' + area 'plugins'. */
const pluginsChanged = () => ({ path: '', mtimeMs: Date.now(), kind: 'change', area: 'plugins' });

/** Renderer channel each set op emits (once per success; persona.delete once per deleted persona). */
const CHANNELS = Object.freeze({
  'persona.save': 'agents:changed',
  'persona.delete': 'agents:changed',
  'plugin.install': 'config:changed',
  'plugin.set_enabled': 'config:changed',
  'plugin.uninstall': 'config:changed',
  'web_remote.set_enabled': 'webRemote:status',
  'macro.set_project': 'macros:changed',
  'macro.remove_from_project': 'macros:changed',
});

/** @param {any} ctx */
function macrosChanged(ctx) {
  const f = ctx && ctx.deps && ctx.deps.onMacrosChanged;
  if (typeof f === 'function') f();
}

const personaName = schemas.agentsDeletePersona.shape.name;

/** One persona ({ name }) or a list ({ names }); one object schema, so ops.list shows both fields. */
const personaDeleteArgs = z.object({ name: personaName.optional(), names: z.array(personaName).min(1).max(20).optional() })
  .strict()
  .refine((a) => (a.name === undefined) !== (a.names === undefined), { message: 'pass exactly one of name or names' })
  .refine((a) => !a.names || new Set(a.names).size === a.names.length, { message: 'a name is listed twice', path: ['names'] });

module.exports = [
  defineOp({
    name: 'persona.save',
    kind: 'set',
    summary: 'Create/update a global persona (~/.claude/agents/<name>.md) through the strict persona schema (as agents:save-persona).',
    // Validated strictly inside savePersonaAndNotify so a bad persona is op_failed, not a partial write.
    args: z.record(z.string(), z.unknown()),
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => {
      const d = impl(ctx);
      return d.savePersona(a, sender(ctx), d.agentsDir ? { globalDir: d.agentsDir } : {});
    },
  }),
  defineOp({
    name: 'persona.delete',
    kind: 'set',
    summary: 'Delete global personas (as agents:delete-persona): one target { name } or a list { names: [] } of 1 to 20. An unknown persona fails, and then none is deleted. One human answer covers one call.',
    args: personaDeleteArgs,
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => {
      const d = impl(ctx);
      const opts = { requireExisting: true, ...(d.agentsDir ? { globalDir: d.agentsDir } : {}) };
      if (!a.names) return d.deletePersona(a, sender(ctx), opts);
      const dir = d.agentsDir || path.join(os.homedir(), '.claude', 'agents');
      const missing = a.names.filter((/** @type {string} */ n) => !fs.existsSync(path.join(dir, `${n}.md`)));
      if (missing.length) throw new Error(`unknown agent: ${missing.join(', ')}; nothing was deleted`);
      /** @type {string[]} */
      const deleted = [];
      for (const name of a.names) {
        try { await d.deletePersona({ name }, sender(ctx), opts); } catch (e) {
          throw new Error(`${name}: ${e instanceof Error ? e.message : String(e)} (already deleted: ${deleted.join(', ') || 'none'})`);
        }
        deleted.push(name);
      }
      return { ok: true, names: deleted };
    },
  }),
  defineOp({
    name: 'plugin.install',
    kind: 'set',
    summary: 'Install a Claude Code plugin { slug, marketplace? } (as plugins:install).',
    args: schemas.pluginsInstall.strict(),
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => {
      const d = impl(ctx);
      const r = okOrThrow(await d.installPlugin(a), 'plugin install');
      sender(ctx)(CHANNELS['plugin.install'], pluginsChanged());
      return r;
    },
  }),
  defineOp({
    name: 'plugin.set_enabled',
    kind: 'set',
    summary: 'Enable/disable an installed plugin { key: name@marketplace, enabled } (as plugins:set-enabled).',
    args: schemas.pluginsSetEnabled,
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => {
      const d = impl(ctx);
      const r = okOrThrow(await d.setPluginEnabled(a), 'plugin set-enabled');
      sender(ctx)(CHANNELS['plugin.set_enabled'], pluginsChanged());
      return r;
    },
  }),
  defineOp({
    name: 'plugin.uninstall',
    kind: 'set',
    summary: 'Uninstall a plugin { slug, marketplaceName } (as plugins:uninstall).',
    args: schemas.pluginsUninstall,
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => {
      const d = impl(ctx);
      const r = okOrThrow(await d.uninstallPlugin(a), 'plugin uninstall');
      sender(ctx)(CHANNELS['plugin.uninstall'], pluginsChanged());
      return r;
    },
  }),
  defineOp({
    name: 'macro.set_project',
    kind: 'set',
    humanQuote: false,
    summary: 'Show/hide a macro (hot key) in one project { id, cwd, enabled } (as macros:set-project).',
    args: schemas.macrosSetProject,
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => {
      const r = okOrThrow(await impl(ctx).setMacroProject(a), 'macro set-project');
      macrosChanged(ctx);
      return r;
    },
  }),
  defineOp({
    name: 'macro.remove_from_project',
    kind: 'set',
    humanQuote: false,
    summary: 'One project gives up a macro { id, cwd } (deleted when it was its last project; as macros:remove-from-project).',
    args: schemas.macrosRemoveFromProject,
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => {
      const r = okOrThrow(await impl(ctx).removeMacroFromProject(a), 'macro remove-from-project');
      macrosChanged(ctx);
      return r;
    },
  }),
  defineOp({
    name: 'web_remote.status',
    kind: 'get',
    summary: 'Web remote (bilko.run relay) status, token-free (as webRemote:get-status).',
    args: z.object({}).strict(),
    run: (/** @type {any} */ _a, /** @type {any} */ ctx) => impl(ctx).getRemoteStatus(),
  }),
  defineOp({
    name: 'web_remote.set_enabled',
    kind: 'set',
    summary: 'Toggle the web remote relay connection { enabled } (as webRemote:enable/disable). Never removes the relay; pairing/revoking devices is human-only.',
    args: z.object({ enabled: z.boolean() }).strict(),
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => {
      const status = await impl(ctx).setRemoteEnabled(a.enabled);
      sender(ctx)(CHANNELS['web_remote.set_enabled'], status);
      return { ok: true, status };
    },
  }),
];

module.exports.CHANNELS = CHANNELS;
