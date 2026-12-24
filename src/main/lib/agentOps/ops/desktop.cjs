'use strict';
/**
 * Desktop control (FreeFall) ops — over the SAME functions as /admin/desktop/*
 * (desktopAdminRoutes.cjs): desktopStatus and runDesktopTask (schema, owner switch,
 * not-installed check, one audit line with origin op:<claudeSessionId>).
 * Args are RunTaskSchema (desktopContract.cjs), so ops.list shows the fields and a bad
 * body is 400 invalid_args from the op layer — NOT audited on this path. Owner-switch
 * and not-installed refusals are still audited; a refusal throws -> 500 op_failed.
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
    run: async (/** @type {any} */ _a, /** @type {any} */ ctx) => require('../../desktop/desktopContract.cjs').withMessage(await routes().desktopStatus(depsFor(ctx))),
  }),
  defineOp({
    name: 'desktop.run_task', kind: 'set',
    // Reached only with the Epic + a human quote, so the run is supervised (set after parsing).
    summary: 'Run one plain-words desktop task through FreeFall {text, mode, app?, seconds?} (as POST /admin/desktop/run-task).',
    // Only a started task uses the quote up; not-installed / busy / hosted-provider-needs-consent leave it reusable.
    succeeded: (/** @type {any} */ r) => !!(r && r.ok === true),
    // Schema rejects stop at the op layer (400 invalid_args, no audit line).
    args: require('../../desktop/desktopContract.cjs').RunTaskSchema,
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => {
      const origin = `op:${String((ctx && ctx.originClaudeSessionId) || 'unknown')}`.slice(0, 100);
      const { status, out } = await routes().runDesktopTask(depsFor(ctx), async () => a, origin, { supervised: true });
      const c = require('../../desktop/desktopContract.cjs');
      if (status !== 200) {
        const err = new Error(c.refusalText(out.reason, out.detail));
        /** @type {any} */ (err).code = out.reason;
        throw err;
      }
      return c.withMessage(out);
    },
  }),
];
