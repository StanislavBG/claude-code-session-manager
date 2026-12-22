'use strict';
/**
 * Remaining write ops — the IPC write channels no other domain file covered.
 * Every op calls the SAME function its IPC handler calls:
 *   lazy require() for modules with no Electron dependency; Electron-bound ones come
 *   from ctx.deps.remainingImpl, wired in index.cjs (forwarded by adminRouteRegistry.cjs).
 * A result with ok:false throws (-> 500 op_failed with the reason).
 * Test seam: ctx.deps.remainingImpl overrides any function in defaultImpl().
 */
const { z } = require('zod');
const { defineOp } = require('../agentOps.cjs');
const { schemas } = require('../../../ipcSchemas.cjs');

function defaultImpl() {
  const notWired = (/** @type {string} */ n) => () => { throw new Error(`${n} not wired (main process only)`); };
  return {
    takeBundledPersona: (/** @type {string} */ name, /** @type {any} */ emit) =>
      require('../../../agentsIpc.cjs').takeBundledPersonaAndNotify(name, emit),
    dismissPersonaUpgrade: (/** @type {string} */ name, /** @type {number} */ v, /** @type {any} */ emit) =>
      require('../../../agentsIpc.cjs').dismissPersonaUpgradeAndNotify(name, v, emit),
    retirePersona: (/** @type {string} */ name, /** @type {any} */ emit) =>
      require('../../../agentsIpc.cjs').retirePersonaAndNotify(name, emit),
    dismissPersonaRetire: (/** @type {string} */ name, /** @type {any} */ emit) =>
      require('../../../agentsIpc.cjs').dismissPersonaRetireAndNotify(name, emit),
    resetDefaultConfig: (/** @type {any} */ emit) => require('../../../agentsIpc.cjs').resetDefaultConfigAndNotify(emit),
    telemetryFlush: () => require('../../telemetry/telemetryClient.cjs').flush('manual'),
    feedbackSetStatus: (/** @type {string} */ id, /** @type {string} */ status, /** @type {string|undefined} */ note) =>
      require('../../feedback-remote/customerFeedbackInbox.cjs').setStatus(id, status, note),
    submitFeedback: (/** @type {any} */ p) => require('../../feedback-remote/customerFeedbackIpc.cjs').submitFeedback(p),
    validatePath: (/** @type {string} */ p) => require('../../../config.cjs').validatePath(p),
    refreshAgentSnapshot: (/** @type {any} */ a) => require('../../epic/epicAgentRefresh.cjs').refreshEpicAgentSnapshot(a),
    createWorktree: (/** @type {string} */ cwd, /** @type {string} */ epicId) =>
      require('../../epic/epicWorktreeMint.cjs').createEpicWorktreeViaIpc(cwd, epicId),
    voiceSetTts: async (/** @type {boolean} */ enabled) => {
      await require('../../../voiceSettings.cjs').saveTtsEnabled(enabled);
      return { ok: true, ttsEnabled: enabled };
    },
    voiceSetTurnDetector: (/** @type {any} */ s) => require('../../../voiceWizard.cjs').setTurnDetector(s),
    voiceSetSubmit: (/** @type {any} */ s) => require('../../../voiceSettings.cjs').saveSubmit(s),
    voiceWizardComplete: () => require('../../../voiceWizard.cjs').wizardComplete(),
    desktopInstall: () => require('../../desktop/freefallInstall.cjs').ensureInstalled(),
    desktopRemove: (/** @type {any} */ o) => require('../../desktop/desktopCleanup.cjs').removeDesktopControl(o || {}),
    desktopSetSettings: (/** @type {any} */ p, /** @type {any} */ o) => require('../../desktop/desktopSettings.cjs').applyDesktopSettings(p, o || {}),
    testFireHook: notWired('testFireHook'),
    docEditInSession: notWired('docEditInSession'),
    pluginAbort: notWired('pluginAbort'),
    voiceInstallEngine: notWired('voiceInstallEngine'),
    voiceSetEngine: notWired('voiceSetEngine'),
    updaterCheck: notWired('updaterCheck'),
    updaterInstall: notWired('updaterInstall'),
    updaterCancelDeferred: notWired('updaterCancelDeferred'),
  };
}

/** @param {any} ctx */
function impl(ctx) {
  return { ...defaultImpl(), ...((ctx && ctx.deps && ctx.deps.remainingImpl) || {}) };
}

/** @param {any} ctx @returns {(ch: string, p: any) => void} */
function emitter(ctx) {
  const send = ctx && ctx.deps && ctx.deps.sendToRenderer;
  return (ch, p) => { if (typeof send === 'function') send(ch, p); };
}

/** ok:false -> throw with the reason, else pass the result through. @param {any} r */
function okOrThrow(r) {
  if (r && typeof r === 'object' && r.ok === false) throw new Error(String(r.reason || r.error || 'failed'));
  return r;
}

const none = z.object({}).strict();

module.exports = [
  defineOp({
    name: 'persona.take_bundled', kind: 'set',
    summary: 'Adopt the bundled persona seed over the global persona (as agents:take-bundled-persona).',
    args: schemas.agentsTakeBundledPersona,
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => okOrThrow(await impl(ctx).takeBundledPersona(a.name, emitter(ctx))),
  }),
  defineOp({
    name: 'persona.dismiss_upgrade', kind: 'set', humanQuote: false,
    summary: 'Dismiss the persona upgrade notice for one bundled version (as agents:dismiss-persona-upgrade).',
    args: schemas.agentsDismissPersonaUpgrade,
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) =>
      okOrThrow(await impl(ctx).dismissPersonaUpgrade(a.name, a.bundledVersion, emitter(ctx))),
  }),
  defineOp({
    name: 'persona.retire', kind: 'set',
    summary: 'Back up + remove a retired/optional persona (as agents:retire-persona).',
    args: schemas.agentsRetirePersona,
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => okOrThrow(await impl(ctx).retirePersona(a.name, emitter(ctx))),
  }),
  defineOp({
    name: 'persona.dismiss_retire', kind: 'set', humanQuote: false,
    summary: 'Keep mine: dismiss the retire notice for one persona (as agents:dismiss-persona-retire).',
    args: schemas.agentsDismissPersonaRetire,
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => okOrThrow(await impl(ctx).dismissPersonaRetire(a.name, emitter(ctx))),
  }),
  defineOp({
    name: 'persona.reset_default_config', kind: 'set',
    summary: 'Retire every unedited retired/optional persona (as agents:reset-default-config).',
    args: schemas.agentsResetDefaultConfig,
    run: async (/** @type {any} */ _a, /** @type {any} */ ctx) => okOrThrow(await impl(ctx).resetDefaultConfig(emitter(ctx))),
  }),
  defineOp({
    name: 'telemetry.flush', kind: 'set', humanQuote: false,
    summary: 'Flush queued anonymous telemetry now (as telemetry:flush-now).',
    args: none,
    run: async (/** @type {any} */ _a, /** @type {any} */ ctx) => okOrThrow(await impl(ctx).telemetryFlush()),
  }),
  defineOp({
    name: 'feedback.customer_set_status', kind: 'set',
    summary: 'Set an owner customer-feedback inbox item status (as customerFeedback:inbox-set-status).',
    args: schemas.customerFeedbackInboxSetStatus,
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => okOrThrow(await impl(ctx).feedbackSetStatus(a.id, a.status, a.note)),
  }),
  defineOp({
    name: 'feedback.customer_submit', kind: 'set',
    summary: 'Send feedback to the Session Manager maintainers {goal (≤120 chars), description (≤5000 chars), tag: bug|feature|discussion}.',
    args: z.object({
      goal: z.string().min(1).max(120),
      description: z.string().min(1).max(5000),
      tag: z.enum(['bug', 'feature', 'discussion']),
    }).strict(),
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => {
      const { redactHome } = require('../../feedback-remote/customerFeedbackAdminRoutes.cjs');
      const r = okOrThrow(await impl(ctx).submitFeedback({ title: redactHome(a.goal), body: redactHome(a.description), tag: a.tag, imagePaths: [] }));
      return { ...(r && typeof r === 'object' ? r : {}), say: 'Sent to the Session Manager maintainers.' };
    },
  }),
  defineOp({
    name: 'epic.refresh_snapshot', kind: 'set',
    summary: "Re-stamp an Epic's AgentSnapshot from its current persona (as epic:refresh-agent-snapshot).",
    args: schemas.epicRefreshAgentSnapshot,
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => {
      const d = impl(ctx);
      d.validatePath(a.cwd);
      return okOrThrow(await d.refreshAgentSnapshot({ cwd: a.cwd, epicId: a.epicId }));
    },
  }),
  defineOp({
    name: 'epic.create_worktree', kind: 'set',
    summary: 'Create the git worktree for an Epic (as promptSessions:create-worktree).',
    args: schemas.promptSessionsCreateWorktree,
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => okOrThrow(await impl(ctx).createWorktree(a.cwd, a.epicId)),
  }),
  defineOp({
    name: 'updater.check', kind: 'set', humanQuote: false,
    summary: 'Check for an app update now; returns the updater status (as updater:check).',
    args: none,
    run: async (/** @type {any} */ _a, /** @type {any} */ ctx) => okOrThrow(await impl(ctx).updaterCheck()),
  }),
  defineOp({
    name: 'updater.install', kind: 'set',
    summary: 'Install a downloaded update and restart the app (as updater:install). Replies before the app quits.',
    args: z.object({ force: z.boolean().default(false) }).strict(),
    run: (/** @type {any} */ a, /** @type {any} */ ctx) => {
      const d = impl(ctx);
      // Reply first; the install (which may quit the app) runs on the next tick.
      setImmediate(() => {
        try { d.updaterInstall({ force: a.force }); } catch (e) { console.warn(`[agentOps] updater.install: ${e instanceof Error ? e.message : e}`); }
      });
      return { ok: true, quitting: true };
    },
  }),
  defineOp({
    name: 'updater.cancel_deferred', kind: 'set', humanQuote: false,
    summary: 'Cancel a deferred (wait-until-idle) update install (as updater:cancel-deferred).',
    args: none,
    run: async (/** @type {any} */ _a, /** @type {any} */ ctx) => okOrThrow(await impl(ctx).updaterCancelDeferred()),
  }),
  defineOp({
    name: 'plugin.abort', kind: 'set', humanQuote: false,
    summary: 'Abort a stuck plugin install (as plugins:abort).',
    args: schemas.pluginsAbort,
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => okOrThrow(await impl(ctx).pluginAbort(a)),
  }),
  defineOp({
    name: 'voice.set_engine', kind: 'set',
    summary: 'Choose the speech engine (as voice:set-engine).',
    args: schemas.voiceSetEngine,
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => okOrThrow(await impl(ctx).voiceSetEngine(a)),
  }),
  defineOp({
    name: 'voice.install_engine', kind: 'set',
    summary: 'Download and install the local speech engine (as voice:install-engine).',
    args: none,
    run: async (/** @type {any} */ _a, /** @type {any} */ ctx) => okOrThrow(await impl(ctx).voiceInstallEngine()),
  }),
  defineOp({
    name: 'voice.set_tts', kind: 'set',
    summary: 'Turn text-to-speech on or off (as voice:set-tts-enabled).',
    args: z.object({ enabled: z.boolean() }).strict(),
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => okOrThrow(await impl(ctx).voiceSetTts(a.enabled)),
  }),
  defineOp({
    name: 'voice.set_turn_detector', kind: 'set',
    summary: 'Set the voice turn detector (as voice:set-turn-detector).',
    args: schemas.voiceSetTurnDetector,
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => okOrThrow(await impl(ctx).voiceSetTurnDetector(a)),
  }),
  defineOp({
    name: 'voice.set_submit', kind: 'set',
    summary: 'Set voice auto-send: autoSubmit, delayMs 1000-30000, onMicStop send|keep|cancel (as voice:set-submit).',
    args: schemas.voiceSetSubmit,
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => okOrThrow(await impl(ctx).voiceSetSubmit(a)),
  }),
  defineOp({
    name: 'voice.wizard_complete', kind: 'set',
    summary: 'Mark the voice setup wizard complete (as voice:wizard-complete).',
    args: none,
    run: async (/** @type {any} */ _a, /** @type {any} */ ctx) => okOrThrow(await impl(ctx).voiceWizardComplete()),
  }),
  defineOp({
    name: 'doc.edit_in_session', kind: 'set',
    summary: 'Run a doc edit inside a live chat session (as docedit:run-in-session); the result arrives on the renderer.',
    args: schemas.docEditRunInSession,
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => {
      await impl(ctx).docEditInSession(a);
      return { ok: true };
    },
  }),
  defineOp({
    name: 'hook.test_fire', kind: 'set',
    summary: 'Test-fire a hook command with a fake event payload (as app:test-fire-hook; the human still confirms a dialog).',
    args: schemas.appTestFireHook,
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => {
      const r = await impl(ctx).testFireHook(a);
      if (r && r.exitCode === -1 && r.durationMs === 0) throw new Error(String(r.stderr || 'hook test-fire refused'));
      return r;
    },
  }),
  defineOp({
    name: 'desktop.install', kind: 'set',
    summary: 'Install the desktop-control companion (as desktop:install).',
    args: none,
    run: async (/** @type {any} */ _a, /** @type {any} */ ctx) => okOrThrow(await impl(ctx).desktopInstall()),
  }),
  defineOp({
    name: 'desktop.set_settings', kind: 'set',
    summary: 'Change desktop-control settings (as desktop:set-settings).',
    args: schemas.desktopSetSettings,
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => okOrThrow(await impl(ctx).desktopSetSettings(a, ctx && ctx.deps && ctx.deps.desktopApplyOpts)),
  }),
  defineOp({
    name: 'desktop.remove', kind: 'set',
    summary: 'Stop desktop control and delete everything FreeFall left on this machine (as desktop:remove). Returns { ok, removed, failed }.',
    args: none,
    // A partial removal (failed[] non-empty) is still returned, not thrown.
    run: async (/** @type {any} */ _a, /** @type {any} */ ctx) => {
      const r = await impl(ctx).desktopRemove(ctx && ctx.deps && ctx.deps.desktopRemoveOpts);
      if (r && r.ok === false && r.reason) throw new Error(String(r.reason));
      return r;
    },
  }),
];
