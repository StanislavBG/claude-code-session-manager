'use strict';
/**
 * View agent ops — read-only ('get') grouped views over the IPC read channels no
 * other domain file covered. One op per area; args are a z.discriminatedUnion on
 * `what` with .strict() members (unknown what / missing arg -> 400 invalid_args).
 * Each `what` calls the SAME function its IPC handler calls: lazy require() for
 * modules without an Electron-bound instance; the rest come from ctx.deps.viewsImpl,
 * wired in index.cjs (forwarded by adminRouteRegistry.cjs).
 * SECRETS: every result runs through scrubSecrets; config.view refuses credential
 * files by basename. No op here scans ~/.claude/projects (no project-wide cwd scan).
 * Test seam: ctx.deps.viewsImpl overrides any function in defaultImpl().
 */
const path = require('path');
const { z } = require('zod');
const { defineOp } = require('../agentOps.cjs');
const { schemas: s } = require('../../../ipcSchemas.cjs');
const { scrubSecrets } = require('../scrubSecrets.cjs');

const M = '../../../';
function defaultImpl() {
  const notWired = (/** @type {string} */ n) => () => { throw new Error(`${n} not wired (main process only)`); };
  const cfg = () => require(M + 'config.cjs');
  const tele = () => require('../../telemetry/telemetryClient.cjs');
  return {
    // agents.view (agentsIpc.cjs / agentCliIpc.cjs)
    armory: (/** @type {any} */ a) => require('../../claude/agentArmory.cjs').buildArmory({
      cwd: a.cwd, deps: { bannedTools: [...require(M + 'scheduler.cjs').HEADLESS_DISALLOWED_TOOLS] },
    }),
    personaBody: (/** @type {any} */ a) => require(M + 'agentLibrary.cjs').getPersonaBody(a),
    resolveModel: (/** @type {any} */ a) => require('../../epic/epicSpawnPlan.cjs').resolveEpicTurnModel(a),
    resolveEffort: (/** @type {any} */ a) => require('../../claude/agentEffortResolve.cjs').resolveEpicEffort(a),
    modelInfo: (/** @type {any} */ a) => require('../../claude/effectiveModelInfo.cjs').resolveEffectiveModelInfo(a),
    agentCliDetect: (/** @type {any} */ a) => require('../../agent-cli/agentCliRegistry.cjs').detectAgentClis(a),
    // config.view (config.cjs)
    configExists: (/** @type {string} */ p) => cfg().exists(p),
    configListDir: (/** @type {string} */ p, /** @type {any} */ o) => cfg().listDir(p, o || {}),
    configReadJson: (/** @type {string} */ p) => cfg().readJson(p),
    configReadText: (/** @type {string} */ p, /** @type {any} */ o) => cfg().readText(p, o),
    configCanWrite: (/** @type {string} */ p, /** @type {any} */ o) => cfg().canWrite(p, o),
    configParseImports: (/** @type {string} */ p) => cfg().parseImports(p),
    // telemetry.view (telemetryIpc.cjs)
    otelStatus: () => require(M + 'otel.cjs').status(),
    otelConfigPath: () => require(M + 'otelSettings.cjs').storePath(),
    telemetryStatus: () => tele().status(),
    telemetryConfigPath: () => require('../../telemetry/telemetrySettings.cjs').storePath(),
    telemetryRecentRecords: () => tele().recentRecords(),
    // voice.view (voiceHotkey.cjs)
    voiceEngineStatus: notWired('voiceEngineStatus'),
    voiceTtsEnabled: () => require(M + 'voiceSettings.cjs').loadTtsEnabled(),
    voiceTurnDetector: () => require(M + 'voiceWizard.cjs').getTurnDetector(),
    voiceWizardState: () => require(M + 'voiceWizard.cjs').wizardState(),
    // web_remote.view (webRemote.cjs)
    webRemoteAuditTail: (/** @type {number|undefined} */ n) => require(M + 'webRemote.cjs').auditTail(n),
    webRemoteServicesList: () => require(M + 'webRemote.cjs').servicesList(),
    // scheduler.view
    lintQueue: () => require(M + 'queueOps.cjs').lintAll(),
    queueHealth: (/** @type {string|null} */ cwd) => require(M + 'scheduler.cjs').readQueueHealth(cwd),
    worktreeBase: () => require('../../scheduler/schedulerPaths.cjs').worktreeBase(),
    macroJobStatus: notWired('macroJobStatus'),
    supervisorLog: () => require(M + 'supervisor.cjs').readSupervisorLog(50),
    opsRetentionPreview: () => require('../../opsRetentionSettings.cjs').preview(),
    // feedback.view
    customerList: () => require('../../feedback-remote/customerFeedbackIpc.cjs').getClient().list(),
    ownerInfo: () => require('../../feedback-remote/customerFeedbackInbox.cjs').getOwnerInfo(),
    inboxList: (/** @type {any} */ o) => require('../../feedback-remote/customerFeedbackInbox.cjs').list(o),
    inboxImage: (/** @type {string} */ id, /** @type {number} */ i) =>
      require('../../feedback-remote/customerFeedbackInbox.cjs').readCachedImage(id, i),
    siteInboxImage: async (/** @type {any} */ p) => require('../../feedback-remote/siteFeedbackIpc.cjs')
      .redactSecrets(await require('../../feedback-remote/siteFeedbackService.cjs').getImage(p)),
    needsYouOpen: () => require('../../feedback-remote/needsYouStore.cjs').listNeedsYou({ status: 'open' }),
    // transcript.view (transcripts.cjs)
    transcriptPath: (/** @type {string} */ c, /** @type {string} */ u) => require(M + 'transcripts.cjs').transcriptPath(c, u),
    transcriptExists: (/** @type {string} */ c, /** @type {string} */ u) => require(M + 'transcripts.cjs').transcriptExists(c, u),
    transcriptReadRef: (/** @type {any} */ r) => require(M + 'transcripts.cjs').readRef(r),
    // mcp.view
    mcpStatus: notWired('mcpStatus'),
    mcpCheckServer: notWired('mcpCheckServer'),
    packsList: () => require('../../packs/packsIpc.cjs').listPacksForDisplay(),
    pluginsList: () => require(M + 'pluginInstall.cjs').listInstalled(),
    // desktop.view (desktopIpc.cjs readSettings default)
    desktopSettings: () => require('../../desktop/desktopSettings.cjs').readDesktopSettings(),
    // project.view
    engageRulesPath: notWired('engageRulesPath'),
    validatePath: (/** @type {string} */ p) => cfg().validatePath(p),
    artifactsWorktrees: (/** @type {string} */ cwd) => require('../../epic/artifactIpc.cjs').makeArtifactReaders({}).listWorktrees(cwd),
    gitFileStatus: (/** @type {string} */ cwd) => require(M + 'git.cjs').getFileStatus(cwd),
    worktreeDisabled: (/** @type {string} */ cwd) => require('../../epic/epicWorktreeProjectConfig.cjs').isEpicWorktreeDisabledForProject(cwd),
    taskSwitch: (/** @type {string} */ cwd) => require('../../tasks/taskSwitch.cjs').getTaskSwitch(cwd),
  };
}

/** @param {any} ctx */
function impl(ctx) {
  return { ...defaultImpl(), ...((ctx && ctx.deps && ctx.deps.viewsImpl) || {}) };
}

/** Basenames an agent may never read or list through config.view. */
const CREDENTIAL_NAME_RE = /^\.credentials\.json$|credential|secret|token|password|\.netrc$|^\.npmrc$|^\.env(\..*)?$|^id_(rsa|ed25519|ecdsa|dsa)|\.pem$|\.key$|device-keys|vault/i;

/** @param {string} p */
function refuseCredentialPath(p) {
  const base = path.basename(String(p).replace(/[\\/]+$/, ''));
  if (CREDENTIAL_NAME_RE.test(base)) throw new Error(`config.view refuses credential/secret path: ${base}`);
}

/** Member of a `what` union: base schema (zod object) + what literal, strict. @param {string} what @param {any} [base] */
function w(what, base) {
  const lit = { what: z.literal(what) };
  return (base ? base.extend(lit) : z.object(lit)).strict();
}

/** @param {[any, any, ...any[]]} members */
const union = (members) => z.discriminatedUnion('what', members);

const cwdArg = z.object({ cwd: z.string().min(1).max(4096) });

/** @param {string} name @param {string} summary @param {any} args @param {(a: any, i: any) => any} run */
function view(name, summary, args, run) {
  return defineOp({
    name, kind: 'get', summary, args,
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => scrubSecrets(await run(a, impl(ctx))),
  });
}

module.exports = [
  view('agents.view', 'Agent reads: what armory|persona_body|resolve_model|resolve_effort|model_info|cli_detect (as agents:* / agentCli:detect).',
    union([w('armory', s.agentsArmory), w('persona_body', s.agentsGetPersonaBody), w('resolve_model', s.agentsResolveEpicModel),
      w('resolve_effort', s.agentsResolveEpicEffort), w('model_info', s.agentsResolveModelInfo),
      w('cli_detect', z.object({ refresh: z.boolean().optional() }))]),
    (a, i) => {
      const { what, ...p } = a;
      if (what === 'armory') return i.armory(p);
      if (what === 'persona_body') return i.personaBody(p);
      if (what === 'resolve_model') return i.resolveModel(p);
      if (what === 'resolve_effort') return i.resolveEffort(p);
      if (what === 'model_info') return i.modelInfo(p);
      return i.agentCliDetect({ refresh: !!p.refresh });
    }),
  view('config.view', 'Config file reads: what exists|list_dir|read_json|read_text|can_write|parse_imports (as config:*); credential files are refused.',
    union([w('exists', s.configPath), w('list_dir', s.configListDir), w('read_json', s.configPath), w('read_text', s.configReadText),
      w('can_write', s.configCanWrite), w('parse_imports', s.configParseImports)]),
    async (a, i) => {
      if (a.what === 'exists') return i.configExists(a.path);
      if (a.what === 'can_write') return i.configCanWrite(a.path, { importedBy: a.importedBy });
      refuseCredentialPath(a.path);
      if (a.what === 'read_json') return i.configReadJson(a.path);
      if (a.what === 'read_text') return i.configReadText(a.path, { maxBytes: a.maxBytes });
      if (a.what === 'parse_imports') return i.configParseImports(a.path);
      const r = await i.configListDir(a.path, a.opts);
      // Never even name a credential file in a listing.
      if (Array.isArray(r)) return r.filter((e) => !CREDENTIAL_NAME_RE.test(String((e && (e.name || e.path)) || e).split(/[\\/]/).pop() || ''));
      return r;
    }),
  view('telemetry.view', 'Telemetry reads: what otel_status|otel_config_path|status|config_path|recent_records (as otel:* / telemetry:*).',
    union([w('otel_status'), w('otel_config_path'), w('status'), w('config_path'), w('recent_records')]),
    (a, i) => {
      if (a.what === 'otel_status') return i.otelStatus();
      if (a.what === 'otel_config_path') return i.otelConfigPath();
      if (a.what === 'status') return i.telemetryStatus();
      if (a.what === 'config_path') return i.telemetryConfigPath();
      return i.telemetryRecentRecords();
    }),
  view('voice.view', 'Voice reads: what engine_status|tts_enabled|turn_detector|wizard_state (as voice:*).',
    union([w('engine_status'), w('tts_enabled'), w('turn_detector'), w('wizard_state')]),
    (a, i) => {
      if (a.what === 'engine_status') return i.voiceEngineStatus();
      if (a.what === 'tts_enabled') return i.voiceTtsEnabled();
      if (a.what === 'turn_detector') return i.voiceTurnDetector();
      return i.voiceWizardState();
    }),
  view('web_remote.view', 'Web remote reads: what audit_tail (lines) | services_list (as webRemote:*); tokens and pairing codes stripped.',
    union([w('audit_tail', s.webRemoteAuditTail), w('services_list')]),
    (a, i) => (a.what === 'audit_tail' ? i.webRemoteAuditTail(a.lines) : i.webRemoteServicesList())),
  view('scheduler.view', 'Scheduler reads: what lint_queue|queue_health (cwd?)|worktree_base|macro_job_status (cwd)|supervisor_log|ops_retention_preview.',
    union([w('lint_queue'), w('queue_health', z.object({ cwd: z.string().min(1).max(4096).optional() })), w('worktree_base'),
      w('macro_job_status', s.macrosJobStatus), w('supervisor_log'), w('ops_retention_preview')]),
    (a, i) => {
      if (a.what === 'lint_queue') return i.lintQueue();
      if (a.what === 'queue_health') return i.queueHealth(a.cwd || null);
      if (a.what === 'worktree_base') return i.worktreeBase();
      if (a.what === 'macro_job_status') return i.macroJobStatus({ cwd: a.cwd });
      if (a.what === 'supervisor_log') return i.supervisorLog();
      return i.opsRetentionPreview();
    }),
  view('feedback.view', 'Feedback reads: what customer_list|owner_info|inbox_list|inbox_image|site_inbox_image|needs_you (as customerFeedback:* / siteFeedback:inbox-image / needsYou:list).',
    union([w('customer_list'), w('owner_info'), w('inbox_list', s.customerFeedbackInboxList), w('inbox_image', s.customerFeedbackInboxImage),
      w('site_inbox_image', s.siteFeedbackInboxImage), w('needs_you')]),
    async (a, i) => {
      const { what, ...p } = a;
      if (what === 'customer_list') return i.customerList();
      if (what === 'owner_info') return i.ownerInfo();
      if (what === 'inbox_list') return i.inboxList({ includeHidden: p.includeHidden });
      if (what === 'inbox_image') return i.inboxImage(p.id, p.index);
      if (what === 'site_inbox_image') return i.siteInboxImage(p);
      return { ok: true, items: await i.needsYouOpen() };
    }),
  view('transcript.view', 'Transcript reads: what path|exists (cwd, sessionUuid) | read_ref (filePath, byteOffset, byteLength).',
    union([w('path', s.transcriptPath), w('exists', s.transcriptPath), w('read_ref', s.transcriptReadRef)]),
    (a, i) => {
      const { what, ...p } = a;
      if (what === 'path') return i.transcriptPath(p.cwd, p.sessionUuid);
      if (what === 'exists') return i.transcriptExists(p.cwd, p.sessionUuid);
      return i.transcriptReadRef(p);
    }),
  view('mcp.view', 'MCP/extension reads: what status|check_server|packs|plugins (as mcp:* / packs:list / plugins:list).',
    union([w('status'), w('check_server', s.mcpCheckServer), w('packs'), w('plugins')]),
    (a, i) => {
      const { what, ...p } = a;
      if (what === 'status') return i.mcpStatus();
      if (what === 'check_server') {
        if (p.source === 'project') i.validatePath(p.cwd);
        return i.mcpCheckServer(p);
      }
      if (what === 'packs') return i.packsList();
      return i.pluginsList();
    }),
  view('desktop.view', 'FreeFall desktop reads: what settings (as desktop:get-settings).',
    union([w('settings')]),
    (_a, i) => ({ ok: true, settings: i.desktopSettings() })),
  view('project.view', 'Per-project reads: what engage_rules_path | artifacts_worktrees|git_file_status|worktree_disabled|task_switch (cwd).',
    union([w('engage_rules_path'), w('artifacts_worktrees', cwdArg), w('git_file_status', cwdArg), w('worktree_disabled', cwdArg),
      w('task_switch', cwdArg)]),
    (a, i) => {
      if (a.what === 'engage_rules_path') return i.engageRulesPath();
      if (a.what === 'git_file_status') return i.gitFileStatus(a.cwd);
      if (a.what === 'task_switch') {
        const entry = i.taskSwitch(a.cwd);
        if (!entry) return { ok: false, error: 'tasks:get-switch: invalid cwd' };
        return { ok: true, enabled: entry.enabled, changedAt: entry.changedAt, by: entry.by };
      }
      i.validatePath(a.cwd);
      if (a.what === 'artifacts_worktrees') return i.artifactsWorktrees(a.cwd);
      return { disabled: i.worktreeDisabled(a.cwd) };
    }),
];
