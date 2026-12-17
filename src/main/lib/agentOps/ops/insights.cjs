'use strict';
/**
 * Insights agent ops — read-only ('get') views over history, billing, transcripts,
 * app status, git, Epic changes and the scheduler. Each op calls the SAME function
 * its IPC handler calls and validates args with the SAME zod schema (ipcSchemas.cjs).
 * None writes: app.status reads delegation readiness WITHOUT the IPC's guard
 * auto-install / self-heal (those write); billing.usage strips every token-like key.
 * Boot-time values (version, claude bin, home self-check) come from index.cjs via
 * ctx.deps.getBootStatus. Test seam: ctx.deps.insightsImpl overrides defaultImpl().
 */
const { z } = require('zod');
const { defineOp } = require('../agentOps.cjs');
const { schemas: s } = require('../../../ipcSchemas.cjs');

const M = '../../../';
function defaultImpl() {
  return {
    historyAggregate: (/** @type {any} */ a) => require(M + 'historyAggregator.cjs').aggregateFor(a),
    historyScanProjects: () => require(M + 'historyAggregator.cjs').scanProjects(),
    historyDashboard: (/** @type {any} */ a) => require(M + 'historyDashboard.cjs').dashboardFor(a),
    loopEfficiency: async () => {
      const le = require(M + 'loopEfficiencyHandlers.cjs');
      return le.gatherLoopEfficiency({ nowMs: Date.now(), usage: await le.defaultUsage() });
    },
    validationQuality: () => require(M + 'validationQualityHandlers.cjs').gatherValidationQuality({ nowMs: Date.now() }),
    billingFetch: () => require(M + 'usage.cjs').billingFetch(),
    delegationStats: (/** @type {any} */ a) => require('../../epic/epicDelegationStats.cjs')
      .computeEpicDelegationStats(a.cwd, a.epicId, a.claudeSessionId || null),
    listExchanges: (/** @type {any} */ a) => require(M + 'exchanges.cjs').listExchanges(a),
    modelsCatalog: (/** @type {any} */ a) => require('../../claude/modelCatalog.cjs').resolveModelCatalog(a),
    transcriptPage: (/** @type {any} */ a) => require(M + 'transcripts.cjs').pageEvents(a.tabId, a.startLine, a.endLine),
    transcriptUsage: (/** @type {any} */ a) => require(M + 'transcripts.cjs').usageFor(a.cwd, a.sessionIds),
    seedStatus: () => require(M + 'seedStatus.cjs').getSeedStatus(),
    prereqs: () => require('../../prereqs.cjs').checkPrereqs(),
    delegationReadiness: (/** @type {any} */ a) => {
      const resolved = require('../../projectRootResolve.cjs').resolveProjectContext({ cwd: a.cwd });
      return require('../../epic/delegationReadiness.cjs').checkDelegationReadiness({ ...a, cwd: resolved.cwd || a.cwd });
    },
    gitStatus: (/** @type {any} */ a) => require(M + 'git.cjs').getStatus(a.cwd),
    epicChanges: (/** @type {any} */ a) => require('../../epic/epicChanges.cjs').getEpicChanges(a),
    scheduleState: () => require(M + 'scheduler.cjs').readScheduleState(),
    scheduleHealth: () => require(M + 'scheduler.cjs').readScheduleHealth(),
    scheduleLog: (/** @type {any} */ a) => require(M + 'scheduler.cjs').readRunLog(a),
    scheduleHistory: (/** @type {any} */ a) => require(M + 'scheduler.cjs').readScheduleHistory(a),
  };
}

/** @param {any} ctx @returns {any} */
function impl(ctx) {
  return { ...defaultImpl(), ...((ctx && ctx.deps && ctx.deps.insightsImpl) || {}) };
}

const SECRET_KEY_RE = /token|secret|password|credential|cookie|authorization|api[_-]?key/i;
/** Deep copy without any key that names a credential. @param {any} v @returns {any} */
function scrubSecrets(v) {
  if (Array.isArray(v)) return v.map(scrubSecrets);
  if (v && typeof v === 'object') {
    /** @type {any} */
    const out = {};
    for (const [k, x] of Object.entries(v)) if (!SECRET_KEY_RE.test(k)) out[k] = scrubSecrets(x);
    return out;
  }
  return v;
}

/** One section of app.status; a failing probe reports its error instead of failing the op. @param {() => any} fn */
async function section(fn) {
  try { return await fn(); } catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
}

const historyArgs = z.object({
  kind: z.enum(['aggregate', 'dashboard', 'loop_efficiency', 'scan_projects', 'validation_quality']),
  fromDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  toDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  rangeDays: z.union([z.literal(30), z.literal(60), z.literal(90), z.literal(0)]).optional(),
}).strict();

const EMPTY = z.object({}).strict();

module.exports = [
  defineOp({
    name: 'history.get', kind: 'get', args: historyArgs,
    summary: 'History analytics: kind aggregate (fromDate/toDate) | dashboard (rangeDays) | loop_efficiency | scan_projects | validation_quality.',
    run: (/** @type {any} */ a, /** @type {any} */ ctx) => {
      const i = impl(ctx);
      if (a.kind === 'aggregate') return i.historyAggregate({ fromDate: a.fromDate, toDate: a.toDate });
      if (a.kind === 'dashboard') return i.historyDashboard({ rangeDays: a.rangeDays ?? 30 });
      if (a.kind === 'loop_efficiency') return i.loopEfficiency();
      if (a.kind === 'scan_projects') return i.historyScanProjects();
      return i.validationQuality();
    },
  }),
  defineOp({
    name: 'billing.usage', kind: 'get', args: EMPTY,
    summary: 'Claude plan usage meter (same as billing:fetch); credential fields are stripped.',
    run: async (/** @type {any} */ _a, /** @type {any} */ ctx) => scrubSecrets(await impl(ctx).billingFetch()),
  }),
  defineOp({
    name: 'epic.delegation_stats', kind: 'get', args: s.epicDelegationStatsGet,
    summary: 'PRDs queued vs inline edits for one Epic.',
    run: (/** @type {any} */ a, /** @type {any} */ ctx) => impl(ctx).delegationStats(a),
  }),
  defineOp({
    name: 'exchanges.list', kind: 'get', args: s.exchangesList,
    summary: 'Durable per-exchange log for a cwd (optionally one session).',
    run: (/** @type {any} */ a, /** @type {any} */ ctx) => impl(ctx).listExchanges(a),
  }),
  defineOp({
    name: 'models.catalog', kind: 'get', args: s.modelsCatalog,
    summary: 'Live model/effort catalog (force bypasses its cache).',
    run: (/** @type {any} */ a, /** @type {any} */ ctx) => impl(ctx).modelsCatalog(a),
  }),
  defineOp({
    name: 'transcript.page', kind: 'get', args: s.transcriptPage,
    summary: 'One page of a subscribed transcript by line range.',
    run: (/** @type {any} */ a, /** @type {any} */ ctx) => impl(ctx).transcriptPage(a),
  }),
  defineOp({
    name: 'transcript.usage', kind: 'get', args: s.transcriptUsageFor,
    summary: 'Token/cost usage for transcripts of the given session ids in a cwd.',
    run: (/** @type {any} */ a, /** @type {any} */ ctx) => impl(ctx).transcriptUsage(a),
  }),
  defineOp({
    name: 'app.status', kind: 'get', args: z.object({ cwd: z.string().min(1).max(4096).optional() }).strict(),
    summary: 'App version, seed status, home self-check, claude bin status, prereqs, and (with cwd) delegation readiness — read only, no self-heal.',
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => {
      const i = impl(ctx);
      const getBoot = ctx && ctx.deps && ctx.deps.getBootStatus;
      const boot = typeof getBoot === 'function' ? await section(getBoot) : {};
      const cwd = a.cwd || null;
      return {
        version: boot.version ?? null,
        claudeBinStatus: boot.claudeBin ?? null,
        homeSelfCheck: boot.homeSelfCheck ?? null,
        seedStatus: await section(() => i.seedStatus()),
        prereqs: await section(() => i.prereqs()),
        delegationReadiness: cwd ? await section(() => i.delegationReadiness({ cwd })) : null,
      };
    },
  }),
  defineOp({
    name: 'git.status', kind: 'get', args: s.gitStatus,
    summary: 'Git branch/ahead/behind/dirty summary for a cwd.',
    run: (/** @type {any} */ a, /** @type {any} */ ctx) => impl(ctx).gitStatus(a),
  }),
  defineOp({
    name: 'epic.changes', kind: 'get', args: s.epicChangesGet,
    summary: 'What an Epic changed (sessions + PRD sections).',
    run: (/** @type {any} */ a, /** @type {any} */ ctx) => impl(ctx).epicChanges(a),
  }),
  defineOp({
    name: 'scheduler.state', kind: 'get', args: EMPTY,
    summary: 'Scheduler queue state (cheap read, no reconcile).',
    run: (/** @type {any} */ _a, /** @type {any} */ ctx) => impl(ctx).scheduleState(),
  }),
  defineOp({
    name: 'scheduler.health', kind: 'get', args: EMPTY,
    summary: 'Scheduler poll/backoff/pause health and running jobs.',
    run: (/** @type {any} */ _a, /** @type {any} */ ctx) => impl(ctx).scheduleHealth(),
  }),
  defineOp({
    name: 'scheduler.log', kind: 'get', args: s.scheduleReadLog,
    summary: 'Read one job run log by slug + runId.',
    run: (/** @type {any} */ a, /** @type {any} */ ctx) => impl(ctx).scheduleLog(a),
  }),
  defineOp({
    name: 'scheduler.history', kind: 'get', args: z.object({ limit: z.number().int().min(1).max(1000).optional() }).strict(),
    summary: 'Last N finished scheduler jobs, newest first.',
    run: (/** @type {any} */ a, /** @type {any} */ ctx) => impl(ctx).scheduleHistory(a),
  }),
];
