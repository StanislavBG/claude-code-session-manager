'use strict';
/**
 * Desktop control (FreeFall) ops — over the SAME functions as /admin/desktop/*
 * (desktopAdminRoutes.cjs): desktopStatus and runDesktopTask (schema, owner switch,
 * not-installed check, one audit line with origin op:<claudeSessionId>).
 * A refusal (bad input, switch off) throws -> 500 op_failed with the reason.
 * desktop_stop stays an MCP tool (safety stop from any session).
 * Test seam: ctx.deps.desktopDeps (runtime, readSettings, audit, now, isInstalled, readPin).
 */
const { z } = require('zod');
const { defineOp } = require('../agentOps.cjs');

function routes() { return require('../../desktop/desktopAdminRoutes.cjs'); }
function depsFor(/** @type {any} */ ctx) { return routes().depsOf((ctx && ctx.deps && ctx.deps.desktopDeps) || {}); }

module.exports = [
  defineOp({
    name: 'desktop.status', kind: 'get',
    summary: 'Desktop control state: owner switch, installed, running task (as GET /admin/desktop/status).',
    args: z.object({}).strict(),
    run: async (/** @type {any} */ _a, /** @type {any} */ ctx) => routes().desktopStatus(depsFor(ctx)),
  }),
  defineOp({
    name: 'desktop.run_task', kind: 'set',
    summary: 'Run one plain-words desktop task through FreeFall {text, mode, app?, seconds?} (as POST /admin/desktop/run-task).',
    // Validated inside runDesktopTask (so a schema reject is audited, as on the route).
    args: z.any(),
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => {
      const origin = `op:${String((ctx && ctx.originClaudeSessionId) || 'unknown')}`.slice(0, 100);
      const { status, out } = await routes().runDesktopTask(depsFor(ctx), async () => a, origin);
      if (status !== 200) throw new Error(`${out.reason}${out.detail ? `: ${out.detail}` : ''}`);
      return out;
    },
  }),
];
