const { contextBridge, ipcRenderer } = require('electron');

/** Forward only the defined addressing keys of a memory target. */
function memoryTarget(target) {
  const out = {};
  if (!target || typeof target !== 'object') return out;
  if (target.workspace) out.workspace = target.workspace;
  if (target.cwd) out.cwd = target.cwd;
  if (target.agent) out.agent = target.agent;
  return out;
}

contextBridge.exposeInMainWorld('api', {
  app: {
    version: () => ipcRenderer.invoke('app:version'),
    homeDir: () => ipcRenderer.invoke('app:home-dir'),
    cwd: () => ipcRenderer.invoke('app:cwd'),
    engageRulesPath: () => ipcRenderer.invoke('app:engage-rules-path'),
    pickDirectory: () => ipcRenderer.invoke('app:pick-directory'),
    createProjectFolder: (parentDir, name) => ipcRenderer.invoke('app:create-project-folder', { parentDir, name }),
    gitBranch: (cwd) => ipcRenderer.invoke('app:git-branch', { cwd }),
    rebootApp: (opts) => ipcRenderer.send('app:reboot-app', opts),
    archiveProject: (encoded) => ipcRenderer.invoke('app:archive-project', { encoded }),
    testFireHook: (args) => ipcRenderer.invoke('app:test-fire-hook', args),
    // F7: lets the renderer suppress the wizard auto-trigger under SM_E2E=1.
    isE2E: () => ipcRenderer.invoke('app:is-e2e'),
    // `--simple` CLI flag → { simple, cwd }. Renderer reads once on mount to
    // boot a stripped single-terminal layout in the launch directory.
    launchMode: () => ipcRenderer.invoke('app:launch-mode'),
    // Boot diagnostics (v0.10.1) — renderer polls at mount to surface
    // missing-claude-bin / home-symlink-mismatch as toasts.
    claudeBinStatus: () => ipcRenderer.invoke('app:claude-bin-status'),
    prereqs: () => ipcRenderer.invoke('app:prereqs'),
    prereqsRunFix: (id) => ipcRenderer.invoke('app:prereqs-run-fix', id),
    homeSelfCheck: () => ipcRenderer.invoke('app:home-self-check'),
    seedStatus: () => ipcRenderer.invoke('app:seed-status'),
    delegationReadiness: (cwd) => ipcRenderer.invoke('app:delegation-readiness', { cwd }),
    installPrdWriteGuard: (cwd) => ipcRenderer.invoke('app:install-prd-write-guard', { cwd }),
    installDestructiveGitGuard: (cwd) => ipcRenderer.invoke('app:install-destructive-git-guard', { cwd }),
    installInlineImplementationGuard: (cwd) => ipcRenderer.invoke('app:install-inline-implementation-guard', { cwd }),
    installSelfScheduleGuard: (cwd) => ipcRenderer.invoke('app:install-self-schedule-guard', { cwd }),
    onNewSession: (handler) => {
      const listener = () => handler();
      ipcRenderer.on('app:new-session', listener);
      return () => ipcRenderer.removeListener('app:new-session', listener);
    },
    onRebootSession: (handler) => {
      const listener = () => handler();
      ipcRenderer.on('app:reboot-session', listener);
      return () => ipcRenderer.removeListener('app:reboot-session', listener);
    },
    onOpenFreeHour: (handler) => {
      const listener = () => handler();
      ipcRenderer.on('app:open-free-hour', listener);
      return () => ipcRenderer.removeListener('app:open-free-hour', listener);
    },
    // Fired by POST /admin/projects/create on a fresh create (projectCreate.cjs defaultNotifyRenderer).
    onProjectCreated: (handler) => {
      const listener = (_e, payload) => handler({ cwd: payload?.cwd });
      ipcRenderer.on('projects:created', listener);
      return () => ipcRenderer.removeListener('projects:created', listener);
    },
  },
  pty: {
    spawn: (payload) => ipcRenderer.invoke('pty:spawn', payload),
    write: (payload) => ipcRenderer.send('pty:write', payload),
    resize: (payload) => ipcRenderer.send('pty:resize', payload),
    kill: (tabId) => ipcRenderer.send('pty:kill', tabId),
    alive: (tabIds) => ipcRenderer.invoke('pty:alive', { tabIds }),
    onData: (tabId, handler) => {
      const channel = `pty:data:${tabId}`;
      const listener = (_e, data) => handler(data);
      ipcRenderer.on(channel, listener);
      return () => ipcRenderer.removeListener(channel, listener);
    },
    onExit: (tabId, handler) => {
      const channel = `pty:exit:${tabId}`;
      const listener = (_e, info) => handler(info);
      ipcRenderer.on(channel, listener);
      return () => ipcRenderer.removeListener(channel, listener);
    },
    onWriteError: (handler) => {
      const listener = (_e, payload) => handler(payload);
      ipcRenderer.on('pty:write-error', listener);
      return () => ipcRenderer.removeListener('pty:write-error', listener);
    },
  },
  transcripts: {
    subscribe: (payload) => ipcRenderer.invoke('transcript:subscribe', payload),
    unsubscribe: (tabId) => ipcRenderer.invoke('transcript:unsubscribe', { tabId }),
    closeTab: (tabId) => ipcRenderer.invoke('transcript:close', { tabId }),
    buffer: (tabId) => ipcRenderer.invoke('transcript:buffer', { tabId }),
    page: (tabId, startLine, endLine) =>
      ipcRenderer.invoke('transcript:page', { tabId, startLine, endLine }),
    readRef: (ref) => ipcRenderer.invoke('transcript:readRef', ref),
    pathFor: (cwd, sessionUuid) =>
      ipcRenderer.invoke('transcript:path', { cwd, sessionUuid }),
    exists: (cwd, sessionUuid) =>
      ipcRenderer.invoke('transcript:exists', { cwd, sessionUuid }),
    usageFor: (cwd, sessionIds) =>
      ipcRenderer.invoke('transcript:usageFor', { cwd, sessionIds }),
    // Main sends one batch (array) per flush — see transcripts.cjs's doFlush —
    // so the handler is array-shaped, not per-event, letting subscribers
    // (live.ts, chat.ts) commit their store once per batch instead of once
    // per event.
    onEvent: (tabId, handler) => {
      const channel = `transcript:event:${tabId}`;
      const listener = (_e, events) => handler(events);
      ipcRenderer.on(channel, listener);
      return () => ipcRenderer.removeListener(channel, listener);
    },
  },
  sessions: {
    load: () => ipcRenderer.invoke('sessions:load'),
    save: (payload) => ipcRenderer.invoke('sessions:save', payload),
  },
  layout: {
    load: () => ipcRenderer.invoke('layout:load'),
    save: (payload) => ipcRenderer.invoke('layout:save', payload),
  },
  billing: {
    fetch: () => ipcRenderer.invoke('billing:fetch'),
  },
  mcp: {
    status: () => ipcRenderer.invoke('mcp:status'),
    // Desktop-only (apiSurface remote: deny) — main spawns the named server's configured command.
    checkServer: (req) => ipcRenderer.invoke('mcp:check-server', req),
  },
  // Non-Claude agent CLIs (desktop-only; apiSurface remote: deny).
  agentCli: {
    detect: (payload) => ipcRenderer.invoke('agentCli:detect', payload),
    terminalCommand: (payload) => ipcRenderer.invoke('agentCli:terminal-command', payload),
  },
  localModels: {
    list: (opts) => ipcRenderer.invoke('localModels:list', opts || {}),
  },
  // Context-pack catalog — display data only (remote: read).
  packs: {
    list: () => ipcRenderer.invoke('packs:list'),
    // Pack part of an Epic Terminal `claude` line (--plugin-dir/--append-system-prompt).
    terminalArgs: (payload) => ipcRenderer.invoke('packs:terminal-args', payload),
  },
  agents: {
    listPersonas: () => ipcRenderer.invoke('agents:list-personas'),
    savePersona: (payload) => ipcRenderer.invoke('agents:save-persona', payload),
    deletePersona: (payload) => ipcRenderer.invoke('agents:delete-persona', payload),
    takeBundledPersona: (payload) => ipcRenderer.invoke('agents:take-bundled-persona', payload),
    dismissPersonaUpgrade: (payload) => ipcRenderer.invoke('agents:dismiss-persona-upgrade', payload),
    retirePersona: (payload) => ipcRenderer.invoke('agents:retire-persona', payload),
    dismissPersonaRetire: (payload) => ipcRenderer.invoke('agents:dismiss-persona-retire', payload),
    resetDefaultConfig: () => ipcRenderer.invoke('agents:reset-default-config', {}),
    getPersonaBody: (payload) => ipcRenderer.invoke('agents:get-persona-body', payload),
    resolveModelInfo: (payload) => ipcRenderer.invoke('agents:resolve-model-info', payload),
    resolveEpicModel: (payload) => ipcRenderer.invoke('agents:resolve-epic-model', payload),
    resolveEpicEffort: (payload) => ipcRenderer.invoke('agents:resolve-epic-effort', payload),
    armory: (payload) => ipcRenderer.invoke('agents:armory', payload),
    listMissions: (payload) => ipcRenderer.invoke('agents:list-missions', payload),
    contextStart: (payload) => ipcRenderer.invoke('agents:context-start', payload),
    // Fired after any save/delete so every mounted
    // subscriber (the shared persona list, the gear panel) re-fetches the same file.
    onChanged: (handler) => {
      const listener = () => handler();
      ipcRenderer.on('agents:changed', listener);
      return () => ipcRenderer.removeListener('agents:changed', listener);
    },
  },
  macros: {
    list: () => ipcRenderer.invoke('macros:list'),
    save: (payload) => ipcRenderer.invoke('macros:save', payload),
    delete: (payload) => ipcRenderer.invoke('macros:delete', payload),
    removeFromProject: (payload) => ipcRenderer.invoke('macros:remove-from-project', payload),
    setProject: (payload) => ipcRenderer.invoke('macros:set-project', payload),
    dispatchJob: (payload) => ipcRenderer.invoke('macros:dispatch-job', payload),
    jobStatus: (payload) => ipcRenderer.invoke('macros:job-status', payload),
    // Fired after any save/delete/set-project so every subscriber re-fetches list().
    onChanged: (handler) => {
      const listener = () => handler();
      ipcRenderer.on('macros:changed', listener);
      return () => ipcRenderer.removeListener('macros:changed', listener);
    },
  },
  // Dashboard "Needs you": outside apps' open questions (main/lib/feedback-remote/needsYouIpc.cjs).
  needsYou: {
    list: () => ipcRenderer.invoke('needsYou:list'),
    answer: (payload) => ipcRenderer.invoke('needsYou:answer', payload),
    // Tool-risk 'confirm' item: Approve / Deny by tool + args digest (needsYouIpc.cjs).
    confirmTool: (payload) => ipcRenderer.invoke('scheduler:confirm-tool', payload),
    // Fired after any post/withdraw/answer so every subscriber re-fetches list().
    onChanged: (handler) => {
      const listener = () => handler();
      ipcRenderer.on('needsYou:changed', listener);
      return () => ipcRenderer.removeListener('needsYou:changed', listener);
    },
  },
  appPreview: {
    scripts: (payload) => ipcRenderer.invoke('appPreview:scripts', payload),
    start: (payload) => ipcRenderer.invoke('appPreview:start', payload),
    stop: (payload) => ipcRenderer.invoke('appPreview:stop', payload),
    list: () => ipcRenderer.invoke('appPreview:list'),
    // Fired on every preview state change; forwards the AppPreviewState payload.
    onChanged: (handler) => {
      const listener = (_e, state) => handler(state);
      ipcRenderer.on('appPreview:changed', listener);
      return () => ipcRenderer.removeListener('appPreview:changed', listener);
    },
  },
  models: {
    catalog: (payload) => ipcRenderer.invoke('models:catalog', payload),
  },
  logs: {
    // ctx is optional: { cwd, tabId, epicId, tags } — when present and
    // level is 'error', main also appends a tagged line to that project's
    // own session-manager-operations/logs/ (see opsErrorLog.cjs).
    write: (scope, level, message, meta, ctx) =>
      ipcRenderer.send('log:write', { scope, level, message, meta, ...ctx }),
    dir: () => ipcRenderer.invoke('log:dir'),
  },
  claudeConfig: {
    read: (payload) => ipcRenderer.invoke('claudeConfig:read', payload),
    patch: (payload) => ipcRenderer.invoke('claudeConfig:patch', payload),
  },
  toolRisk: {
    read: (payload) => ipcRenderer.invoke('toolRisk:read', payload),
    write: (payload) => ipcRenderer.invoke('toolRisk:write', payload),
  },
  config: {
    readJson: (path) => ipcRenderer.invoke('config:read-json', { path }),
    readText: (path, opts) => ipcRenderer.invoke('config:read-text', { path, maxBytes: opts?.maxBytes }),
    writeJson: (path, data, writer) => ipcRenderer.invoke('config:write-json', { path, data, writer }),
    writeText: (path, text, writer, opts) => ipcRenderer.invoke('config:write-text', { path, text, writer, importedBy: opts?.importedBy }),
    listDir: (path, opts) => ipcRenderer.invoke('config:list-dir', { path, opts }),
    canWrite: (path, opts) => ipcRenderer.invoke('config:can-write', { path, importedBy: opts?.importedBy }),
    exists: (path) => ipcRenderer.invoke('config:exists', { path }),
    watch: (paths, opts) => ipcRenderer.send('config:watch', { paths, opts }),
    unwatch: (paths, opts) => ipcRenderer.send('config:unwatch', { paths, opts }),
    parseImports: (path) => ipcRenderer.invoke('config:parse-imports', { path }),
    onChanged: (handler) => {
      const listener = (_e, info) => handler(info);
      ipcRenderer.on('config:changed', listener);
      return () => ipcRenderer.removeListener('config:changed', listener);
    },
  },
  voice: {
    onHotkey: (handler) => {
      const listener = (_e, payload) => handler(payload);
      ipcRenderer.on('voice:hotkey', listener);
      return () => ipcRenderer.removeListener('voice:hotkey', listener);
    },
    onHotkeyConfigChanged: (handler) => {
      const listener = (_e, cfg) => handler(cfg);
      ipcRenderer.on('voice:hotkey-changed', listener);
      return () => ipcRenderer.removeListener('voice:hotkey-changed', listener);
    },
    getHotkeyConfig: () => ipcRenderer.invoke('voice:get-hotkey-config'),
    setHotkeyConfig: (cfg) => ipcRenderer.invoke('voice:set-hotkey', cfg),
    ensureMic: () => ipcRenderer.invoke('voice:ensure-mic'),
    setRecording: (recording) => ipcRenderer.send('voice:set-recording', !!recording),
    // F5 device picker prefs (~/.claude/session-manager/voice.json `device` key).
    getDevicePref: () => ipcRenderer.invoke('voice:get-device-pref'),
    setDevicePref: (pref) => ipcRenderer.invoke('voice:set-device-pref', pref),
    // F7 first-run wizard state (~/.claude/session-manager/voice.json `wizard` key).
    getWizardState: () => ipcRenderer.invoke('voice:wizard-state'),
    markWizardComplete: () => ipcRenderer.invoke('voice:wizard-complete'),
    // F8 turn-detector settings (~/.claude/session-manager/voice.json `turnDetector` key).
    // MVP: settings persistence + kill switch only; no model is actually loaded in v1.
    // TTS toggle (~/.claude/session-manager/voice.json `ttsEnabled` key).
    getTtsEnabled: () => ipcRenderer.invoke('voice:get-tts-enabled'),
    setTtsEnabled: (enabled) => ipcRenderer.invoke('voice:set-tts-enabled', !!enabled),
    getTurnDetector: () => ipcRenderer.invoke('voice:get-turn-detector'),
    setTurnDetector: (state) => ipcRenderer.invoke('voice:set-turn-detector', state),
    getSubmit: () => ipcRenderer.invoke('voice:get-submit'),
    setSubmit: (state) => ipcRenderer.invoke('voice:set-submit', state),
    // Speech engine: 'moonshine' (renderer) | 'parakeet' (main-process ONNX).
    transcribe: (samples) => ipcRenderer.invoke('voice:transcribe', samples),
    getEngineStatus: () => ipcRenderer.invoke('voice:engine-status'),
    installEngine: () => ipcRenderer.invoke('voice:install-engine'),
    setEngine: (engine) => ipcRenderer.invoke('voice:set-engine', { engine }),
    onEngineProgress: (handler) => {
      const listener = (_e, p) => handler(p);
      ipcRenderer.on('voice:engine-progress', listener);
      return () => ipcRenderer.removeListener('voice:engine-progress', listener);
    },
  },
  watchers: {
    add: (payload) => ipcRenderer.invoke('watchers:add', payload),
    list: (tabId) => ipcRenderer.invoke('watchers:list', { tabId }),
    remove: (watcherId) => ipcRenderer.invoke('watchers:remove', { watcherId }),
    killTab: (tabId) => ipcRenderer.invoke('watchers:kill-tab', { tabId }),
    onLine: (handler) => {
      const listener = (_e, payload) => handler(payload);
      ipcRenderer.on('watcher:line', listener);
      return () => ipcRenderer.removeListener('watcher:line', listener);
    },
    onClosed: (handler) => {
      const listener = (_e, payload) => handler(payload);
      ipcRenderer.on('watcher:closed', listener);
      return () => ipcRenderer.removeListener('watcher:closed', listener);
    },
  },
  otel: {
    getConfig: () => ipcRenderer.invoke('otel:get-config'),
    setConfig: (cfg) => ipcRenderer.invoke('otel:set-config', cfg),
    status: () => ipcRenderer.invoke('otel:status'),
    configPath: () => ipcRenderer.invoke('otel:config-path'),
  },
  telemetry: {
    getConfig: () => ipcRenderer.invoke('telemetry:get-config'),
    setConfig: (cfg) => ipcRenderer.invoke('telemetry:set-config', cfg),
    status: () => ipcRenderer.invoke('telemetry:status'),
    configPath: () => ipcRenderer.invoke('telemetry:config-path'),
    recentRecords: () => ipcRenderer.invoke('telemetry:recent-records'),
    flushNow: () => ipcRenderer.invoke('telemetry:flush-now'),
  },
  customerFeedback: {
    submit: (p) => ipcRenderer.invoke('customerFeedback:submit', p),
    list: () => ipcRenderer.invoke('customerFeedback:list'),
    refreshStatus: () => ipcRenderer.invoke('customerFeedback:refresh-status'),
    markSeen: (p) => ipcRenderer.invoke('customerFeedback:mark-seen', p),
    ownerInfo: () => ipcRenderer.invoke('customerFeedback:owner-info'),
    inboxPull: () => ipcRenderer.invoke('customerFeedback:inbox-pull'),
    inboxList: (p) => ipcRenderer.invoke('customerFeedback:inbox-list', p),
    inboxSetStatus: (p) => ipcRenderer.invoke('customerFeedback:inbox-set-status', p),
    inboxLinkEpic: (p) => ipcRenderer.invoke('customerFeedback:inbox-link-epic', p),
    inboxImage: (p) => ipcRenderer.invoke('customerFeedback:inbox-image', p),
  },
  // Website-feedback widgets + their decrypted inbox (siteFeedbackIpc.cjs). No method ever
  // returns a box private key or the paired device token.
  siteFeedback: {
    widgetCreate: (p) => ipcRenderer.invoke('siteFeedback:widget-create', p),
    widgetList: (p) => ipcRenderer.invoke('siteFeedback:widget-list', p),
    widgetUpdate: (p) => ipcRenderer.invoke('siteFeedback:widget-update', p),
    widgetDelete: (p) => ipcRenderer.invoke('siteFeedback:widget-delete', p),
    widgetSnippet: (p) => ipcRenderer.invoke('siteFeedback:widget-snippet', p),
    inboxList: (p) => ipcRenderer.invoke('siteFeedback:inbox-list', p),
    inboxGet: (p) => ipcRenderer.invoke('siteFeedback:inbox-get', p),
    inboxImage: (p) => ipcRenderer.invoke('siteFeedback:inbox-image', p),
    inboxSetStatus: (p) => ipcRenderer.invoke('siteFeedback:inbox-set-status', p),
    inboxLinkEpic: (p) => ipcRenderer.invoke('siteFeedback:inbox-link-epic', p),
    inboxRemove: (p) => ipcRenderer.invoke('siteFeedback:inbox-remove', p),
    drainNow: () => ipcRenderer.invoke('siteFeedback:drain-now'),
  },
  // Read-only (lib/epic/artifactIpc.cjs): the store for the Artifacts panel on the right of Sessions, unmerged Epic worktrees for the File Explorer.
  artifacts: {
    list: (p) => ipcRenderer.invoke('artifacts:list', p),
    worktrees: (p) => ipcRenderer.invoke('artifacts:worktrees', p),
  },
  // Diagnostic only — no handler is registered unless the main process was
  // launched with SM_HEAP_SNAPSHOT=1, so this rejects by default.
  diagnostics: {
    takeHeapSnapshot: () => ipcRenderer.invoke('diagnostics:heap-snapshot'),
  },
  history: {
    aggregate: (req) => ipcRenderer.invoke('history:aggregate', req),
    scanProjects: () => ipcRenderer.invoke('history:scan-projects'),
    dashboard: (req) => ipcRenderer.invoke('history:dashboard', req),
    loopEfficiency: () => ipcRenderer.invoke('history:loop-efficiency'),
    tokenAttribution: () => ipcRenderer.invoke('history:token-attribution'),
    validationQuality: () => ipcRenderer.invoke('history:validation-quality'),
    // Fired (throttled) after main appends new days to the rollup.
    onUpdated: (handler) => {
      const listener = () => handler();
      ipcRenderer.on('history:updated', listener);
      return () => ipcRenderer.removeListener('history:updated', listener);
    },
  },
  // Scheduler Tasks section (main/lib/tasks/taskIpc.cjs). setSwitch is the
  // human-only Tasks switch — desktop-only, the phone relay can never reach it.
  tasks: {
    list: (q) => ipcRenderer.invoke('tasks:list', q),
    get: (q) => ipcRenderer.invoke('tasks:get', q),
    getSwitch: (q) => ipcRenderer.invoke('tasks:get-switch', q),
    setSwitch: (q) => ipcRenderer.invoke('tasks:set-switch', q),
  },
  files: {
    list: (path, showHidden) => ipcRenderer.invoke('files:list', { path, showHidden }),
    read: (path) => ipcRenderer.invoke('files:read', { path }),
    write: (path, content) => ipcRenderer.invoke('files:write', { path, content }),
    create: (parentPath, name, kind) => ipcRenderer.invoke('files:create', { parentPath, name, kind }),
    rename: (path, newName) => ipcRenderer.invoke('files:rename', { path, newName }),
    delete: (path) => ipcRenderer.invoke('files:delete', { path }),
    duplicate: (path) => ipcRenderer.invoke('files:duplicate', { path }),
    saveBinary: (path, base64, writer) => ipcRenderer.invoke('files:save-binary', { path, base64, writer }),
  },
  docEdit: {
    run: (payload) => ipcRenderer.invoke('docedit:run', payload),
    runInSession: (payload) => ipcRenderer.invoke('docedit:run-in-session', payload),
    onSessionResult: (handler) => {
      const listener = (_e, payload) => handler(payload);
      ipcRenderer.on('docedit:session-result', listener);
      return () => ipcRenderer.removeListener('docedit:session-result', listener);
    },
  },
  // Consolidated shell open/reveal — see shell:open in index.cjs.
  // as: 'editor' | 'fileInEditor' | 'finder' | 'terminal' | 'external' | 'openPath' | 'revealPath'
  shell: {
    open: (opts) => ipcRenderer.invoke('shell:open', opts),
  },
  schedule: {
    state: () => ipcRenderer.invoke('schedule:state'),
    sessionSlots: () => ipcRenderer.invoke('schedule:session-slots'),
    worktreeBase: () => ipcRenderer.invoke('schedule:worktree-base'),
    setSessionSlots: (cap) => ipcRenderer.invoke('schedule:set-session-slots', { cap }),
    setConfig: (partial) => ipcRenderer.invoke('schedule:set-config', partial),
    resetJob: (slug, cwd) => ipcRenderer.invoke('schedule:reset-job', cwd ? { slug, cwd } : { slug }),
    runNow: () => ipcRenderer.invoke('schedule:run-now'),
    forceTick: () => ipcRenderer.invoke('schedule:force-tick'),
    pause: () => ipcRenderer.invoke('schedule:pause'),
    resume: () => ipcRenderer.invoke('schedule:resume'),
    rescan: () => ipcRenderer.invoke('schedule:rescan'),
    clearQueue: () => ipcRenderer.invoke('schedule:clear-queue'),
    openFolder: () => ipcRenderer.invoke('schedule:open-folder'),
    readPrd: (slug) => ipcRenderer.invoke('schedule:read-prd', { slug }),
    readLog: (runId, slug) => ipcRenderer.invoke('schedule:read-log', { runId, slug }),
    writePrd: (slug, body) => ipcRenderer.invoke('schedule:write-prd', { slug, body }),
    listPrds: (cwd) => ipcRenderer.invoke('schedule:list-prds', cwd ? { cwd } : undefined),
    health: () => ipcRenderer.invoke('schedule:health'),
    // Queue-health header: one honest verdict for "why does the queue look
    // stale" (saturated/blocked/idle/stalled/paused/launch-blocked), scoped
    // to `cwd` (null = machine-wide).
    queueHealth: (cwd) => ipcRenderer.invoke('schedule:queue-health', cwd ? { cwd } : {}),
    onState: (handler) => {
      const listener = (_e, payload) => handler(payload);
      ipcRenderer.on('schedule:state', listener);
      return () => ipcRenderer.removeListener('schedule:state', listener);
    },
    // Heartbeat-driven stall alert (PRD: queue holds jobs but 0 running / 0
    // pending / not paused for a full poll interval) — rate-limited to one
    // push per stall episode by the main-process heartbeat, not per-tick.
    onStall: (handler) => {
      const listener = (_e, payload) => handler(payload);
      ipcRenderer.on('schedule:stall', listener);
      return () => ipcRenderer.removeListener('schedule:stall', listener);
    },
    // Bundle D — queue ops (queueOps.cjs).
    lintQueue: () => ipcRenderer.invoke('schedule:lint-queue'),
    archivePrds: (slugs, cwd) => ipcRenderer.invoke('schedule:archive-prd', { slugs, cwd }),
    retagPrds: (items) => ipcRenderer.invoke('schedule:retag-prd', { items }),
    // Stamps a quarantined PRD's provenance (createdVia: legacy-adopted) via
    // the same update-prd API path the admin route/MCP tool use, then
    // reconciles so the row promotes to 'pending' on the very same call.
    adoptPrd: (slug) => ipcRenderer.invoke('schedule:adopt-prd', { slug }),
    // Change a PRD's wave disposition (promote to a new head, or attach
    // behind another chain's terminal PRD(s)) — see scheduler.cjs's
    // remote.setPrdDisposition for the safety validation this goes through.
    setPrdDisposition: (args) => ipcRenderer.invoke('schedule:set-prd-disposition', args),
    // History — last N completed/failed jobs from queue.json.
    getHistory: (limit) => ipcRenderer.invoke('schedule:get-history', limit !== undefined ? { limit } : {}),
  },
  supervisor: {
    tickNow: () => ipcRenderer.invoke('supervisor:tick-now'),
    getLog: () => ipcRenderer.invoke('supervisor:get-log'),
  },
  plugins: {
    install: (payload) => ipcRenderer.invoke('plugins:install', payload),
    abort: (slug) => ipcRenderer.invoke('plugins:abort', slug),
    list: () => ipcRenderer.invoke('plugins:list', {}),
    setEnabled: (payload) => ipcRenderer.invoke('plugins:set-enabled', payload),
    uninstall: (payload) => ipcRenderer.invoke('plugins:uninstall', payload),
    onInstallProgress: (handler) => {
      const listener = (_e, payload) => handler(payload);
      ipcRenderer.on('plugins:install-progress', listener);
      return () => ipcRenderer.removeListener('plugins:install-progress', listener);
    },
  },
  clipboard: {
    pasteImage: () => ipcRenderer.invoke('clipboard:paste-image'),
    pasteText: () => ipcRenderer.invoke('clipboard:paste-text'),
    writeText: (text) => ipcRenderer.invoke('clipboard:write-text', { text }),
  },
  memory: {
    list: (target) => ipcRenderer.invoke('memory:list', memoryTarget(target)),
    read: (name, target) => ipcRenderer.invoke('memory:read', { name, ...memoryTarget(target) }),
    write: (name, content, target) =>
      ipcRenderer.invoke('memory:write', { name, content, ...memoryTarget(target) }),
    delete: (name, target) => ipcRenderer.invoke('memory:delete', { name, ...memoryTarget(target) }),
    create: (name, description, target) => {
      const payload = { name, ...memoryTarget(target) };
      if (description) payload.description = description;
      return ipcRenderer.invoke('memory:create', payload);
    },
    aggregate: (workspace, refresh, cwd) =>
      ipcRenderer.invoke('memory:aggregate', { workspace, ...(refresh ? { refresh: true } : {}), ...(cwd ? { cwd } : {}) }),
    stale: (target) => ipcRenderer.invoke('memory:stale', memoryTarget(target)),
    agents: (cwd) => ipcRenderer.invoke('memory:agents', cwd ? { cwd } : {}),
    verify: (name, target) => ipcRenderer.invoke('memory:verify', { name, ...memoryTarget(target) }),
    archive: (name, target) => ipcRenderer.invoke('memory:archive', { name, ...memoryTarget(target) }),
    restore: (name, target) => ipcRenderer.invoke('memory:restore', { name, ...memoryTarget(target) }),
    listArchived: (target) => ipcRenderer.invoke('memory:listArchived', memoryTarget(target)),
    // Forwarded unchanged: main's schema flattens `target` (same shape as the relay remote sends).
    ask: (arg) => ipcRenderer.invoke('memory:ask', arg),
    proposeFix: (arg) => ipcRenderer.invoke('memory:proposeFix', arg),
  },
  projectBrief: {
    get: (cwd) => ipcRenderer.invoke('project-brief:get', { cwd }),
    refresh: (cwd) => ipcRenderer.invoke('project-brief:refresh', { cwd }),
    setPin: (cwd, block, pinned) => ipcRenderer.invoke('project-brief:set-pin', { cwd, block, pinned }),
    update: (cwd, patch) => ipcRenderer.invoke('project-brief:update', { cwd, patch }),
  },
  projectPages: {
    get: (cwd) => ipcRenderer.invoke('project-pages:get', { cwd }),
    mdNetwork: (payload) => ipcRenderer.invoke('project-pages:md-network', payload),
    mdReview: (payload) => ipcRenderer.invoke('project-pages:md-review', payload),
    matrix: (payload) => ipcRenderer.invoke('project-pages:matrix', payload),
    watch: (cwd) => ipcRenderer.invoke('project-pages:watch', { cwd }),
    unwatch: (cwd) => ipcRenderer.invoke('project-pages:unwatch', { cwd }),
    rename: (cwd, kind, id, title) => ipcRenderer.invoke('project-pages:rename', { cwd, kind, id, title }),
    delete: (cwd, kind, id) => ipcRenderer.invoke('project-pages:delete', { cwd, kind, id }),
    reviewList: (payload) => ipcRenderer.invoke('project-videos:review-list', payload),
    reviewDecide: (payload) => ipcRenderer.invoke('project-videos:review-decide', payload),
    rebuildWithScript: (payload) => ipcRenderer.invoke('project-videos:rebuild-with-script', payload),
    stylesList: (payload) => ipcRenderer.invoke('project-videos:styles-list', payload),
    stylesSave: (payload) => ipcRenderer.invoke('project-videos:styles-save', payload),
    stylesDelete: (payload) => ipcRenderer.invoke('project-videos:styles-delete', payload),
    reviewRetry: (payload) => ipcRenderer.invoke('project-videos:review-retry', payload),
    scriptSwitchGet: (payload) => ipcRenderer.invoke('videos:script-switch-get', payload),
    scriptSwitchSet: (payload) => ipcRenderer.invoke('videos:script-switch-set', payload),
    onChanged: (handler) => {
      const listener = (_e, payload) => handler(payload);
      ipcRenderer.on('project-pages:changed', listener);
      return () => ipcRenderer.removeListener('project-pages:changed', listener);
    },
  },
  voices: {
    list: (payload) => ipcRenderer.invoke('voices:list', payload),
    preview: (payload) => ipcRenderer.invoke('voices:preview', payload),
    approve: (payload) => ipcRenderer.invoke('voices:approve', payload),
    unapprove: (payload) => ipcRenderer.invoke('voices:unapprove', payload),
    delete: (payload) => ipcRenderer.invoke('voices:delete', payload),
  },
  desktop: {
    status: () => ipcRenderer.invoke('desktop:status'),
    getSettings: () => ipcRenderer.invoke('desktop:get-settings'),
    setSettings: (payload) => ipcRenderer.invoke('desktop:set-settings', payload),
    install: () => ipcRenderer.invoke('desktop:install'),
    runTask: (payload) => ipcRenderer.invoke('desktop:run-task', payload),
    stopTask: () => ipcRenderer.invoke('desktop:stop-task'),
    remove: () => ipcRenderer.invoke('desktop:remove'),
    onConfirmRequest: (cb) => {
      const listener = (_e, r) => cb(r);
      ipcRenderer.on('desktop:confirm-request', listener);
      return () => ipcRenderer.removeListener('desktop:confirm-request', listener);
    },
    onConfirmCancel: (cb) => {
      const listener = (_e, r) => cb(r);
      ipcRenderer.on('desktop:confirm-cancel', listener);
      return () => ipcRenderer.removeListener('desktop:confirm-cancel', listener);
    },
    answerConfirm: (payload) => ipcRenderer.invoke('desktop:confirm-answer', payload),
  },
  // Ambient Agent — desktop-only (apiSurface remote: deny); the phone relay never reaches it.
  ambient: {
    setEnabled: (enabled) => ipcRenderer.invoke('ambient:set-enabled', { enabled }),
    turn: (payload) => ipcRenderer.invoke('ambient:turn', payload),
    stop: () => ipcRenderer.invoke('ambient:stop'),
    answer: (payload) => ipcRenderer.invoke('ambient:answer', payload),
    status: () => ipcRenderer.invoke('ambient:status'),
    reportFocus: (payload) => ipcRenderer.invoke('ambient:focus-report', payload),
    openSession: (payload) => ipcRenderer.invoke('ambient:open-session', payload),
    fit: (payload) => ipcRenderer.invoke('ambient:fit', payload),
    setMode: (payload) => ipcRenderer.invoke('ambient:set-mode', payload),
    speakState: (payload) => ipcRenderer.invoke('ambient:speak-state', payload),
    onState: (cb) => {
      const listener = (_e, r) => cb(r);
      ipcRenderer.on('ambient:state', listener);
      return () => ipcRenderer.removeListener('ambient:state', listener);
    },
    onSpeak: (cb) => {
      const listener = (_e, r) => cb(r);
      ipcRenderer.on('ambient:speak', listener);
      return () => ipcRenderer.removeListener('ambient:speak', listener);
    },
    onStopSpeaking: (cb) => {
      const listener = (_e, r) => cb(r);
      ipcRenderer.on('ambient:stop-speaking', listener);
      return () => ipcRenderer.removeListener('ambient:stop-speaking', listener);
    },
    onFocusEpic: (cb) => {
      const listener = (_e, r) => cb(r);
      ipcRenderer.on('ambient:focus-epic', listener);
      return () => ipcRenderer.removeListener('ambient:focus-epic', listener);
    },
  },
  promptSessionTranscript: {
    append: (cwd, epicId, turn) =>
      ipcRenderer.invoke('promptSessionTranscript:append', { cwd, epicId, ...turn }),
    read: (cwd, epicId, limit) =>
      ipcRenderer.invoke('promptSessionTranscript:read', { cwd, epicId, ...(limit ? { limit } : {}) }),
  },
  epicDelegationStats: {
    get: (cwd, epicId, claudeSessionId) =>
      ipcRenderer.invoke('epicDelegationStats:get', { cwd, epicId, claudeSessionId: claudeSessionId ?? null }),
  },
  epicChanges: {
    // ONE payload object ({ cwd, epicId }) — the web remote forwards renderer
    // args unchanged to handler(event, ...args) and validated() reads one payload.
    get: (args) => ipcRenderer.invoke('epicChanges:get', args),
  },
  auditLog: {
    append: (kind, fields) => ipcRenderer.invoke('auditLog:append', { kind, ...fields }),
  },
  git: {
    // Returns null when cwd is not a git repo, git is missing, or the call
    // times out (5s ceiling). The existing `app.gitBranch` is intentionally
    // kept — StatusBar still uses it for the cheap per-tab branch readout.
    status: (cwd) => ipcRenderer.invoke('git:status', { cwd }),
    fileStatus: (cwd) => ipcRenderer.invoke('git:file-status', { cwd }),
  },
  loginItem: {
    // Desktop-only (apiSurface remote: deny) — start Session Manager at OS login.
    status: () => ipcRenderer.invoke('loginItem:status'),
    setEnabled: (enabled) => ipcRenderer.invoke('loginItem:set-enabled', { enabled }),
  },
  updater: {
    status: () => ipcRenderer.invoke('updater:status'),
    check: () => ipcRenderer.invoke('updater:check'),
    install: (force) => ipcRenderer.invoke('updater:install', { force: force === true }),
    cancelDeferred: () => ipcRenderer.invoke('updater:cancel-deferred'),
    setEnabled: (enabled) => ipcRenderer.invoke('updater:set-enabled', { enabled }),
    onStatus: (handler) => {
      const listener = (_e, payload) => handler(payload);
      ipcRenderer.on('updater:status', listener);
      return () => ipcRenderer.removeListener('updater:status', listener);
    },
  },
  opsRetention: {
    get: () => ipcRenderer.invoke('opsRetention:get'),
    set: (patch) => ipcRenderer.invoke('opsRetention:set', patch),
    preview: () => ipcRenderer.invoke('opsRetention:preview'),
  },
  webRemote: {
    /** Current connection state (no token values). */
    getStatus: () => ipcRenderer.invoke('webRemote:get-status'),
    /** Turn remote control on. Initiates relay connection if a device is paired. */
    enable: () => ipcRenderer.invoke('webRemote:enable'),
    /** Turn remote control off. Immediately drops relay connection. */
    disable: () => ipcRenderer.invoke('webRemote:disable'),
    /** Allow MUTATE-tier commands (pty spawn/write, scheduler writes). Default off. */
    enableControl: () => ipcRenderer.invoke('webRemote:enable-control'),
    /** Block MUTATE-tier commands — mobile becomes read-only mirror. */
    disableControl: () => ipcRenderer.invoke('webRemote:disable-control'),
    /** Pair a new device using the 8-character OTP shown in the web UI. */
    pair: (otp) => ipcRenderer.invoke('webRemote:pair', { otp }),
    /** Revoke a paired device by its deviceId. */
    revokeDevice: (deviceId) => ipcRenderer.invoke('webRemote:revoke-device', { deviceId }),
    /** Read the last N lines of today's audit log (default 50). */
    auditTail: (lines) => ipcRenderer.invoke('webRemote:audit-tail', lines ? { lines } : {}),
    /** Push event from main when connection status changes. */
    onStatus: (handler) => {
      const listener = (_e, payload) => handler(payload);
      ipcRenderer.on('webRemote:status', listener);
      return () => ipcRenderer.removeListener('webRemote:status', listener);
    },
    /** Push event when the relay revokes this device's token. */
    onTokenRevoked: (handler) => {
      const listener = (_e, payload) => handler(payload);
      ipcRenderer.on('webRemote:token-revoked', listener);
      return () => ipcRenderer.removeListener('webRemote:token-revoked', listener);
    },
    /** Revoke ALL paired devices and tear down every session immediately. */
    revokeAll: () => ipcRenderer.invoke('webRemote:revoke-all'),
    confirmSas: (clientKey) => ipcRenderer.invoke('webRemote:confirm-sas', clientKey ? { clientKey } : undefined),
    /** Paired + pending services (no keys or tokens) and relay clients no local service owns. */
    servicesList: () => ipcRenderer.invoke('webRemote:services-list'),
    /** Ask the relay for a one-time client code and record a pending pairing. */
    servicePairStart: (input) => ipcRenderer.invoke('webRemote:service-pair-start', input),
    /** Confirm a pending service's 6-digit SAS; pins its key. */
    serviceConfirmSas: (pairingId, sas) => ipcRenderer.invoke('webRemote:service-confirm-sas', { pairingId, sas }),
    /** Cancel a pending pairing; drops its waiting service client. */
    servicePairCancel: (pairingId) => ipcRenderer.invoke('webRemote:service-pair-cancel', { pairingId }),
    /** Revoke a paired service locally and at the relay. */
    serviceRevoke: (serviceId) => ipcRenderer.invoke('webRemote:service-revoke', { serviceId }),
    /** Owner grant: auto-start work this service opens in `targets` (cwds or '*'); [] revokes. */
    serviceSetStartWork: (serviceId, targets) => ipcRenderer.invoke('webRemote:service-set-start-work', { serviceId, targets }),
    /** Revoke a relay client no local service owns (an orphan). */
    relayClientRevoke: (clientId) => ipcRenderer.invoke('webRemote:relay-client-revoke', { clientId }),
    /** Push event when revokeAll completes (main broadcasts webRemote:revoked-all). */
    onRevokedAll: (handler) => {
      const listener = (_e, payload) => handler(payload);
      ipcRenderer.on('webRemote:revoked-all', listener);
      return () => ipcRenderer.removeListener('webRemote:revoked-all', listener);
    },
  },
  chat: {
    /** Spawn a headless claude -p job. Results arrive via the on* listeners. */
    run: (payload) => ipcRenderer.invoke('chat:run', payload),
    /** Record a human prompt queued behind a running turn into the human-prompt ledger. */
    noteQueuedHumanPrompt: (payload) => ipcRenderer.invoke('chat:note-queued-human-prompt', payload),
    noteQueuedHumanPromptRemoved: (payload) => ipcRenderer.invoke('chat:note-queued-human-prompt-removed', payload),
    /** Cancel an in-flight run for the given tabId. Resolves once the run has
     *  fully settled (terminal event fired). No-op if none running. */
    cancel: (tabId) => ipcRenderer.invoke('chat:cancel', { tabId }),
    onQueued: (handler) => {
      const listener = (_e, payload) => handler(payload);
      ipcRenderer.on('chat:run:queued', listener);
      return () => ipcRenderer.removeListener('chat:run:queued', listener);
    },
    onRunStarted: (handler) => {
      const listener = (_e, payload) => handler(payload);
      ipcRenderer.on('chat:run:started', listener);
      return () => ipcRenderer.removeListener('chat:run:started', listener);
    },
    onOutput: (handler) => {
      const listener = (_e, payload) => handler(payload);
      ipcRenderer.on('chat:run:output', listener);
      return () => ipcRenderer.removeListener('chat:run:output', listener);
    },
    onToolUse: (handler) => {
      const listener = (_e, payload) => handler(payload);
      ipcRenderer.on('chat:run:tool-use', listener);
      return () => ipcRenderer.removeListener('chat:run:tool-use', listener);
    },
    onNeedsInput: (handler) => {
      const listener = (_e, payload) => handler(payload);
      ipcRenderer.on('chat:run:needs-input', listener);
      return () => ipcRenderer.removeListener('chat:run:needs-input', listener);
    },
    onComplete: (handler) => {
      const listener = (_e, payload) => handler(payload);
      ipcRenderer.on('chat:run:complete', listener);
      return () => ipcRenderer.removeListener('chat:run:complete', listener);
    },
    onError: (handler) => {
      const listener = (_e, payload) => handler(payload);
      ipcRenderer.on('chat:run:error', listener);
      return () => ipcRenderer.removeListener('chat:run:error', listener);
    },
    onNotice: (handler) => {
      const listener = (_e, payload) => handler(payload);
      ipcRenderer.on('chat:run:notice', listener);
      return () => ipcRenderer.removeListener('chat:run:notice', listener);
    },
    /** Fires when a main-process caller pushes a prompt into an open tab's
     *  queue from outside the renderer (Web Remote / admin HTTP / MCP). */
    onExternalSend: (handler) => {
      const listener = (_e, payload) => handler(payload);
      ipcRenderer.on('chat:external-send', listener);
      return () => ipcRenderer.removeListener('chat:external-send', listener);
    },
    /** Reports the renderer's disposition for an external send back to main. */
    reportExternalSendResult: (result) => ipcRenderer.invoke('chat:external-send-result', result),
    /** Reports the minted epicId (or an error) for a requestId-carrying external new-session back to main. */
    reportExternalNewSessionResult: (result) => ipcRenderer.invoke('chat:external-new-session-result', result),
    /** Fires when a paired phone asks main to start a new Session. */
    onExternalNewSession: (handler) => {
      const listener = (_e, payload) => handler(payload);
      ipcRenderer.on('chat:external-new-session', listener);
      return () => ipcRenderer.removeListener('chat:external-new-session', listener);
    },
    /** Classify a queued PromptTicket's text as 'inline' or 'develop'. */
    classifyTicket: (payload) => ipcRenderer.invoke('chat:classify-ticket', payload),
    /** Author a mechanical draft PRD from a queued PromptTicket classified 'develop'. */
    createPrd: (payload) => ipcRenderer.invoke('chat:create-prd', payload),
  },
  exchanges: {
    /** List exchanges for a project (durable chat-run log), newest-first.
     *  `sessionId` filters to one session; `limit`/`offset` for pagination. */
    list: (payload) => ipcRenderer.invoke('exchanges:list', payload),
  },
  promptSessions: {
    /** Main asks the renderer to approve-and-start a verified inbound proposal. */
    onInboundAutoApprove: (handler) => {
      const listener = (_e, payload) => handler(payload);
      ipcRenderer.on('promptSessions:inbound-auto-approve', listener);
      return () => ipcRenderer.removeListener('promptSessions:inbound-auto-approve', listener);
    },
    /** Main (agentOps epic.cjs) asks the renderer to complete/approve/discard an Epic. */
    onAgentRequest: (handler) => {
      const listener = (_e, payload) => handler(payload);
      ipcRenderer.on('promptSessions:agentRequest', listener);
      return () => ipcRenderer.removeListener('promptSessions:agentRequest', listener);
    },
    /** Fires when the main process (currently only the scheduler's
     *  response-event append) appends an event to a PromptSession's chain on
     *  disk — lets an already-hydrated Epic pick it up live instead of
     *  waiting for a restart. */
    onEventAppended: (handler) => {
      const listener = (_e, payload) => handler(payload);
      ipcRenderer.on('promptSession:event-appended', listener);
      return () => ipcRenderer.removeListener('promptSession:event-appended', listener);
    },
    /** Fires when main reopened a completed Epic (lib/epic/epicReopen.cjs
     *  reopenEpicWithReason), carrying the session + events now on disk. */
    onReopened: (handler) => {
      const listener = (_e, payload) => handler(payload);
      ipcRenderer.on('promptSessions:reopened', listener);
      return () => ipcRenderer.removeListener('promptSessions:reopened', listener);
    },
    /** Main-side read-merge-write of a cwd's active-index.json
     *  (lib/epic/activeIndexMerge.cjs) — replaces persistActiveIndex's old
     *  renderer-side read-merge-write. Payload carries only this renderer's
     *  own in-memory contribution for the cwd; disk stays main's truth. */
    mergeActiveIndex: (payload) => ipcRenderer.invoke('promptSessions:merge-active-index', payload),
    /** Mints a brand-new 'proposed' Epic through main's own ensureEpic()
     *  (lib/epic/promptSessionsCreateEpic.cjs) instead of the renderer
     *  hand-constructing the PromptSession record itself. Unused today —
     *  additive step 1 of a two-PRD chain; a later PRD routes
     *  createPromptSession through this. */
    create: (payload) => ipcRenderer.invoke('promptSessions:create-epic', payload),
    /** Creates this Epic's isolated `git worktree` checkout (main-side
     *  gitWorktree.cjs's createEpicWorktree) — called fire-and-forget from
     *  approveProposed at the proposed->active transition. Resolves to the
     *  `worktree` field shape on success, or null (not a repo / dirty base
     *  tree / disabled / cap reached) — never rejects. */
    createWorktree: (payload) => ipcRenderer.invoke('promptSessions:create-worktree', payload),
    /** Folds an Epic's isolated git worktree branch back into its owning
     *  project's main tree (main-side gitWorktree.cjs's integrateEpicBranch,
     *  via lib/epic/epicWorktreeMerge.cjs) — the ONLY point where PRD 1033's
     *  per-Epic isolation resolves back into the shared tree. Never rejects:
     *  resolves `{ ok: true, status: 'merged', integrated }` on a clean
     *  merge (worktree cleaned up), or `{ ok: false, status:
     *  'needs_merge_resolution', reason }` on a real conflict (branch +
     *  worktree dir left intact for manual resolution). */
    mergeToMain: (payload) => ipcRenderer.invoke('promptSessions:merge-to-main', payload),
    /** Reads the per-project "disable Epic worktree isolation" UI toggle
     *  (main-side epicWorktreeProjectConfig.cjs). */
    getWorktreeDisabled: (payload) => ipcRenderer.invoke('promptSessions:get-worktree-disabled', payload),
    /** Writes the per-project "disable Epic worktree isolation" UI toggle —
     *  the UI-reachable equivalent of setting SM_EPIC_WORKTREE_DISABLE=1 for
     *  just this one project rather than machine-wide. */
    setWorktreeDisabled: (payload) => ipcRenderer.invoke('promptSessions:set-worktree-disabled', payload),
    /** Writes the gzip transcript sidecar main-side; resolves the pointer, or null when no JSONL. */
    archiveTranscript: (payload) => ipcRenderer.invoke('promptSessions:archiveTranscript', payload),
    /** Reopens a completed Epic in place (same id + claudeSessionId); never mints an Epic. */
    reopen: (payload) => ipcRenderer.invoke('promptSessions:reopen', payload),
    /** Records an owner comment on a proposed Epic (desktop-only). */
    ownerComment: (payload) => ipcRenderer.invoke('promptSessions:owner-comment', payload),
    /** Sends a proposed Epic back to its asker with a comment (desktop-only). */
    sendBack: (payload) => ipcRenderer.invoke('promptSessions:send-back', payload),
    /** Re-snapshots an Epic's persona and re-stamps its agentSnapshotId (audited); same id = no-op. */
    refreshAgentSnapshot: (payload) => ipcRenderer.invoke('epic:refresh-agent-snapshot', payload),
    /** Human-only purge of a completed Epic's data (lib/epic/epicPurge.cjs); the Purge button is its only caller. */
    purge: (payload) => ipcRenderer.invoke('epic:purge', payload),
    /** Read-tier (remote-safe) Sessions reads — see main/promptSessionsIpc.cjs. */
    loadActiveIndex: (payload) => ipcRenderer.invoke('promptSessions:load-active-index', payload),
    listArchived: (payload) => ipcRenderer.invoke('promptSessions:list-archived', payload),
    /** This project's earlier Claude Code sessions no Epic owns yet (restore-as-new-Epic picker). */
    listRestorable: (payload) => ipcRenderer.invoke('promptSessions:list-restorable', payload),
    /** Interactive restorable sessions across every known project, newest first; each row carries its cwd. */
    listRestorableRecent: (opts) => ipcRenderer.invoke('promptSessions:list-restorable-recent', opts),
    readArchived: (payload) => ipcRenderer.invoke('promptSessions:read-archived', payload),
    /** Slugs of an Epic's refuted work that main counts as repaired (the rule lives in main). */
    repairedRefutations: (payload) => ipcRenderer.invoke('promptSessions:repaired-refutations', payload),
    readSessionTranscript: (payload) => ipcRenderer.invoke('promptSessions:read-session-transcript', payload),
    /** Mutate-tier archive write for markCompleted (main builds the path; single-writer 'epics'). */
    writeArchive: (payload) => ipcRenderer.invoke('promptSessions:write-archive', payload),
  },
});
