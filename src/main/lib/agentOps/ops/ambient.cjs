'use strict';
/**
 * Ambient Agent ops — status / set_enabled / stop / say over the main-process
 * ambient service. Test seam: ctx.deps.ambientService, else getAmbientService();
 * set_enabled uses ctx.deps.ambientRuntime, else getAmbientRuntime() (persist + applyEnabled).
 * No service => status reports off; every set returns { ok:false, reason:'ambient-unavailable' }.
 */
const { z } = require('zod');
const { defineOp } = require('../agentOps.cjs');

function svcOf(/** @type {any} */ ctx) {
  const d = ctx && ctx.deps && ctx.deps.ambientService;
  return d || require('../../ambient/ambientService.cjs').getAmbientService();
}
function runtimeOf(/** @type {any} */ ctx) {
  const d = ctx && ctx.deps && ctx.deps.ambientRuntime;
  return d || require('../../ambient/ambientBoot.cjs').getAmbientRuntime();
}
const UNAVAILABLE = () => ({ ok: false, reason: 'ambient-unavailable' });

module.exports = [
  defineOp({
    name: 'ambient.status', kind: 'get',
    summary: 'Ambient Agent state: { enabled, state, drivers, lastTurns }.',
    args: z.object({}).strict(),
    run: (/** @type {any} */ _a, /** @type {any} */ ctx) => {
      const s = svcOf(ctx);
      if (!s) return { enabled: false, state: 'off', drivers: [], lastTurns: [] };
      const st = s.status();
      return { enabled: st.enabled, state: st.state, drivers: st.drivers, lastTurns: st.lastTurns };
    },
  }),
  defineOp({
    name: 'ambient.set_enabled', kind: 'set',
    summary: 'Turn the Ambient Agent on or off {enabled}.',
    args: z.object({ enabled: z.boolean() }).strict(),
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => {
      const r = runtimeOf(ctx);
      if (!r) return UNAVAILABLE();
      const fromVoice = a.enabled === false && typeof ctx?.origin === 'string' && ctx.origin.startsWith('ambient:');
      return require('../../ambient/ambientBoot.cjs').persistAndApplyEnabled(r, a.enabled, fromVoice ? { farewell: 'Ambient is off.' } : undefined);
    },
  }),
  defineOp({
    name: 'ambient.stop', kind: 'set', humanQuote: false,
    summary: 'Stop whatever the Ambient Agent is doing (speech, queue, drivers).',
    args: z.object({}).strict(),
    run: async (/** @type {any} */ _a, /** @type {any} */ ctx) => {
      const s = svcOf(ctx);
      if (!s) return UNAVAILABLE();
      await s.stop();
      return { ok: true };
    },
  }),
  defineOp({
    name: 'ambient.say', kind: 'set',
    summary: 'Have the Ambient Agent speak a line {text} (1-400 chars).',
    args: z.object({ text: z.string().min(1).max(400) }).strict(),
    run: (/** @type {any} */ a, /** @type {any} */ ctx) => {
      const s = svcOf(ctx);
      if (!s) return UNAVAILABLE();
      s.say(a.text);
      return { ok: true };
    },
  }),
];
