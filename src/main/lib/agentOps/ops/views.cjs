'use strict';
/**
 * View agent ops — read-only ('get') grouped views over the IPC read channels no
 * other domain file covered. One op per area; args are a z.discriminatedUnion on
 * `what` with .strict() members (unknown what / missing arg -> 400 invalid_args).
 * Each `what` calls the SAME function its IPC handler calls: lazy require() for
 * modules without an Electron-bound instance; the rest come from ctx.deps.viewsImpl,
 * wired in index.cjs (forwarded by adminRouteRegistry.cjs).
 * SENSITIVE: config.view, transcript.view, mcp.view refuse callers without an interactive Epic (403).
 * SECRETS: every result runs through scrubSecrets; config.view fails closed: real paths only
 * under ~/.claude/, <ctx.cwd>/.claude/ or a CLAUDE.md/AGENTS.md/.mcp.json at <ctx.cwd> (any depth) or directly in ~ (null cwd: ~/.claude/ only), never a credential name;
 * read_json answers { data } with env|environment|headers|auth|credentials|secrets subtrees redacted; read_text is .md only. No op here scans ~/.claude/projects (no project-wide cwd scan).
 * Test seam: ctx.deps.viewsImpl overrides any function in defaultImpl().
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { z } = require('zod');
const { defineOp } = require('../agentOps.cjs');
const { schemas: s } = require('../../../ipcSchemas.cjs');
const { scrubSecrets, scrubText, scrubDeep, redactValues } = require('../scrubSecrets.cjs');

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
    missions: (/** @type {any} */ a) => require('../../persona-macro/missionLibrary.cjs').listMissions(a),
    contextStart: (/** @type {any} */ a) => require('../../claude/contextStart.cjs').readContextStart(a),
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
    voiceSubmit: () => require(M + 'voiceSettings.cjs').loadSubmit(),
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
    pluginsList: () => require(M + 'pluginInstall.cjs').listInstalled(undefined, { strict: true }),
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

/** Basenames an agent may never read or list through config.view (checked on the REAL path). */
const CREDENTIAL_NAME_RE = /^\.credentials\.json$|credential|secret|token|password|\.netrc$|^\.npmrc$|^\.env(\..*)?$|^id_(rsa|ed25519|ecdsa|dsa)(\.pub)?$|\.pem$|\.key$|device-keys|vault|hosts\.yml/i;
const ROOT_FILES = new Set(['CLAUDE.md', 'AGENTS.md', '.mcp.json']);

/** realpath; a missing path resolves via its nearest existing ancestor. @param {string} p */
function realResolve(p) {
  const abs = path.resolve(String(p).replace(/^~(?=$|[\\/])/, os.homedir()));
  /** @type {string[]} */
  const tail = [];
  let cur = abs;
  for (;;) {
    try { return path.join(fs.realpathSync(cur), ...tail); } catch { /* walk up */ }
    const up = path.dirname(cur);
    if (up === cur) return abs;
    tail.unshift(path.basename(cur));
    cur = up;
  }
}

/** @param {string} child @param {string} root */
const within = (child, root) => child === root || child.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/** True when a real path is allowed (fail closed). @param {string} real @param {string|null} cwd */
function realAllowed(real, cwd) {
  if (CREDENTIAL_NAME_RE.test(path.basename(real))) return false;
  const home = realResolve(os.homedir());
  const proj = cwd ? realResolve(cwd) : null;
  if (within(real, path.join(home, '.claude'))) return true;
  if (!proj) return false;
  if (within(real, path.join(proj, '.claude'))) return true;
  if (!ROOT_FILES.has(path.basename(real))) return false;
  return within(real, proj) || path.dirname(real) === home;
}

/** Resolve + guard a config.view path; returns the real path. @param {string} p @param {string|null} cwd */
function guardPath(p, cwd) {
  const real = realResolve(p);
  if (!realAllowed(real, cwd)) throw new Error('path_not_allowed');
  return real;
}

/** @param {any} r @param {string|null} cwd */
function filterListing(r, cwd) {
  /** @param {any} e */
  const ok = (e) => {
    const n = String((e && (e.name || e.path)) || e);
    if (CREDENTIAL_NAME_RE.test(n.split(/[\\/]/).pop() || '')) return false;
    if (e && e.path) { try { return realAllowed(realResolve(e.path), cwd); } catch { return false; } }
    return true;
  };
  if (Array.isArray(r)) return r.filter(ok);
  if (r && Array.isArray(r.entries)) return { ...r, entries: r.entries.filter(ok) };
  return r;
}

/** read_json answers { data } only — never raw text. @param {any} r */
function redactJson(r) {
  if (!r || typeof r !== 'object' || r.parseError) return { data: null };
  return { data: redactValues(r.data) };
}

/** Drop imports whose real path is outside the allowed roots. @param {any} r @param {string|null} cwd */
function filterImports(r, cwd) {
  if (!r || !Array.isArray(r.imports)) return r;
  /** @param {any} e */
  const ok = (e) => { try { return realAllowed(realResolve(String(e && e.path)), cwd); } catch { return false; } };
  return { ...r, imports: r.imports.filter(ok) };
}

/** @param {any} r */
function redactText(r) {
  if (typeof r === 'string') return scrubText(r);
  if (r && typeof r === 'object' && typeof r.text === 'string') return { ...r, text: scrubText(r.text) };
  return r;
}

/** Member of a `what` union: base schema (zod object) + what literal, strict. @param {string} what @param {any} [base] */
function w(what, base) {
  const lit = { what: z.literal(what) };
  return (base ? base.extend(lit) : z.object(lit)).strict();
}

/** @param {[any, any, ...any[]]} members */
const union = (members) => z.discriminatedUnion('what', members);

const cwdArg = z.object({ cwd: z.string().min(1).max(4096) });

/**
 * `restore` puts back a non-secret field scrubSecrets drops by key name; it must copy a checked type, never a string.
 * @param {string} name @param {string} summary @param {any} args @param {(a: any, i: any, ctx: any) => any} run
 * @param {boolean} [sensitive] @param {(a: any, raw: any, scrubbed: any) => any} [restore]
 */
function view(name, summary, args, run, sensitive = false, restore = (_a, _raw, scrubbed) => scrubbed) {
  return defineOp({
    name, kind: 'get', summary, args, sensitive,
    run: async (/** @type {any} */ a, /** @type {any} */ ctx) => {
      const raw = await run(a, impl(ctx), ctx);
      return restore(a, raw, scrubSecrets(raw));
    },
  });
}

module.exports = [
  view('agents.view', 'Agent reads: what armory|missions|context_start|persona_body|resolve_model|resolve_effort|model_info|cli_detect (as agents:* / agentCli:detect).',
    union([w('armory', s.agentsArmory), w('missions', s.agentsListMissions), w('context_start', s.agentsContextStart),
      w('persona_body', s.agentsGetPersonaBody), w('resolve_model', s.agentsResolveEpicModel),
      w('resolve_effort', s.agentsResolveEpicEffort), w('model_info', s.agentsResolveModelInfo),
      w('cli_detect', z.object({ refresh: z.boolean().optional() }))]),
    (a, i) => {
      const { what, ...p } = a;
      if (what === 'armory') return i.armory(p);
      if (what === 'missions') return i.missions(p);
      if (what === 'context_start') return i.contextStart(p);
      if (what === 'persona_body') return i.personaBody(p);
      if (what === 'resolve_model') return i.resolveModel(p);
      if (what === 'resolve_effort') return i.resolveEffort(p);
      if (what === 'model_info') return i.modelInfo(p);
      return i.agentCliDetect({ refresh: !!p.refresh });
    }, false, (a, raw, out) => (
      // context_start `tokens` is a count, not a credential.
      a.what === 'context_start' && raw && typeof raw.tokens === 'number' ? { ...out, tokens: raw.tokens } : out)),
  view('config.view', 'Config file reads: what exists|list_dir|read_json|read_text|can_write|parse_imports (as config:*); credential files are refused.',
    union([w('exists', s.configPath), w('list_dir', s.configListDir), w('read_json', s.configPath), w('read_text', s.configReadText),
      w('can_write', s.configCanWrite), w('parse_imports', s.configParseImports)]),
    async (a, i, ctx) => {
      const cwd = (ctx && ctx.cwd) || null;
      const p = guardPath(a.path, cwd);
      if (a.what === 'exists') return i.configExists(p);
      if (a.what === 'can_write') return i.configCanWrite(p, { importedBy: a.importedBy });
      if (a.what === 'read_json') return redactJson(await i.configReadJson(p));
      if (a.what === 'read_text') {
        if (!/\.md$/i.test(p)) throw new Error('path_not_allowed');
        return redactText(await i.configReadText(p, { maxBytes: a.maxBytes }));
      }
      if (a.what === 'parse_imports') return filterImports(await i.configParseImports(p), cwd);
      return filterListing(await i.configListDir(p, a.opts), cwd);
    }, true),
  view('telemetry.view', 'Telemetry reads: what otel_status|otel_config_path|status|config_path|recent_records (as otel:* / telemetry:*).',
    union([w('otel_status'), w('otel_config_path'), w('status'), w('config_path'), w('recent_records')]),
    (a, i) => {
      if (a.what === 'otel_status') return i.otelStatus();
      if (a.what === 'otel_config_path') return i.otelConfigPath();
      if (a.what === 'status') return i.telemetryStatus();
      if (a.what === 'config_path') return i.telemetryConfigPath();
      return i.telemetryRecentRecords();
    }),
  view('voice.view', 'Voice reads: what engine_status|tts_enabled|turn_detector|submit|wizard_state (as voice:*).',
    union([w('engine_status'), w('tts_enabled'), w('turn_detector'), w('submit'), w('wizard_state')]),
    (a, i) => {
      if (a.what === 'engine_status') return i.voiceEngineStatus();
      if (a.what === 'tts_enabled') return i.voiceTtsEnabled();
      if (a.what === 'turn_detector') return i.voiceTurnDetector();
      if (a.what === 'submit') return i.voiceSubmit();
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
    async (a, i) => {
      const { what, ...p } = a;
      if (what === 'path') return i.transcriptPath(p.cwd, p.sessionUuid);
      if (what === 'exists') return i.transcriptExists(p.cwd, p.sessionUuid);
      return scrubDeep(await i.transcriptReadRef(p));
    }, true),
  view('mcp.view', 'MCP/extension reads: what status|check_server|packs|plugins (as mcp:* / packs:list / plugins:list).',
    union([w('status'), w('check_server', s.mcpCheckServer), w('packs'), w('plugins')]),
    async (a, i) => {
      const { what, ...p } = a;
      if (what === 'status') return scrubDeep(await i.mcpStatus());
      if (what === 'check_server') {
        if (p.source === 'project') i.validatePath(p.cwd);
        return scrubDeep(await i.mcpCheckServer(p));
      }
      if (what === 'packs') return i.packsList();
      return i.pluginsList();
    }, true),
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
