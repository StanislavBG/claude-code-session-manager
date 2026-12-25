'use strict';
/**
 * Action agent ops — scheduler buttons, app preview, tab watchers, guard
 * installs, prereq fixes. Each op calls the SAME exported function its IPC
 * handler calls (scheduler.cjs schedule:*, appPreviewIpc.cjs appPreview:*,
 * watchers.cjs watchers:*, delegationReadiness.installGuardHook for
 * app:install-*-guard, prereqs.runPrereqFix for app:prereqs-run-fix).
 * interrupt/continue call scheduler.remote.interruptJob/continueJob (no IPC
 * channel; the admin route uses the same methods).
 * schedule:write-prd is deliberately NOT an op (PRD authoring is API-only).
 * A result of { ok:false } throws => 500 op_failed.
 * Test seam: ctx.deps.actionsImpl overrides any function in defaultImpl().
 */
const { z } = require('zod');
const { defineOp } = require('../agentOps.cjs');
const { schemas } = require('../../../ipcSchemas.cjs');

const GUARDS = /** @type {const} */ (['prd-write-guard', 'destructive-git-guard', 'inline-implementation-guard', 'self-schedule-guard']);

function defaultImpl() {
  const sched = () => require('../../../scheduler.cjs');
  const preview = () => require('../../app-preview/appPreviewIpc.cjs');
  const watchers = () => require('../../../watchers.cjs').manager;
  return {
    runNow: () => sched().schedulerRunNow(),
    forceTick: () => sched().schedulerForceTick(),
    rescan: () => sched().schedulerRescan(),
    adoptPrd: (/** @type {any} */ a) => sched().schedulerAdoptPrd(a),
    setPrdDisposition: (/** @type {any} */ a) => sched().schedulerSetPrdDisposition(a),
    clearQueue: () => sched().schedulerClearQueue(),
    interruptJob: (/** @type {string} */ slug, /** @type {any} */ o) => sched().remote.interruptJob(slug, o),
    continueJob: (/** @type {string} */ slug, /** @type {any} */ o) => sched().remote.continueJob(slug, o),
    previewList: () => preview().getAppPreviewManager().list(),
    previewScripts: (/** @type {any} */ a) => preview().appPreviewScriptsFor(a),
    previewStart: (/** @type {any} */ a) => preview().startAppPreview(a),
    previewStop: (/** @type {string} */ epicId) => preview().getAppPreviewManager().stop(epicId),
    watcherList: (/** @type {any} */ a) => watchers().list(a),
    watcherAdd: (/** @type {any} */ a) => watchers().add(a),
    watcherRemove: (/** @type {any} */ a) => watchers().remove(a),
    watcherKillTab: (/** @type {any} */ a) => watchers().killTab(a),
    installGuard: (/** @type {string} */ g, /** @type {any} */ p) => require('../../epic/delegationReadiness.cjs').installGuardHook(g, p),
    prereqsFix: (/** @type {string} */ id) => require('../../prereqs.cjs').runPrereqFix(id),
  };
}

/** @param {any} ctx */
function impl(ctx) {
  return { ...defaultImpl(), ...((ctx && ctx.deps && ctx.deps.actionsImpl) || {}) };
}

/** @param {any} r @param {string} what */
function notFailed(r, what) {
  if (r && r.ok === false) throw new Error(r.error || r.message || `${what} failed`);
  return r;
}

const empty = z.object({}).strict();
const jobRef = z.object({ slug: schemas.scheduleSlug.shape.slug, cwd: z.string().min(1).max(4096).optional() }).strict();

/**
 * @param {string} name @param {'get'|'set'} kind @param {string} summary @param {any} args
 * @param {(d: any, a: any) => any} call @param {boolean} [humanQuote]
 */
function op(name, kind, summary, args, call, humanQuote) {
  return defineOp({
    name,
    kind,
    summary,
    args,
    ...(humanQuote === false ? { humanQuote: false } : {}),
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => notFailed(await call(impl(ctx), a), name),
  });
}

module.exports = [
  // ── scheduler ───────────────────────────────────────────────────────────
  op('scheduler.run_now', 'set', 'Run due PRD jobs now, clearing any pause (as schedule:run-now).', empty, (d) => d.runNow(), false),
  op('scheduler.force_tick', 'set', 'Fire pending jobs immediately, bypassing the load gate (as schedule:force-tick).', empty, (d) => d.forceTick(), false),
  op('scheduler.rescan', 'set', 'Re-scan PRD folders into the queue now (as schedule:rescan).', empty, (d) => d.rescan(), false),
  op('scheduler.adopt_prd', 'set', 'Adopt a quarantined PRD { slug } so it runs as a normal pending job (as schedule:adopt-prd).', schemas.scheduleSlug.strict(), (d, a) => d.adoptPrd(a), false),
  op('scheduler.set_disposition', 'set', 'Change a PRD wave disposition { slug, cwd?, disposition, dependsOn? } (as schedule:set-prd-disposition).', schemas.scheduleSetPrdDisposition.strict(), (d, a) => d.setPrdDisposition(a)),
  op('scheduler.clear_queue', 'set', 'Archive every non-running PRD and clear it from the queue (as schedule:clear-queue).', empty, (d) => d.clearQueue()),
  op('scheduler.interrupt_job', 'set', 'Interrupt a RUNNING job { slug, cwd? }; it waits for continue (remote.interruptJob).', jobRef, (d, a) => d.interruptJob(a.slug, { cwd: a.cwd, source: 'agent-op' })),
  op('scheduler.continue_job', 'set', 'Continue an interrupted job { slug, cwd? } in the same session, except a mission job, which is queued again (remote.continueJob).', jobRef, (d, a) => d.continueJob(a.slug, { cwd: a.cwd })),
  // ── app preview ─────────────────────────────────────────────────────────
  op('preview.list', 'get', 'List running/failed app previews (as appPreview:list).', empty, (d) => d.previewList()),
  op('preview.scripts', 'get', 'List runnable npm scripts for an active Epic { cwd, epicId } (as appPreview:scripts).', schemas.appPreviewScripts.strict(), (d, a) => d.previewScripts(a)),
  op('preview.start', 'set', 'Start an app preview { cwd, epicId, script } in the Epic worktree (as appPreview:start).', schemas.appPreviewStart.strict(), (d, a) => d.previewStart(a), false),
  op('preview.stop', 'set', 'Stop an Epic app preview { epicId } (as appPreview:stop).', schemas.appPreviewStop.strict(), (d, a) => d.previewStop(a.epicId), false),
  // ── tab watchers ────────────────────────────────────────────────────────
  op('watcher.list', 'get', 'List a tab\'s watcher processes { tabId } (as watchers:list).', schemas.watchersList.strict(), (d, a) => d.watcherList(a)),
  op('watcher.add', 'set', 'Start a watcher command for a tab { tabId, label?, command, cwd? } — validated by watchers.cjs (as watchers:add).', schemas.watchersAdd.strict(), (d, a) => d.watcherAdd(a)),
  op('watcher.remove', 'set', 'Stop one watcher { watcherId } (as watchers:remove).', schemas.watchersRemove.strict(), (d, a) => d.watcherRemove(a), false),
  op('watcher.kill_tab', 'set', 'Stop every watcher of a tab { tabId } (as watchers:kill-tab).', schemas.watchersKillTab.strict(), (d, a) => d.watcherKillTab(a), false),
  // ── setup ───────────────────────────────────────────────────────────────
  op('guard.install', 'set', 'Install one guard hook { guard, cwd } into the project root (as app:install-<guard>).', z.object({ guard: z.enum(GUARDS), cwd: z.string().min(1).max(4096) }).strict(), (d, a) => d.installGuard(a.guard, { cwd: a.cwd })),
  op('app.prereqs_fix', 'set', 'Run one prereq\'s fix command in a terminal { id } — command comes from a fresh probe (as app:prereqs-run-fix).', z.object({ id: z.string().min(1).max(128) }).strict(), (d, a) => d.prereqsFix(a.id)),
];

module.exports.GUARDS = GUARDS;
