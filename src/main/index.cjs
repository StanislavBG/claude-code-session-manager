// Dead-stdio guard — must be the first statement. After the launching terminal
// closes, writes to the inherited stdout/stderr fail EIO/EPIPE and would surface
// as one uncaughtException per console line. The notice goes to the file logger
// (required lazily: logs.cjs pulls in electron's app), never to the dead stream.
try { require('./lib/process/bootStdioGuard.cjs').installBootStdioGuard(); } catch { /* the guard must never stop boot */ }
// E2E boot-log tee (SM_E2E=1 + SM_E2E_BOOT_LOG only). Installed AFTER the guard so it wraps
// the guarded write: the tee records every line first, so a dead-stream guard can never
// swallow a line the tee needs. It runs before any app module loads — notably before
// supervisor.cjs startSupervisor logs "[supervisor] started/disabled" during boot.
try { require('./lib/process/bootLogTee.cjs').installBootLogTee(process.env); } catch { /* the tee must never stop boot */ }
// Boot diagnostic (SM_BOOT_DIAG=1, set by the packaged smoke): one stderr line that
// shows whether `electron` resolved to the built-in module or ran in node mode.
if (process.env.SM_BOOT_DIAG === '1') {
  try {
    const e = require('electron');
    let userData;
    try { userData = String(e.app.getPath('userData')); } catch (err) { userData = `error: ${err && err.message}`; }
    process.stderr.write(`[boot-diag] platform=${process.platform} electron=${process.versions.electron} typeof electron=${typeof e} typeof electron.app=${typeof (e && e.app)} ELECTRON_RUN_AS_NODE=${process.env.ELECTRON_RUN_AS_NODE} execPath=${process.execPath} __dirname=${__dirname} userData=${userData}\n`);
  } catch (err) {
    process.stderr.write(`[boot-diag] failed: ${err && err.message}\n`);
  }
}
const { PROC_NAMES, setProcessTitle, inhibitHolderShell } = require('./lib/process/smProcNames.cjs');
// Self-describing `comm` in System Monitor (pn-03). process.argv is a JS copy
// made at startup, so the argv-memory overwrite below never affects the
// `process.argv.includes('--simple')` read further down.
setProcessTitle(PROC_NAMES.main);
const { app, BrowserWindow, ipcMain, dialog, Menu, session, systemPreferences, globalShortcut, shell, clipboard, powerSaveBlocker, protocol } = require('electron');
// Capture every ipcMain.handle registration (before any module registers one) so the
// web-remote ipc:invoke dispatcher calls the exact handlers the renderer calls.
const capturedIpcHandlers = require('./lib/feedback-remote/remoteIpcDispatch.cjs').captureIpcHandlers(ipcMain);
const { spawn, execFile, execFileSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const { schemas, validated } = require('./ipcSchemas.cjs');
const { createProjectFolder } = require('./lib/projectFolder.cjs');
const { cleanChildEnv } = require('./lib/process/cleanEnv.cjs');
const { applyLoginShellPath } = require('./lib/process/loginShellPath.cjs');
const { terminateLosingInstance } = require('./lib/process/singleInstanceGuard.cjs');
const { ensureScopeOomPolicy } = require('./lib/process/scopeOomPolicy.cjs');
const { acquireSchedulerOwnership, releaseSchedulerOwnership } = require('./lib/process/instanceLock.cjs');
const { manager: ptyManager, registerPtyHandlers } = require('./pty.cjs');
const configMgr = require('./config.cjs');
const transcripts = require('./transcripts.cjs');
const sessionsStore = require('./sessionsStore.cjs');
const layoutStore = require('./layoutStore.cjs');
const billing = require('./usage.cjs');
const { probeMcpStatus } = require('./mcpStatus.cjs');
const { checkConfiguredMcpServer } = require('./lib/mcpToolsProbe.cjs');
const logs = require('./logs.cjs');
const crashDiagnostics = require('./crashDiagnostics.cjs');
// Start the local minidump collector before app-ready (required by Electron).
// Catches renderer/GPU SIGSEGV/SIGABRT; OOM-kills leave no dump but are caught
// by the sentinel + render-process-gone hooks in crashDiagnostics.init().
// ELECTRON_RUN_AS_NODE audit: every src/main site (appRuntime, watchdogHelpers,
// seedSchedulerMcp, timeoutShim) sets it only in a child's env / launcher text,
// or deletes it from a copied env — none writes the main process.env, so it
// cannot leak into Electron's own children (crashpad handler included).
// Chromium can't resolve known folders under a stripped Windows profile; pin an explicit
// userData path first (never allowed to stop boot).
try {
  require('./lib/winUserData.cjs').ensureWinUserDataPath({
    app: require('electron').app, env: process.env, platform: process.platform, fs: require('node:fs'), os: require('node:os'),
    log: (m) => process.stderr.write(`${m}\n`),
  });
} catch (err) {
  process.stderr.write(`[win-userdata] fallback failed: ${err && err.message}\n`);
}
crashDiagnostics.startCrashReporter();
const voiceHotkey = require('./voiceHotkey.cjs');
const scheduler = require('./scheduler.cjs');
const { createAdminHttp } = require('./lib/feedback-remote/localAdminHttp.cjs');
const prdCreate = require('./lib/prd/prdCreate.cjs');
const { smfileResponseHeaders, shouldBlockFrameNavigation, smfileUrlToPath } = require('./lib/smfileHeaders.cjs');
const { buildMediaResponse } = require('./lib/util/smfileRange.cjs');
const { appendAuditEvent } = require('./lib/telemetry/auditLog.cjs');
const chatRunner = require('./chatRunner.cjs');
const promptSessionEvents = require('./promptSessionEvents.cjs');
const activeIndexMerge = require('./lib/epic/activeIndexMerge.cjs');
const promptSessionsCreateEpic = require('./lib/epic/promptSessionsCreateEpic.cjs');
const ownerComment = require('./lib/epic/ownerComment.cjs');
const customerFeedbackIpc = require('./lib/feedback-remote/customerFeedbackIpc.cjs');
const siteFeedbackIpc = require('./lib/feedback-remote/siteFeedbackIpc.cjs');
const artifactIpc = require('./lib/epic/artifactIpc.cjs');
const epicWorktreeMint = require('./lib/epic/epicWorktreeMint.cjs');
const epicWorktreeMerge = require('./lib/epic/epicWorktreeMerge.cjs');
const { registerAppPreviewHandlers, getAppPreviewManager } = require('./lib/app-preview/appPreviewIpc.cjs');
const epicWorktreeProjectConfig = require('./lib/epic/epicWorktreeProjectConfig.cjs');
const macroLibrary = require('./lib/persona-macro/macroLibrary.cjs');
const { resolveModelCatalog } = require('./lib/claude/modelCatalog.cjs');
const { checkDelegationReadiness, ensureGuardsInstalled, installGuardHook } = require('./lib/epic/delegationReadiness.cjs');
const { resolveProjectContext } = require('./lib/projectRootResolve.cjs');
const upgradeDrain = require('./lib/scheduler/upgradeDrain.cjs');
const { writeGuardShims } = require('./lib/guardShims.cjs');
const { sendIfAlive } = require('./lib/sendToRenderer.cjs');
/** registerUpdaterIpc's { updater } — the updater.* agent ops call it (null until registered). @type {any} */
let updaterHandle = null;
const adminHttp = createAdminHttp();
require('./adminRouteRegistry.cjs').registerAppAdminRoutes(adminHttp, {
  onMacrosChanged: () => broadcastMacrosChanged(),
  onNeedsYouChanged: broadcastNeedsYouChanged,
  // diagnostics.heap_snapshot agent op snapshots this window only.
  getWindow: () => mainWindow,
  // app.status agent op: the SAME values app:version / app:claude-bin-status / app:home-self-check return.
  getBootStatus: () => ({ version: app.getVersion(), claudeBin: bootClaudeBin, homeSelfCheck: bootHomeSelfCheck }),
  // remaining.cjs agent ops: the Electron-bound functions their IPC handlers call (late-bound; hoisted/assigned below).
  remainingImpl: {
    testFireHook: (/** @type {any} */ p) => testFireHook(p),
    docEditInSession: (/** @type {any} */ p) => require('./docEdit.cjs').docEditViaSession(p),
    pluginAbort: (/** @type {any} */ p) => require('./pluginInstall.cjs').abortInstall(p),
    voiceInstallEngine: () => require('./voiceHotkey.cjs').getVoiceEngine().installEngine({ sender: mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null }),
    voiceSetEngine: (/** @type {any} */ p) => require('./voiceHotkey.cjs').getVoiceEngine().setEngine(null, p),
    updaterCheck: async () => { if (!updaterHandle) throw new Error('updater not registered'); await updaterHandle.updater.checkNow(); return require('./updaterIpc.cjs').getUpdaterStatus(); },
    updaterInstall: (/** @type {{ force: boolean }} */ o) => { if (!updaterHandle) throw new Error('updater not registered'); updaterHandle.updater.requestInstall(o); },
    updaterCancelDeferred: () => { if (!updaterHandle) throw new Error('updater not registered'); updaterHandle.updater.cancelDeferred(); return require('./updaterIpc.cjs').getUpdaterStatus(); },
  },
  // views.cjs agent ops: the Electron-bound / index-local functions their IPC handlers call (late-bound).
  viewsImpl: {
    mcpStatus: () => probeMcpStatus(),
    mcpCheckServer: (/** @type {any} */ p) => checkConfiguredMcpServer(p, { clientVersion: app.getVersion() }),
    engageRulesPath: () => process.env.SESSION_MANAGER_ENGAGE_RULES || null,
    voiceEngineStatus: () => require('./voiceHotkey.cjs').getVoiceEngine().engineStatus(),
    macroJobStatus: (/** @type {any} */ p) => require('./lib/persona-macro/macroJobIpc.cjs').macroJobStatus(p, macroJobIpcDeps),
  },
  // Agent ops (lib/agentOps): true when the window was alive to receive it.
  sendToRenderer: (/** @type {string} */ channel, /** @type {any} */ payload) => {
    const alive = !!(mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed());
    sendIfAlive(mainWindow, channel, payload);
    return alive;
  },
});
// Event-driven epic_state_changed (lib/epic/epicStateEmitter.cjs): chat turns poke it,
// and its job rows wait for any in-flight queue write before a recompute reads them.
{
  const epicStateEmitter = require('./lib/epic/epicStateEmitter.cjs');
  epicStateEmitter.configureEpicStateEmitter({ isTabBusy: chatRunner.isTabBusy, listJobs: () => scheduler.remote.listJobRowsSettled() });
  epicStateEmitter.startEpicStateEmitter();
}
// Outside apps' "Needs you" items (lib/feedback-remote/needsYouStore.cjs); changes broadcast `needsYou:changed`.
function broadcastNeedsYouChanged() {
  sendIfAlive(mainWindow, 'needsYou:changed', {});
}
// The Dashboard's side: list open items + record the owner's answer (same broadcast).
require('./lib/feedback-remote/needsYouIpc.cjs').registerNeedsYouIpc({ ipcMain, onChanged: broadcastNeedsYouChanged });
const supervisor = require('./supervisor.cjs');
const watchers = require('./watchers.cjs');
const queueOps = require('./queueOps.cjs');
const pluginInstall = require('./pluginInstall.cjs');
const { seedDevPlugin } = require('./seedDevPlugin.cjs');
const { seedAgentPersonas } = require('./seedAgentPersonas.cjs');
const { seedDemoVideoKit } = require('./lib/demo-video-kit/seedKit.cjs');
const { seedSchedulerMcp } = require('./seedSchedulerMcp.cjs');
const { runSeedersSerially } = require('./lib/runSeeders.cjs');
const { getSeedStatus } = require('./seedStatus.cjs');
const otel = require('./otel.cjs');
const otelSettings = require('./otelSettings.cjs');
const { registerHistoryAggregatorHandlers, finalizeClosedDays, refreshIntradayToday } = require('./historyAggregator.cjs');
const runLogRetention = require('./lib/scheduler/runLogRetention.cjs');
const { registerHistoryDashboardHandlers } = require('./historyDashboard.cjs');
const { registerLoopEfficiencyHandlers } = require('./loopEfficiencyHandlers.cjs');
const { registerTokenAttributionHandlers } = require('./tokenAttributionHandlers.cjs');
const { registerValidationQualityHandlers } = require('./validationQualityHandlers.cjs');
const { tryAcquireLock, releaseLock, DEFAULT_LOCK_PATH } = require('./lib/scheduler/watchdogHelpers.cjs');
const { createIntradayRefresh } = require('./lib/intradayRefresh.cjs');
const schedulerConfig = require('./lib/scheduler/schedulerConfig.cjs');
const memoryTool = require('./memoryTool.cjs');
const { registerMemoryAggregateIpc } = require('./memoryAggregate.cjs');
const { registerProjectBriefIpc } = require('./projectBrief.cjs');
const { registerProjectPagesIpc, attachWindow: attachProjectPagesWindow, closeAllOutputWatchers: closeAllProjectPagesWatchers } = require('./projectPages.cjs');
const promptSessionTranscript = require('./promptSessionTranscript.cjs');
const { computeEpicDelegationStats } = require('./lib/epic/epicDelegationStats.cjs');
const git = require('./git.cjs');
const heapSnapshot = require('./heapSnapshot.cjs');
const filesIpc = require('./files.cjs');
const { registerDocEditHandlers, attachWindow: attachDocEditWindow } = require('./docEdit.cjs');
const webRemote = require('./webRemote.cjs');
{
  const { createRemoteIpcDispatcher } = require('./lib/feedback-remote/remoteIpcDispatch.cjs');
  webRemote.setIpcDispatcher(createRemoteIpcDispatcher({
    surface: require('./../preload/apiSurface.cjs'),
    handlers: capturedIpcHandlers,
    getConfig: () => webRemote.loadConfig(),
    fenceCtx: {
      homeDir: os.homedir(),
      realpath: (p) => require('./lib/insideHome.cjs').realpath(p),
      projectRoots: () => {
        try {
          const data = JSON.parse(fs.readFileSync(sessionsStore.storePath(), 'utf8'));
          return (data.tabs || []).map((t) => t && t.cwd).filter((c) => typeof c === 'string' && c);
        } catch { return []; }
      },
    },
  }));
  // Paired services (cmd:mcp over the relay) act only through the admin routes, in process.
  webRemote.setServiceInvoker((method, routePath, opts) => adminHttp.invoke(method, routePath, opts));
}
const { registerAgentsHandlers } = require('./agentsIpc.cjs');
const { registerTelemetryHandlers } = require('./telemetryIpc.cjs');
const { registerUpdaterIpc } = require('./updaterIpc.cjs');
const { registerLoginItemIpc } = require('./loginItemIpc.cjs');
const { listExchanges } = require('./exchanges.cjs');
const { resolveClaudeBin } = require('./lib/claude/claudeBin.cjs');
const { checkInsideHome, assertInsideHome } = require('./lib/insideHome.cjs');
const { openInEditor, openFileInEditor, openInFinder, openInTerminal } = require('./lib/openExternalApp.cjs');
const { checkPrereqs, runPrereqFix } = require('./lib/prereqs.cjs');
const { rebuildActiveIndex } = require('./lib/epic/activeIndexRebuild.cjs');
const { activeIndexPath: promptSessionsActiveIndexPath } = require('./lib/epic/epicMint.cjs');
const { allProjectCwds } = require('./lib/activeSessions.cjs');
const { scheduleBootSelfHeal } = require('./lib/bootSelfHeal.cjs');

let mainWindow = null;
let rebooting = false;
// powerSaveBlocker handle — keeps the system from suspending while the app runs
// so the scheduler's polling and jobs aren't frozen. -1 = not held.
let powerBlockerId = -1;
// Linux-only backstop. Electron's `powerSaveBlocker('prevent-app-suspension')`
// leans on org.gnome.SessionManager, which COSMIC (Pop!_OS 24.04+) doesn't
// implement — under COSMIC it silently registers only a *delay*-mode logind
// lock, which postpones suspend by seconds instead of blocking it, so the
// machine idle-suspends with the app open. We spawn our own block-mode
// `systemd-inhibit` child, which talks straight to logind and is
// desktop-agnostic. Handle to the child so we can release it on quit.
let systemdInhibitChild = null;
// Belt-and-suspenders: re-assert the inhibitor on a slow cadence so it can never
// stay dead (idempotent — startSystemdInhibit no-ops if a live holder exists).
let inhibitReassertTimer = null;

function startSystemdInhibit() {
  if (process.platform !== 'linux') return;
  // Idempotent: if a live child already holds the lock, don't spawn a second.
  if (systemdInhibitChild && systemdInhibitChild.exitCode === null && !systemdInhibitChild.killed) return;
  try {
    // `sleep:idle` blocks both explicit suspend and the idle-action timer.
    // The holder is a poll on OUR pid rather than `sleep infinity`: when the
    // main process dies — graceful quit, SIGKILL, OR an OOM crash — `kill -0`
    // fails within one tick and the holder exits, releasing the lock. Without
    // this the child reparents to init on a hard kill and the inhibitor leaks
    // forever (one stranded lock per crash). 5s tick = worst-case 5s of stale
    // lock after death, which errs toward "stay awake" — the safe direction.
    // Absolute path — a GUI/desktop-launched Electron can boot with a minimal
    // PATH that lacks /usr/bin, so a bare `systemd-inhibit` would ENOENT.
    const inhibitBin = require('node:fs').existsSync('/usr/bin/systemd-inhibit')
      ? '/usr/bin/systemd-inhibit' : 'systemd-inhibit';
    const child = spawn(inhibitBin, [
      '--what=sleep:idle',
      '--who=Claude Session Manager',
      '--why=Scheduler polling and claude -p jobs must survive idle',
      '--mode=block',
      // sm-inhibit-hold: aliased shell so the permanent holder is attributable
      // in System Monitor (its `sleep 5` child stays a bare `sleep`, parented
      // under it). Falls back to plain /bin/sh if the alias can't be made.
      inhibitHolderShell(), '-c', `while kill -0 ${process.pid} 2>/dev/null; do sleep 5; done`,
    ], { stdio: 'ignore', detached: false });
    child.on('error', (e) => {
      logs.writeLine({ scope: 'main', level: 'warn', message: 'systemd-inhibit spawn failed', meta: { error: e?.message } });
    });
    // Self-heal: if the holder ever dies while the app is alive (a missed
    // suspend, an external kill, a transient spawn that didn't hold), revive it.
    // Without this the lock is held exactly once at boot and never recovers —
    // the machine then idle-suspends with the app open (the reported bug).
    child.on('exit', (code, signal) => {
      logs.writeLine({ scope: 'main', level: 'warn', message: 'systemd-inhibit holder exited', meta: { code, signal } });
      if (!teardownDone && systemdInhibitChild === child) {
        systemdInhibitChild = null;
        setTimeout(() => { if (!teardownDone) startSystemdInhibit(); }, 2000);
      }
    });
    if (child.pid) {
      systemdInhibitChild = child;
      logs.writeLine({ scope: 'main', level: 'info', message: 'systemd-inhibit block lock held', meta: { pid: child.pid } });
    }
  } catch (e) {
    logs.writeLine({ scope: 'main', level: 'warn', message: 'systemd-inhibit unavailable', meta: { error: e?.message } });
  }
}

function stopSystemdInhibit() {
  if (systemdInhibitChild) {
    try { systemdInhibitChild.kill('SIGTERM'); } catch { /* */ }
    systemdInhibitChild = null;
  }
}

// Boot diagnostics — populated at app.whenReady so the renderer can poll their
// state via IPC and surface toasts on the failure paths. The first-paint
// deadline timer reads these into the boot log if ready-to-show never fires.
let bootClaudeBin = { resolved: 'claude', foundOnDisk: false };
let bootHomeSelfCheck = { ok: true };
const bootRecentIpcInvocations = [];
let firstPaintTimer = null;

// Wrap ipcMain.handle once to track which channels the renderer actually
// invokes — the boot log dumps the last 5 so a hang is attributable to a
// specific handler.
const originalIpcHandle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = function trackedHandle(channel, listener) {
  return originalIpcHandle(channel, (...args) => {
    bootRecentIpcInvocations.push({ channel, at: new Date().toISOString() });
    if (bootRecentIpcInvocations.length > 5) bootRecentIpcInvocations.shift();
    return listener(...args);
  });
};

const REBOOT_LOG = path.join(os.homedir(), '.claude', 'session-manager-reboot.log');

// Guards refreshIntradayToday() with the same O_EXCL lock file the external
// watchdog's finalize pass uses, so an in-app refresh tick and an offline
// finalize pass never interleave writes to the rollup file. A contended lock
// just means this tick is skipped — the next timer tick (or the next boot)
// retries, so skipping is always safe.
const runIntradayRefresh = createIntradayRefresh({
  tryAcquireLock, releaseLock, lockPath: DEFAULT_LOCK_PATH, refresh: refreshIntradayToday, logs,
});

function logReboot(line) {
  try {
    fs.mkdirSync(path.dirname(REBOOT_LOG), { recursive: true });
    // 0o600 — reboot log can include npx paths and pid traces. Match the
    // mode used by logs.cjs / otelSettings.cjs for consistency.
    fs.appendFileSync(REBOOT_LOG, `[${new Date().toISOString()}] ${line}\n`, { mode: 0o600 });
  } catch { /* best-effort */ }
}

// Writes a diagnostic dump when the renderer fails to fire ready-to-show
// within the boot deadline. Sync I/O is fine — this is the failure path and
// the user is already staring at a blank window.
function writeFirstPaintFailureLog() {
  try {
    const logDir = path.join(os.homedir(), '.claude', 'session-manager', 'logs');
    fs.mkdirSync(logDir, { recursive: true });

    const ymd = new Date().toISOString().slice(0, 10);
    const logPath = path.join(logDir, `boot-${ymd}.log`);

    const homeCheck = checkInsideHome(os.homedir());
    const lines = [
      `=== first-paint deadline exceeded @ ${new Date().toISOString()} ===`,
      `process.versions: ${JSON.stringify(process.versions)}`,
      `process.platform: ${process.platform}`,
      `process.arch: ${process.arch}`,
      `os.homedir(): ${os.homedir()}`,
      `claudeBin: ${JSON.stringify(bootClaudeBin)}`,
      `homeSelfCheck: ${JSON.stringify(homeCheck)}`,
      `recentIpcInvocations: ${JSON.stringify(bootRecentIpcInvocations)}`,
      'RENDERER DID NOT FIRE ready-to-show WITHIN 10s — likely renderer JS error or main-process IPC hang.',
      '',
    ];
    fs.appendFileSync(logPath, lines.join('\n'), { mode: 0o600 });

    // Keep last 3 boot-*.log files; unlink older ones.
    try {
      const entries = fs.readdirSync(logDir)
        .filter((f) => /^boot-\d{4}-\d{2}-\d{2}\.log$/.test(f))
        .map((f) => {
          const full = path.join(logDir, f);
          let mtimeMs = 0;
          try { mtimeMs = fs.statSync(full).mtimeMs; } catch { /* */ }
          return { full, mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const e of entries.slice(3)) {
        try { fs.unlinkSync(e.full); } catch { /* */ }
      }
    } catch { /* */ }
  } catch (err) {
    console.error('[firstPaint] failed to write boot log:', err?.message);
  }
}

const { isPackagedApp } = require('./lib/appRuntime.cjs');

function resolveNpx() {
  const isWin = process.platform === 'win32';
  try {
    const out = execFileSync(isWin ? 'where' : 'which', ['npx'], {
      encoding: 'utf8',
      env: process.env,
    }).trim().split(/\r?\n/)[0];
    if (out && fs.existsSync(out)) return out;
  } catch { /* fall through to candidates */ }

  const candidates = isWin
    ? []
    : ['/usr/local/bin/npx', '/opt/homebrew/bin/npx', '/usr/bin/npx'];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  const nvm = path.join(os.homedir(), '.nvm', 'versions', 'node');
  try {
    const versions = fs.readdirSync(nvm).sort().reverse();
    for (const v of versions) {
      const p = path.join(nvm, v, 'bin', 'npx');
      if (fs.existsSync(p)) return p;
    }
  } catch { /* no nvm */ }
  return null;
}

function relaunchViaNpx() {
  const npxPath = resolveNpx();
  if (!npxPath) throw new Error('npx not found on PATH');

  fs.mkdirSync(path.dirname(REBOOT_LOG), { recursive: true });
  const logFd = fs.openSync(REBOOT_LOG, 'a', 0o600);
  // `--yes` auto-accepts install prompt; `@latest` forces registry resolution
  // of the dist-tag so a freshly published version is picked up.
  const child = spawn(npxPath, ['--yes', 'claude-code-session-manager@latest'], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: cleanChildEnv(),
  });
  // fd was dup'd into the child at spawn time; closing the parent copy frees
  // our file table slot and ensures the child owns the lifetime of the log.
  try { fs.closeSync(logFd); } catch { /* */ }

  if (!child.pid) throw new Error('spawn returned no pid');
  logReboot(`spawned ${npxPath} pid=${child.pid}`);
  child.unref();
  return child;
}

/**
 * rebootApp({force}) — restart is a REQUEST that drains first and never kills
 * (lib/scheduler/upgradeDrain.cjs): dispatch pauses, running jobs finish, then the
 * scheduler's heartbeat-driven drain calls performReboot(). `force: true`
 * keeps the old immediate behaviour (kills running executors) for humans who
 * accept the cost.
 */
async function rebootApp({ force = false } = {}) {
  if (force) {
    logReboot('force reboot requested — immediate, not draining');
    // This reboot IS the restart any pending request asked for; never leave one
    // behind for the next boot to drain and restart a second time.
    const retired = upgradeDrain.retireRestartRequestBestEffort();
    if (!retired.ok) logReboot(`could not retire restart request (continuing): ${retired.error}`);
    return performReboot();
  }
  const request = upgradeDrain.requestRestart({ reason: 'user-reboot', requestedBy: 'user' });
  logReboot(`restart requested (drain first): ${request.requestedAt}`);
}

// Registered as the scheduler's drain-complete exit path (zero running jobs).
scheduler.setRestartHandler(() => performReboot());

async function performReboot() {
  ptyManager.killAll();
  configMgr.closeAllWatchers();
  closeAllProjectPagesWatchers();
  transcripts.closeAll();
  watchers.manager.killAll();

  // Rewrite persisted tabs with fresh session IDs so the next boot starts
  // new claude sessions instead of resuming old ones.
  await sessionsStore.markFreshRestart();

  const useDevServer = process.env.SM_DEV === '1';
  if (useDevServer) {
    // Dev mode: can't exit — concurrently -k would kill Vite too.
    // Flag prevents window-all-closed from calling app.quit().
    rebooting = true;
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy();
    createWindow();
    ptyManager.attachWindow(mainWindow);
    configMgr.attachWindow(mainWindow);
    transcripts.attachWindow(mainWindow);
    voiceHotkey.init(mainWindow).catch((e) => {
      logs.writeLine({ scope: 'voice-hotkey', level: 'error', message: 'reinit failed', meta: { error: e?.message } });
    });
    scheduler.attachWindow(mainWindow);
    watchers.attachWindow(mainWindow);
    pluginInstall.attachWindow(mainWindow);
    webRemote.attachWindow(mainWindow);
    chatRunner.attachWindow(mainWindow);
    promptSessionEvents.attachWindow(mainWindow);
    attachDocEditWindow(mainWindow);
    attachProjectPagesWindow(mainWindow);
    rebooting = false;
    return;
  }

  // Bounded-lifetime marker: the watchdog must not relaunch a second instance
  // during this deliberate exit window (single-instance-lock race).
  upgradeDrain.markRestarting();
  if (isPackagedApp()) {
    // Installer build: no npx — restart the app binary in place.
    logReboot('packaged build: app.relaunch()');
    app.relaunch();
    runShutdownCleanup();   // app.exit bypasses will-quit
    app.exit(0);
    return;
  }
  let childOk = false;
  try {
    const child = relaunchViaNpx();
    // Wait briefly for async ENOENT/spawn errors to surface before we exit —
    // spawn reports missing binaries via the 'error' event, not synchronously.
    await new Promise((resolve) => {
      const timer = setTimeout(() => { childOk = true; resolve(); }, 400);
      child.once('error', (err) => {
        clearTimeout(timer);
        logReboot(`child error: ${err.message}`);
        resolve();
      });
    });
  } catch (err) {
    logReboot(`relaunchViaNpx threw: ${err.message}`);
    console.warn('[main] npx relaunch failed:', err.message);
  }

  if (!childOk) {
    logReboot('falling back to app.relaunch()');
    app.relaunch();
  }
  runShutdownCleanup();   // app.exit bypasses will-quit
  app.exit(0);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1500,
    height: 950,
    minWidth: 1100,
    minHeight: 700,
    title: 'Claude Session Manager',
    backgroundColor: '#0b0d10',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Enables Chromium's built-in PDF viewer so the Editor's PdfPane iframe
      // renders .pdf over smfile:// instead of triggering a download. The only
      // Pepper "plugin" in modern Electron is the PDF viewer (Flash is gone).
      plugins: true,
    },
  });

  // Boot-time detection 3: if ready-to-show never fires (blank window from
  // renderer JS error or main-process IPC hang), write a diagnostic dump so
  // the user has a postmortem instead of just an empty window.
  if (firstPaintTimer) clearTimeout(firstPaintTimer);
  firstPaintTimer = setTimeout(() => { writeFirstPaintFailureLog(); }, 10_000);

  mainWindow.once('ready-to-show', () => {
    if (firstPaintTimer) { clearTimeout(firstPaintTimer); firstPaintTimer = null; }
    mainWindow.maximize();
    mainWindow.show();
  });

  // Bounded auto-recovery for a crashed / hung / failed-to-load renderer.
  require('./lib/rendererRecovery.cjs').attachRendererRecovery(mainWindow.webContents, { logs });

  // Capture the window + webContents at registration. The module-level
  // `mainWindow` is nulled in 'closed' while the app stays alive (macOS), so a
  // late-firing listener must never dereference it (telemetry: uncaught
  // "Cannot read properties of null (reading 'webContents')", v0.132.0).
  const win = mainWindow;
  const wc = win.webContents;

  // Release the previous renderer frame's chokidar watches on Ctrl+R / HMR
  // reloads (avoids refcount ratcheting); id captured inside the helper.
  configMgr.bindWatchReleaseOnNavigation(wc);

  // CSP (frame-src/connect-src) does not govern a subframe navigating itself —
  // a demo-video document could still exfiltrate data via meta refresh or
  // `location.href = 'https://…'`. Block any such navigation out of an
  // smfile:// demo-video subframe.
  wc.on('will-frame-navigate', (details) => {
    if (shouldBlockFrameNavigation({
      isMainFrame: details.isMainFrame,
      currentUrl: details.frame?.url,
      targetUrl: details.url,
    })) {
      details.preventDefault();
      console.warn('[main] blocked will-frame-navigate to', details.url);
    }
  });

  // Native right-click menu — Copy / Paste / Select All everywhere. Roles
  // hook into Electron's built-in clipboard/selection plumbing, which xterm.js
  // (and Monaco, and Tiptap) all participate in via the standard DOM
  // selection API, so this single block covers Terminal + Doc Editor + plain
  // text inputs without per-component wiring.
  wc.on('context-menu', (_e, params) => {
    const items = [];
    if (params.editFlags.canCopy) items.push({ label: 'Copy', role: 'copy' });
    if (params.editFlags.canPaste) items.push({ label: 'Paste', role: 'paste' });
    if (items.length) items.push({ type: 'separator' });
    items.push({ label: 'Select All', role: 'selectAll' });
    Menu.buildFromTemplate(items).popup({ window: win });
  });

  const distIndex = path.join(__dirname, '..', '..', 'dist', 'index.html');
  const useDevServer = process.env.SM_DEV === '1';
  if (useDevServer) {
    mainWindow.loadURL('http://localhost:5173');
  } else if (fs.existsSync(distIndex)) {
    mainWindow.loadFile(distIndex);
  } else {
    // Hard-fail in production rather than silently load a remote URL. If
    // dist/index.html is missing the install is broken — surface clearly
    // instead of blindly trying http://localhost:5173, which would (a) load
    // remote content and (b) almost always fail in a packaged install.
    console.error('[main] dist/index.html missing and SM_DEV is not set — refusing to load remote content. Reinstall or set SM_DEV=1 for dev.');
    runShutdownCleanup();   // app.exit bypasses will-quit
    app.exit(1);
    return;
  }

  mainWindow.on('closed', () => {
    if (firstPaintTimer) { clearTimeout(firstPaintTimer); firstPaintTimer = null; }
    mainWindow = null;
    require('./lib/ambient/ambientWindow.cjs').closeAmbientWindow();
  });
}

// --- IPC skeleton (filled in later phases) ---

ipcMain.handle('app:version', () => app.getVersion());


ipcMain.handle('app:home-dir', () => os.homedir());

ipcMain.handle('app:cwd', () => process.cwd());

// E2E plumbing: tests set SM_E2E=1 to suppress the voice wizard auto-trigger.
// The renderer reads this once on mount.
ipcMain.handle('app:is-e2e', () => process.env.SM_E2E === '1');

// Simple mode: `npx claude-code-session-manager --simple` boots straight into a
// single full-window terminal running `claude --dangerously-skip-permissions`
// in the directory the command was run from — no nav, tabs, or config surface.
// The flag arrives via bin/cli.cjs, which forwards process.argv to Electron.
// cwd is the launch dir (cli.cjs inherits the user's shell cwd).
ipcMain.handle('app:launch-mode', () => ({
  simple: process.argv.includes('--simple'),
  cwd: process.cwd(),
}));

// MCP Servers tab (PRD 456 consumes this): probes live connection status via
// `claude mcp list`. Read-only, single in-flight call — no polling.
ipcMain.handle('mcp:status', () => probeMcpStatus());

// Extensions MCP detail: check ONE configured server on demand (initialize →
// tools/list, lib/mcpToolsProbe.cjs). The payload only NAMES the server; its
// config is read from disk in main, so the renderer can't choose what is spawned.
ipcMain.handle('mcp:check-server', validated(schemas.mcpCheckServer, async (p) => {
  if (p.source === 'project') configMgr.validatePath(p.cwd);
  return checkConfiguredMcpServer(p, { clientVersion: app.getVersion() });
}));

// Macro library (macroLibrary.cjs): global machine-local one-click sidebar
// macros (agent + tag + prompt). Store path is fixed in-module; the renderer
// never supplies it. Mutations broadcast `macros:changed`.
function broadcastMacrosChanged() {
  sendIfAlive(mainWindow, 'macros:changed', {});
}
ipcMain.handle('macros:list', () => macroLibrary.listMacros());
// Background macro jobs: dispatch a built-in macro as a scheduler PRD inside an existing Epic.
// createPrd is wired exactly as chat:create-prd (below) so its own reconcile request queues the row.
const macroJobIpcDeps = {
  schemas,
  validatePath: require('./config.cjs').validatePath,
  readActiveIndex: require('./lib/epic/epicMint.cjs').readActiveIndex,
  createPrd: (input) => prdCreate.createPrd(input, scheduler.remote),
  loadJobs: async () => (await require('./lib/scheduler/queueStore.cjs').readMerged()).jobs || [],
  archivePrd: (slug, cwd) => queueOps.archiveMany([slug], cwd),
  // Durable 'job-not-queued' notice on the Epic when a dispatch fails (PRD 2950).
  appendResponseEventWithReason: promptSessionEvents.appendResponseEventWithReason,
};
require('./lib/persona-macro/macroJobIpc.cjs').registerMacroJobIpc(ipcMain, macroJobIpcDeps);
// Project Video review step: list + human decide (approve / ask for changes). Same deps
// as macroJobIpc — a decision dispatches through runToolJob. Renderer IPC only.
require('./lib/project-pages/videoReviewIpc.cjs').registerVideoReviewIpc(ipcMain, macroJobIpcDeps);
require('./lib/project-pages/videoStylesIpc.cjs').registerVideoStylesIpc(ipcMain, macroJobIpcDeps);
// 'Scripts may run Demo Video' switch: get + the human-click set (by.via 'ui'). Renderer IPC only.
require('./lib/project-pages/videoScriptSwitchIpc.cjs').registerVideoScriptSwitchIpc(ipcMain, {
  schemas,
  validatePath: require('./config.cjs').validatePath,
});
// Voices screen: list/preview + the ONLY writer of voice approvals and deletions.
// Renderer IPC only — no admin route or MCP tool approves, changes or deletes a voice.
require('./lib/project-pages/voicesIpc.cjs').registerVoicesIpc(ipcMain, {
  schemas,
  validatePath: require('./config.cjs').validatePath,
});
// Desktop control (FreeFall): renderer IPC over the same runtime + settings as /admin/desktop/*.
require('./lib/desktop/desktopIpc.cjs').registerDesktopIpc(ipcMain, { schemas });
// Ambient Agent: one runtime (ledger, drivers, service) + its ambient:* IPC; boots enabled from ambient.json.
{
  const getWindows = () => BrowserWindow.getAllWindows();
  const ambientRuntime = require('./lib/ambient/ambientBoot.cjs').createAmbientRuntime({ getWindows });
  require('./lib/ambient/ambientIpc.cjs').registerAmbientIpc(ipcMain, { schemas, getWindows, runtime: ambientRuntime, getMainWindow: () => mainWindow });
  const ambientWindow = require('./lib/ambient/ambientWindow.cjs');
  ambientRuntime.onEnabledChanged((on) => {
    if (!on) { ambientWindow.closeAmbientWindow(); return; }
    app.whenReady().then(() => { try { ambientWindow.openAmbientWindow({ BrowserWindow }); } catch (e) { console.error('[ambient] window open failed', e); } });
  });
  // Stop hotkey (ambient.json stopHotkey) live only while Ambient is on; refusal is spoken once.
  const ambientHotkey = require('./lib/ambient/ambientHotkey.cjs');
  let ambientHotkeyWarned = null;
  ambientRuntime.onEnabledChanged((on) => {
    app.whenReady().then(() => {
      let accelerator;
      try { accelerator = require('./lib/ambient/ambientSettings.cjs').readAmbientSettings().stopHotkey; } catch { /* */ }
      const r = ambientHotkey.syncStopHotkey({ enabled: on, accelerator, onStop: () => ambientRuntime.service.stop() });
      if (on && !r.registered && ambientHotkeyWarned !== r.reason) {
        ambientHotkeyWarned = r.reason;
        try { ambientRuntime.service.say(ambientHotkey.unavailableMessage(r.reason)); } catch { /* */ }
      } else if (r.registered) ambientHotkeyWarned = null;
    });
  });
  ambientRuntime.bootEnable();
}
// claudeConfig (lib/claudeConfig.cjs): key-scoped read/patch of Claude's JSON config files.
// A successful patch broadcasts `config:changed` so renderer state refreshes.
ipcMain.handle('claudeConfig:read', validated(schemas.claudeConfigRead, async (p) => {
  if (p.cwd) configMgr.validatePath(p.cwd);
  return require('./lib/claudeConfig.cjs').read(p);
}));
ipcMain.handle('claudeConfig:patch', validated(schemas.claudeConfigPatch, async (p) => {
  if (p.cwd) configMgr.validatePath(p.cwd);
  const result = await require('./lib/claudeConfig.cjs').patch(p);
  let mtimeMs = 0;
  try { mtimeMs = (await require('node:fs/promises').stat(result.path)).mtimeMs; } catch { /* ignore */ }
  sendIfAlive(mainWindow, 'config:changed', { path: result.path, mtimeMs, kind: 'change' });
  return result;
}));
// toolRisk (lib/claude/toolRiskIpc.cjs): System/Project tool-risk marks + the Project
// interactive opt-in that installs/removes guard-tool-risk in <cwd>/.claude/settings.json.
require('./lib/claude/toolRiskIpc.cjs').registerToolRiskIpc(ipcMain, {
  schemas,
  validated,
  validatePath: configMgr.validatePath,
  onChanged: ({ path: changedPath }) => sendIfAlive(mainWindow, 'config:changed', { path: changedPath, mtimeMs: Date.now(), kind: 'change' }),
});
ipcMain.handle('macros:save', validated(schemas.macrosSave, async (payload) => {
  // A Project Video tool with a job must be runnable by its mission or persona (projectVideoToolCheck.cjs);
  // a refusal throws so the editor shows the reason. Every other save is unchanged.
  const existing = payload.id ? (await macroLibrary.listMacros()).find((m) => m.id === payload.id) : undefined;
  const surface = payload.surface ?? existing?.surface;
  const job = payload.job !== undefined ? payload.job : existing?.job;
  const projects = payload.projects ?? existing?.projects;
  if (surface === 'project-video' && job && typeof job === 'object'
    && Array.isArray(projects) && projects.length === 1 && projects[0] !== macroLibrary.ALL_PROJECTS) {
    const { checkProjectVideoToolRunnable, missionAfterSave } = require('./lib/persona-macro/projectVideoToolCheck.cjs');
    const verdict = await checkProjectVideoToolRunnable({
      cwd: projects[0], agentName: payload.agentName, mission: missionAfterSave(payload, existing), job,
    });
    if (!verdict.ok) throw new Error(verdict.error);
  }
  const macro = await macroLibrary.saveMacro(payload);
  broadcastMacrosChanged();
  return macro;
}));
ipcMain.handle('macros:delete', validated(schemas.macrosDelete, async (payload) => {
  const result = await macroLibrary.deleteMacro(payload);
  broadcastMacrosChanged();
  return result;
}));
ipcMain.handle('macros:remove-from-project', validated(schemas.macrosRemoveFromProject, async (payload) => {
  const result = await macroLibrary.removeMacroFromProject(payload);
  if (result.ok) broadcastMacrosChanged();
  return result;
}));
ipcMain.handle('macros:set-project', validated(schemas.macrosSetProject, async (payload) => {
  const result = await macroLibrary.setMacroProject(payload);
  if (result.ok) broadcastMacrosChanged();
  return result;
}));

// Live model/effort catalog (modelCatalog.cjs) — never throws; `force` bypasses its cache.
ipcMain.handle('models:catalog', validated(schemas.modelsCatalog, (payload) =>
  resolveModelCatalog(payload)));

// "Can this project actually delegate?" probe (PRD: delegation-readiness).
// Structured data over the preconditions for scheduler_create_prd being in an
// agent's tool list at all — surfacing it in the UI is a sibling PRD.
//
// Self-heals BEFORE computing the checks (PRD: guards-auto-install) — Fix It
// used to be the only call site for the three guard installers, so every
// project the human opened started red and demanded three manual clicks.
// ensureGuardsInstalled never rejects on its own, but it is still awaited
// inside a try/catch here so a future change to it can never turn this into
// a rejected IPC handler.
//
// `cwd` is normalized to its real project root via the SAME resolver
// prdAdminRoutes.cjs's session_manager_help readiness route already uses
// (projectRootResolve.cjs's resolveProjectContext) before either the install
// or the read-back check runs, so a worktree/ops-internal cwd can't install
// into one path while the banner reads another.
ipcMain.handle('app:delegation-readiness', validated(schemas.delegationReadinessCwd, async (payload) => {
  const resolved = resolveProjectContext({ cwd: payload.cwd });
  const cwd = resolved.cwd || payload.cwd;
  try {
    await ensureGuardsInstalled(cwd);
  } catch { /* auto-install must never block the readiness probe itself */ }
  const first = await checkDelegationReadiness({ ...payload, cwd });
  const failing = (first?.checks || []).some((c) => !c.ok && (c.id === 'dev-plugin' || c.id === 'scheduler-mcp'));
  if (!failing) return first;
  // Repair at point of use (at most once per check per app run) — the boot seeders give up after 3 attempts.
  try {
    await require('./lib/epic/delegationSelfHeal.cjs').selfHealDelegation({
      checks: first.checks,
      homeDir: os.homedir(),
      deps: { awaitBootSeeding: () => bootSeedingPromise, cwd },
    });
  } catch { /* self-heal never blocks the probe */ }
  return checkDelegationReadiness({ ...payload, cwd });
}));
let bootSeedingPromise = Promise.resolve();

// Every guard-install attempt is logged from MAIN, not the renderer — a
// press that never reaches this process (e.g. a renderer talking to an
// older main with no handler for the channel, Electron's own "No handler
// registered for ..." rejection) leaves no line here, which is exactly what
// makes it distinguishable from a press that reached main and failed. Uses
// opsErrorLog.appendError (the sole writer of the `logs` ops namespace) so
// the record lands in the project's own
// session-manager-operations/logs/errors-<date>.jsonl, same shape as every
// other structured error line.
// logGuardInstallAttempt + handleGuardInstall live in delegationReadiness.cjs
// (installGuardHook) so the guard.install agent op calls the same function.

// The three readiness checks with a sanctioned one-press install. Session
// Manager standardizes on the REFERENCE approach (absolute path to this
// repo's guard script, never a vendored copy) — see installPrdWriteGuard's
// header. prd-write-guard and destructive-git-guard stay separate handlers
// (and separate PreToolUse entries) because those two hooks have different
// matchers: Write|Edit|NotebookEdit vs Bash — installDestructiveGitGuard's
// header. inline-implementation-guard shares prd-write-guard's matcher, so
// its installer appends into that SAME matcher's `hooks` array instead.
ipcMain.handle('app:install-prd-write-guard', validated(schemas.delegationReadinessCwd, (payload) =>
  installGuardHook('prd-write-guard', payload)
));
ipcMain.handle('app:install-destructive-git-guard', validated(schemas.delegationReadinessCwd, (payload) =>
  installGuardHook('destructive-git-guard', payload)
));
ipcMain.handle('app:install-inline-implementation-guard', validated(schemas.delegationReadinessCwd, (payload) =>
  installGuardHook('inline-implementation-guard', payload)
));
ipcMain.handle('app:install-self-schedule-guard', validated(schemas.delegationReadinessCwd, (payload) =>
  installGuardHook('self-schedule-guard', payload)
));

ipcMain.handle('app:engage-rules-path', () => process.env.SESSION_MANAGER_ENGAGE_RULES || null);

// Boot diagnostics — renderer polls these to surface toasts when `claude` isn't
// on disk or the home self-check failed (e.g. macOS /Users symlink mismatch).
ipcMain.handle('app:claude-bin-status', () => bootClaudeBin);
ipcMain.handle('app:home-self-check', () => bootHomeSelfCheck);
ipcMain.handle('app:prereqs', async () => await checkPrereqs());
// Renderer sends only an id; the command always comes from a fresh main-side probe.
ipcMain.handle('app:prereqs-run-fix', (_e, id) => runPrereqFix(id));
// First-boot seeder outcomes ('done' | 'pending' | 'exhausted' per seeder),
// read live from each seeder's own marker file — see seedStatus.cjs.
ipcMain.handle('app:seed-status', () => getSeedStatus());

ipcMain.handle('app:pick-directory', async () => {
  console.log('[main] pick-directory invoked');
  const result = await dialog.showOpenDialog(mainWindow, {
    // createDirectory is macOS-only (it adds the picker's "New Folder"
    // button there). Linux/Windows users create folders via the in-app
    // Start new project form (app:create-project-folder, below).
    properties: ['openDirectory', 'createDirectory'],
    defaultPath: os.homedir(),
    title: 'Open a project folder — or create a new one to start a project',
  });
  console.log('[main] pick-directory result:', result);
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

ipcMain.handle('app:create-project-folder', validated(schemas.appCreateProjectFolder, async (payload) => {
  const result = await createProjectFolder(payload);
  console.log('[main] create-project-folder', result.ok ? 'ok' : result.code, JSON.stringify({ parentDir: payload.parentDir, name: payload.name }));
  return result;
}));

ipcMain.on('app:reboot-app', (_e, opts) => { rebootApp({ force: opts?.force === true }).catch((e) => logReboot(`reboot failed: ${e?.message}`)); });

// Image paste — Ctrl+V in the Terminal pane. Reads the OS clipboard via
// Electron's native API (renderer's navigator.clipboard.read() doesn't expose
// raw image MIME types under contextIsolation), saves the bitmap to a temp
// PNG, and returns the path. Renderer types the path into the PTY so claude
// can `@<path>`-reference it.
ipcMain.handle('clipboard:paste-image', async () => {
  try {
    const img = clipboard.readImage();
    if (!img || img.isEmpty()) return { ok: false, empty: true };
    const buf = img.toPNG();
    if (!buf || buf.length === 0) return { ok: false, empty: true };
    const dir = path.join(os.tmpdir(), 'session-manager-clipboard');
    await fsp.mkdir(dir, { recursive: true });
    const file = path.join(dir, `clipboard-${Date.now()}.png`);
    await fsp.writeFile(file, buf);
    return { ok: true, path: file, bytes: buf.length };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
});

// Text paste — same rationale as clipboard:paste-image above: the renderer's
// navigator.clipboard.readText() requires the 'clipboard-read' permission,
// which setPermissionRequestHandler denies (MEDIA_PERMS only), so it always
// rejects. Reading via Electron's main-process clipboard.readText() sidesteps
// that permission gate entirely — no permission-handler changes needed.
ipcMain.handle('clipboard:paste-text', async () => {
  try {
    const text = clipboard.readText();
    return { ok: true, text: text || '' };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
});

// Recorder export "Copy to clipboard" (PRD 412) — write side.
ipcMain.handle('clipboard:write-text', validated(schemas.clipboardWriteText, ({ text }) => {
  try {
    clipboard.writeText(text);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}));

// Hooks tab "Test fire": run a hook command with a fake event payload piped
// to stdin. shell:true is intentional — Claude Code's hook field is a shell
// string. Timeout is enforced via SIGKILL on a timer because spawn's built-in
// `timeout` option only sends SIGTERM, which a wedged shell may ignore.
/** app:test-fire-hook body (also the hook.test_fire agent op). @param {any} payload */
async function testFireHook(payload) {
  // Zod-validate up front so a malformed renderer payload can never reach the
  // shell. We `safeParse` (not throw) because the existing return shape is
  // `{ exitCode, stdout, stderr, durationMs }` — callers (Hooks.tsx) don't
  // wrap the call in try/catch.
  const parsed = schemas.appTestFireHook.safeParse(payload);
  if (!parsed.success) {
    return { exitCode: -1, stdout: '', stderr: `invalid payload: ${parsed.error.message}`, durationMs: 0 };
  }
  const command = parsed.data.command;
  const env = parsed.data.env ?? null;
  const stdin = typeof parsed.data.payload === 'string' ? parsed.data.payload : '';
  const requested = parsed.data.timeoutMs;
  const timeoutMs = Number.isFinite(requested) && requested > 0
    ? Math.min(requested, 30_000)
    : 5_000;

  if (!command.trim()) {
    return { exitCode: -1, stdout: '', stderr: 'empty command', durationMs: 0 };
  }

  // Require main window focused and explicit user confirmation before exec.
  if (!mainWindow || !mainWindow.isFocused()) {
    return { exitCode: -1, stdout: '', stderr: 'window not focused', durationMs: 0 };
  }
  const detail = command.length > 500 ? command.slice(0, 500) + '…' : command;
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    buttons: ['Cancel', 'Run'],
    defaultId: 0,
    cancelId: 0,
    message: 'Run hook command?',
    detail,
  });
  if (response !== 1) {
    return { exitCode: -1, stdout: '', stderr: 'user cancelled', durationMs: 0 };
  }

  const MAX_BUF = 1024 * 1024; // 1 MiB per stream

  return await new Promise((resolve) => {
    const startedAt = Date.now();
    let child;
    try {
      child = spawn(command, {
        shell: true,
        env: cleanChildEnv(env ?? {}),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({
        exitCode: -1,
        stdout: '',
        stderr: `spawn failed: ${err?.message ?? String(err)}`,
        durationMs: Date.now() - startedAt,
      });
      return;
    }

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutLen = 0;
    let stderrLen = 0;
    let timedOut = false;

    const killTimer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* already dead */ }
    }, timeoutMs);

    child.stdout.on('data', (b) => {
      if (stdoutLen < MAX_BUF) {
        stdoutChunks.push(b);
        stdoutLen += b.length;
      }
    });
    child.stderr.on('data', (b) => {
      if (stderrLen < MAX_BUF) {
        stderrChunks.push(b);
        stderrLen += b.length;
      }
    });

    child.on('error', (err) => {
      clearTimeout(killTimer);
      resolve({
        exitCode: -1,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: `spawn error: ${err?.message ?? String(err)}`,
        durationMs: Date.now() - startedAt,
      });
    });

    child.on('close', (code, signal) => {
      clearTimeout(killTimer);
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      const tail = timedOut
        ? `${stderr}${stderr && !stderr.endsWith('\n') ? '\n' : ''}[killed: timeout after ${timeoutMs}ms]`
        : stderr;
      resolve({
        exitCode: typeof code === 'number' ? code : (signal ? -1 : 0),
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: tail,
        durationMs: Date.now() - startedAt,
      });
    });

    try {
      child.stdin.end(stdin);
    } catch {
      // child may have already exited; close handler will resolve.
    }
  });
}
ipcMain.handle('app:test-fire-hook', (_e, payload) => testFireHook(payload));

// StatusBar: best-effort current branch for the active tab's cwd. Returns null
// for non-git dirs, detached HEAD, missing git, or timeouts so callers can
// render `—` without branching on error shape. 1s ceiling keeps a wedged git
// (network filesystem, hung index lock) from blocking the renderer.
ipcMain.handle('app:git-branch', validated(schemas.appGitBranch, async ({ cwd }) => {
  // Both renderer callsites (AlmanacFooter, AlmanacSidebar) already `.catch`
  // rejections and render `—`, so a ZodError throw is handled correctly.
  return await new Promise((resolve) => {
    execFile('git', ['branch', '--show-current'], { cwd, timeout: 1000, windowsHide: true }, (err, stdout) => {
      if (err) { resolve(null); return; }
      const out = String(stdout).trim();
      resolve(out.length ? out : null);
    });
  });
}));

// Containment check for the open-in-{editor,finder,terminal} handlers lives
// in lib/insideHome.cjs — single chokepoint for the /home/bilkoEVIL prefix-trap.
// Editor / finder / terminal logic lives in lib/openExternalApp.cjs.

// Consolidated shell open/reveal endpoint. One channel, discriminated on `as`,
// replaces five app:open-* handlers plus files:open-external / show-in-finder.
// Each branch keeps its own boundary guard (home-scope or http(s)-only).
ipcMain.handle('shell:open', validated(schemas.shellOpen, async (opts) => {
  switch (opts.as) {
    case 'editor': {
      const r = checkInsideHome(opts.cwd);
      if (!r.ok) throw new Error(r.error);
      return openInEditor({ cwd: opts.cwd, editor: opts.editor });
    }
    case 'finder': {
      const r = checkInsideHome(opts.cwd);
      if (!r.ok) throw new Error(r.error);
      return openInFinder({ cwd: opts.cwd });
    }
    case 'terminal': {
      const r = checkInsideHome(opts.cwd);
      if (!r.ok) throw new Error(r.error);
      return openInTerminal({ cwd: opts.cwd });
    }
    case 'external': {
      // Without this, the renderer could ask shell.openExternal to launch
      // `file:///etc/passwd`, `javascript:…`, or `mailto:…`. Web URLs only.
      const url = opts.url;
      if (!url.startsWith('http://') && !url.startsWith('https://')) {
        return { ok: false, error: 'only http/https URLs are allowed' };
      }
      await shell.openExternal(url);
      return { ok: true };
    }
    case 'fileInEditor': {
      const home = os.homedir();
      const abs = path.isAbsolute(opts.path) ? opts.path : path.resolve(home, opts.path);
      // Allowed roots: $HOME plus our own clipboard temp dir (clipboard-paste
      // writes PNGs there; terminal clicks on those paths must resolve).
      // Resolve symlinks on both sides — on macOS /tmp → /private/tmp.
      const clipboardDirRaw = path.join(os.tmpdir(), 'session-manager-clipboard');
      let clipboardDirReal = clipboardDirRaw;
      try { clipboardDirReal = fs.realpathSync(clipboardDirRaw); } catch { /* not yet created */ }
      let absReal = abs;
      try { absReal = fs.realpathSync(abs); } catch { /* may not exist yet — access() below */ }
      const inClipboardTmp =
        absReal === clipboardDirReal ||
        absReal.startsWith(clipboardDirReal + path.sep) ||
        abs === clipboardDirRaw ||
        abs.startsWith(clipboardDirRaw + path.sep);
      if (!inClipboardTmp) {
        const r = checkInsideHome(abs);
        if (!r.ok) throw new Error(r.error);
      }
      return openFileInEditor({ path: abs, line: opts.line, col: opts.col, editor: opts.editor });
    }
    case 'openPath':
      // validateHomePath runs inside filesIpc.openExternal.
      return filesIpc.openExternal(opts.path);
    case 'revealPath':
      return filesIpc.showInFinder(opts.path);
    default:
      return { ok: false, error: 'unknown open target' };
  }
}));

ipcMain.handle('app:archive-project', validated(schemas.archiveProject, (args) => require('./projectPages.cjs').archiveProject(args)));

registerPtyHandlers();
configMgr.registerConfigHandlers();
transcripts.registerTranscriptHandlers();
sessionsStore.registerSessionsHandlers();
layoutStore.registerLayoutHandlers();
billing.registerBillingHandlers();
logs.registerLogHandlers();
voiceHotkey.registerHotkeyHandlers();
scheduler.registerScheduleHandlers();
watchers.registerWatcherHandlers();
queueOps.registerQueueOpsHandlers({ retireCompletedSlugs: scheduler.retireCompletedSlugs });
registerHistoryAggregatorHandlers();
registerHistoryDashboardHandlers();
registerLoopEfficiencyHandlers();
registerTokenAttributionHandlers();
registerValidationQualityHandlers();
pluginInstall.registerPluginInstallHandlers();
memoryTool.registerMemoryHandlers();
activeIndexMerge.registerActiveIndexMergeHandlers();
require('./promptSessionsIpc.cjs').registerPromptSessionsReadHandlers();
promptSessionsCreateEpic.registerPromptSessionsCreateEpicHandlers();
ownerComment.registerOwnerCommentHandlers();
require('./lib/epic/archivedTranscript.cjs').registerIpc(ipcMain);
customerFeedbackIpc.registerCustomerFeedbackHandlers();
siteFeedbackIpc.registerSiteFeedbackHandlers();
// Read-only: the Artifacts store (the Artifacts panel on the right of Sessions) + unmerged active-Epic worktrees (File Explorer).
artifactIpc.registerArtifactHandlers();
// Website-feedback widgets: drain sealed reports from bilko.run into project inboxes once ready.
app.whenReady().then(() => {
  try { require('./lib/feedback-remote/siteFeedbackService.cjs').startDrainLoop(); }
  catch (e) { console.warn('[siteFeedback] drain loop did not start:', e && e.name ? e.name : 'error'); }
});
epicWorktreeMint.registerEpicWorktreeMintHandlers();
epicWorktreeMerge.registerEpicWorktreeMergeHandlers();
require('./lib/epic/epicChanges.cjs').registerEpicChangesHandlers();
registerAppPreviewHandlers(ipcMain, { getWindow: () => mainWindow });
require('./lib/epic/epicReopen.cjs').registerEpicReopenHandlers();
require('./lib/epic/epicAgentRefresh.cjs').registerEpicAgentRefreshHandlers();
// epic:purge — the ONLY caller of purgeEpic (a human pressing Purge + typing the Epic id).
// Never wire purgeEpic into a script, MCP tool or admin route.
{
  const { purgeEpic, PURGE_AUTHORITY_IPC } = require('./lib/epic/epicPurge.cjs');
  ipcMain.handle('epic:purge', validated(schemas.epicPurge, async ({ cwd, epicId, dryRun }) => {
    require('./config.cjs').validatePath(cwd);
    if (dryRun === true) return purgeEpic({ cwd, epicId, dryRun: true });
    return purgeEpic({ cwd, epicId, authority: PURGE_AUTHORITY_IPC });
  }));
}
epicWorktreeProjectConfig.registerEpicWorktreeProjectConfigHandlers();
registerMemoryAggregateIpc();
registerProjectBriefIpc();
registerProjectPagesIpc();
require('./lib/tasks/taskIpc.cjs').registerTaskIpc({ ipcMain });
ipcMain.handle('promptSessionTranscript:append', validated(schemas.promptSessionTranscriptAppend, async ({ cwd, epicId, role, text, at, eventId }) => {
  const ok = await promptSessionTranscript.appendTurn(cwd, epicId, { role, text, at, eventId });
  return { ok };
}));
ipcMain.handle('promptSessionTranscript:read', validated(schemas.promptSessionTranscriptRead, async ({ cwd, epicId, limit }) => {
  const turns = await promptSessionTranscript.readTurns(cwd, epicId, { limit });
  return { turns };
}));
// Derived-at-read-time "PRDs queued vs inline edits" counter (no writer —
// reads the Epic's own live prds/ dir + its own claude session transcript).
ipcMain.handle('epicDelegationStats:get', validated(schemas.epicDelegationStatsGet, async ({ cwd, epicId, claudeSessionId }) => {
  return computeEpicDelegationStats(cwd, epicId, claudeSessionId || null);
}));
// Renderer Epic lifecycle trace (PRD 940) — append-only, no read/list IPC.
// Kind allowlist enforced by schemas.auditLogAppend, not here.
ipcMain.handle('auditLog:append', validated(schemas.auditLogAppend, async ({ kind, cwd, epicId, source }) => {
  appendAuditEvent(kind, { cwd, epicId, source });
  return { ok: true };
}));
git.register(ipcMain);
filesIpc.registerFilesHandlers();
registerDocEditHandlers();
webRemote.registerRemoteHandlers();
registerAgentsHandlers({ ipcMain, getWindow: () => mainWindow });
require('./lib/agent-cli/agentCliIpc.cjs').registerAgentCliHandlers({ ipcMain });
require('./lib/packs/packsIpc.cjs').registerPacksHandlers({ ipcMain });
try {
  updaterHandle = registerUpdaterIpc({ ipcMain, getWindow: () => mainWindow, ptyManager });
} catch (e) {
  logs.writeLine({ scope: 'main', level: 'error', message: 'updater IPC registration failed', meta: { error: e?.message } });
}
try {
  const { createLoginItem } = require('./lib/process/loginItem.cjs');
  const loginItem = createLoginItem({
    app,
    platform: process.platform,
    packaged: isPackagedApp(),
    dev: process.env.SM_DEV === '1' || process.env.SM_E2E === '1',
    homeDir: os.homedir(),
    env: process.env,
    appId: 'run.bilko.session-manager',
    resolveNpx,
    warn: (message, meta) => logs.writeLine({ scope: 'main', level: 'warn', message, meta }),
  });
  registerLoginItemIpc({ ipcMain, loginItem });
  // Bring an enabled login item up to this build's script + entry; not awaited, never throws.
  void loginItem.refreshIfStale();
} catch (e) {
  logs.writeLine({ scope: 'main', level: 'error', message: 'login item IPC registration failed', meta: { error: e?.message } });
}
try {
  require('./lib/opsRetentionSettings.cjs').registerIpc(ipcMain);
} catch (e) {
  logs.writeLine({ scope: 'main', level: 'error', message: 'ops retention IPC registration failed', meta: { error: e?.message } });
}
chatRunner.registerChatHandlers();
// Boot recovery of chat turns that were in flight when the app last died (once, after handlers).
try {
  const chatInflight = require('./lib/chatInflight.cjs');
  const { identity } = require('./lib/process/procIdentity.cjs');
  require('./lib/chatBootRecovery.cjs').recoverInflightTurns({
    ledger: chatInflight,
    run: (o) => chatRunner.run(o),
    holdOrphan: chatRunner.holdOrphanSession,
    releaseOrphan: chatRunner.releaseOrphanSession,
    identityOf: identity,
    sessionTurnState: async (entry) => {
      try {
        const { resolveEpicTranscriptPath } = require('./lib/epic/epicTranscriptPath.cjs');
        const { readTranscriptTail } = require('./lib/epic/epicDelegationStats.cjs');
        const filePath = resolveEpicTranscriptPath({ cwd: entry.cwd, claudeSessionId: entry.sessionId }).path;
        if (!filePath) return 'missing';
        return require('./lib/chatBootRecovery.cjs').classifyTurnTail(readTranscriptTail(filePath));
      } catch { return 'missing'; }
    },
  }).catch((e) => logs.writeLine({ scope: 'main', level: 'error', message: 'chat boot recovery failed', meta: { error: e?.message } }));
} catch (e) {
  logs.writeLine({ scope: 'main', level: 'error', message: 'chat boot recovery wiring failed', meta: { error: e?.message } });
}

// Direct in-process PRD authoring for a queued PromptTicket classified
// 'develop' (PRD 749 follow-up) — calls the same createPrd() the admin HTTP
// route (prdCreate.registerAdminRoute, via adminRouteRegistry.cjs) and the MCP tool use, just
// in-process instead of over localAdminHttp.cjs.
ipcMain.handle('chat:create-prd', validated(schemas.schedulerCreatePrd, async (input) => {
  return prdCreate.createPrd(input, scheduler.remote);
}));

// Exchanges: read the durable per-exchange log (written by chatRunner → recordExchange).
ipcMain.handle('exchanges:list', validated(schemas.exchangesList, async (payload) => {
  try {
    return await listExchanges(payload);
  } catch (e) {
    logs.writeLine({ scope: 'exchanges', level: 'error', message: 'listExchanges failed', meta: { error: e?.message } });
    return [];
  }
}));

registerTelemetryHandlers({ ipcMain });

// Diagnostic-only renderer heap snapshot. No-op unless SM_HEAP_SNAPSHOT=1 —
// see heapSnapshot.cjs for why this stays off by default.
heapSnapshot.registerIpc({ ipcMain, getWindow: () => mainWindow });

// --- App lifecycle ---

// E2E under xvfb-run has no working GPU; the GPU process exits ~15 seconds
// in and Chromium responds with a renderer reload that races our test
// fixtures. Disabling hardware accel sidesteps the entire crash chain.
// Must run before app.whenReady() — Electron rejects late changes.
if (process.env.SM_E2E === '1') {
  try { app.disableHardwareAcceleration(); } catch { /* */ }
}

// smfile:// — privileged scheme that serves home-scoped files to the in-app
// Editor's HTML preview iframe. Loading the user's HTML via a custom scheme
// (rather than srcdoc) gives the iframe document its OWN origin + empty CSP, so
// the page's own visualization scripts run — while the iframe is still
// sandboxed without allow-same-origin (opaque origin), keeping it walled off
// from the host app, its IPC bridge, and the user's filesystem. Must be
// registered before app.whenReady() (Electron rejects late scheme privileges).
protocol.registerSchemesAsPrivileged([
  { scheme: 'smfile', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

// Common content types for previewed assets. Anything unknown is served as
// octet-stream so the browser sniffs / downloads rather than mis-rendering.
const SMFILE_MIME = {
  '.html': 'text/html', '.htm': 'text/html',
  '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.jsonl': 'application/jsonl', '.ndjson': 'application/x-ndjson', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.avif': 'image/avif', '.bmp': 'image/bmp',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.txt': 'text/plain', '.csv': 'text/csv', '.xml': 'application/xml',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.m4v': 'video/x-m4v',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.opus': 'audio/ogg',
};
// Audio/video stream with Range support (206) and no size cap so the Editor
// can play and seek large rendered reels; everything else keeps the buffered
// 25 MB path.
const SMFILE_MEDIA_EXTS = new Set(['.mp4', '.webm', '.mov', '.m4v', '.mp3', '.wav', '.m4a', '.ogg', '.opus']);

// Single-instance lock (PRD F1 v2 §requestSingleInstanceLock).
// In dev mode we skip the lock so two-dev-instance workflows still work.
// E2E tests also skip so playwright.electron.launch can run multiple specs
// back-to-back without the prior app's lock causing the next launch to quit.
const isDev = process.env.SM_DEV === '1' || process.env.SM_E2E === '1';
let lostInstanceLock = false;
if (!isDev) {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    lostInstanceLock = true;
    terminateLosingInstance(app);
  } else {
    app.on('second-instance', (_event, argv) => {
      // `--voice-toggle` (OS custom shortcut): toggle push-to-talk, never steal focus.
      if (voiceHotkey.wantsVoiceToggle(argv)) {
        voiceHotkey.toggleFromCommand();
        return;
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      }
    });
  }
}

// Scripted Demo Videos whose automatic approval was refused: try again (scriptedApprovalRetry.cjs).
function runScriptedApprovalRetryPass() {
  if (lostInstanceLock) return;
  require('./lib/project-pages/scriptedApprovalRetry.cjs').retryScriptedApprovals()
    .catch((e) => {
      logs.writeLine({ scope: 'video-script', level: 'error', message: 'scripted approval retry failed', meta: { error: e?.message } });
    });
}

function runRunLogRetentionPass() {
  if (lostInstanceLock) return;
  try {
    const schedulerPaths = require('./lib/scheduler/schedulerPaths.cjs');
    const staleTmpSweep = require('./lib/scheduler/staleTmpSweep.cjs');
    const result = runLogRetention.runBootSweep();
    const plansRoot = schedulerPaths.scheduledPlansRoot();
    const tmp = staleTmpSweep.sweepStaleTmp(plansRoot);
    const archive = staleTmpSweep.pruneRunsArchive(path.join(plansRoot, 'runs-archive'));
    logs.writeLine({
      scope: 'run-log-retention',
      level: 'info',
      message: result.deleted ? 'sweep applied' : 'sweep dry-run',
      meta: {
        deleted: result.deleted,
        removedFiles: (result.removedFiles || 0) + tmp.removedFiles + archive.removedFiles,
        freedBytes: (result.freedBytes || 0) + tmp.freedBytes + archive.freedBytes,
        errorCount: (result.errors ? result.errors.length : 0) + tmp.errors.length + archive.errors.length,
        // plan-records/<epic-id>/ of completed/orphan Epics, pruned inside runBootSweep
        // for the same project list readMergedSync swept (planRecordsDays knob).
        planRecords: result.planRecords || null,
      },
    });
  } catch (e) {
    logs.writeLine({ scope: 'run-log-retention', level: 'error', message: 'sweep failed', meta: { error: e?.message } });
  }
}

// Global webContents hardening — applies to DevTools, future webContents, etc.
// Must be registered before app.whenReady so it captures the first window too.
app.on('web-contents-created', (_e, wc) => {
  const useDevServer = process.env.SM_DEV === '1';

  wc.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      shell.openExternal(url).catch(() => {});
    }
    return { action: 'deny' };
  });

  wc.on('will-navigate', (event, url) => {
    const allowed = useDevServer
      ? ['http://localhost:5173', 'http://127.0.0.1:5173']
      : [];
    if (!allowed.some((a) => url.startsWith(a))) {
      event.preventDefault();
      console.warn('[main] blocked will-navigate to', url);
    }
  });

  wc.on('will-attach-webview', (event) => {
    event.preventDefault();
  });
});

// GlobalShortcutsPortal (native Wayland only) when not launched via bin/cli.cjs, which sets it on
// the real argv; feature flags are read at browser init, so this must run before ready.
try {
  const { mergeEnableFeatures, isNativeWayland, chooseOzonePlatform } = require('./lib/process/ozonePlatform.cjs');
  const ozone = app.commandLine.getSwitchValue('ozone-platform') || chooseOzonePlatform(process.env) || '';
  const existing = app.commandLine.getSwitchValue('enable-features') || '';
  const native = isNativeWayland({ platform: process.platform, sessionType: process.env.XDG_SESSION_TYPE, ozone, display: process.env.DISPLAY });
  if (native && !existing.split(',').includes('GlobalShortcutsPortal')) {
    app.commandLine.appendSwitch('enable-features', mergeEnableFeatures(existing, 'GlobalShortcutsPortal'));
  }
} catch { /* default features */ }

// Web Speech voices on Linux need speech-dispatcher; switches are read at browser init.
try {
  for (const s of require('./lib/process/speechSwitches.cjs').speechSwitches(process.platform)) app.commandLine.appendSwitch(s);
} catch { /* default */ }

app.whenReady().then(async () => {
  logs.pruneOld();
  // Kill "Run preview" dev servers orphaned by a crashed previous run
  // (they outlive us when a child setsid'd out of the process group).
  try {
    const count = require('./lib/app-preview/appPreviewSweep.cjs').sweepOrphanedPreviews();
    if (count > 0) logs.writeLine({ scope: 'app-preview', level: 'warn', message: 'killed orphaned previews', meta: { count } });
  } catch { /* best-effort */ }
  // Clear stale claude aliases once; runs before any spawn, so it can't race an aliasBinFor mkdir→symlink.
  try { require('./lib/process/procName.cjs').pruneStaleAliases(); } catch { /* best-effort */ }
  logs.writeLine({ scope: 'main', level: 'info', message: 'app start', meta: { version: app.getVersion(), platform: process.platform } });
  logs.writeLine({ scope: 'main', level: 'info', message: 'ozone platform', meta: { ozonePlatform: app.commandLine.getSwitchValue('ozone-platform') || 'default', override: process.env.SM_OZONE_PLATFORM || null } });

  // Crash/OOM diagnostics: logs a postmortem if the PREVIOUS run died
  // uncleanly (the silent OOM-kill we've been chasing), then starts the memory
  // heartbeat + render/child-process-gone hooks for this run. See
  // crashDiagnostics.cjs for the full rationale.
  crashDiagnostics.init({
    logs,
    getPowerBlockerId: () => powerBlockerId,
    // If a suspend ever fires while we're alive, the OS lock lapsed — re-assert
    // our block-mode systemd-inhibit so the next idle window stays covered.
    onSuspendWhileAlive: () => { stopSystemdInhibit(); startSystemdInhibit(); },
  });

  // A Finder/Dock-launched packaged app inherits a minimal PATH; adopt the
  // login shell's so node/git/claude resolve like in the user's terminal.
  // Must run before resolveClaudeBin() and before any pty/scheduler/MCP spawn.
  if (process.platform !== 'win32' && process.env.SM_SKIP_LOGIN_SHELL_PATH !== '1') {
    try {
      const loginPath = await applyLoginShellPath();
      logs.writeLine({ scope: 'main', level: 'info', message: 'login-shell PATH', meta: loginPath });
    } catch (err) {
      logs.writeLine({ scope: 'main', level: 'warn', message: 'login-shell PATH failed', meta: { error: String(err && err.message || err) } });
    }
  }

  // Boot-time detection 1: surface `claude` binary resolution so a missing
  // install becomes visible to the renderer instead of failing silently on
  // first spawn attempt.
  const claudeResolved = resolveClaudeBin();
  const claudeFoundOnDisk = claudeResolved !== 'claude';
  bootClaudeBin = { resolved: claudeResolved, foundOnDisk: claudeFoundOnDisk };
  if (claudeFoundOnDisk) {
    console.log(`[claudeBin] resolved=${claudeResolved}`);
  } else {
    console.warn('[claudeBin] FALLBACK no candidate found; spawn will rely on PATH');
  }

  // Boot-time detection 2: symlinked /Users on macOS can make os.homedir()
  // realpath to a path outside itself, which breaks every cwd containment
  // check downstream. Surface here rather than failing on first session spawn.
  bootHomeSelfCheck = checkInsideHome(os.homedir());
  if (!bootHomeSelfCheck.ok) {
    console.error(`[insideHome] SELF-CHECK FAILED: ${bootHomeSelfCheck.error}; sessions will not be able to spawn`);
  }

  // A dead-stdio write error (EIO/EPIPE after the terminal closed) is reported
  // and logged at most once per process; every other error as before.
  process.on('uncaughtException', require('./lib/process/bootStdioGuard.cjs').createUncaughtExceptionHandler({ reportError: (p) => require('./lib/telemetry/telemetryClient.cjs').reportError(p), writeLine: (e) => logs.writeLine(e) }));
  process.on('unhandledRejection', (reason) => {
    const r = reason instanceof Error ? { error: reason.message, stack: reason.stack } : { reason: String(reason) };
    try {
      require('./lib/telemetry/telemetryClient.cjs').reportError({ name: 'unhandledRejection', msg: r.error || r.reason, stack: r.stack });
    } catch { /* telemetry must never break the existing handling below */ }
    logs.writeLine({ scope: 'main', level: 'error', message: 'unhandledRejection', meta: r });
  });

  // Telemetry boot sequence: flush('boot') always, flush('version-change')
  // when detected, and the once-per-machine install upsert (app_installs) when
  // due (version bump or 30-day liveness heartbeat). See telemetryBoot.cjs.
  require('./lib/telemetry/telemetryBoot.cjs')
    .bootSequence({
      appVersion: app.getVersion(),
      installChannel: require('./lib/machineProfile.cjs').resolveInstallChannel({ appPath: app.getAppPath() }),
    })
    .catch((e) => {
      logs.writeLine({ scope: 'telemetry', level: 'warn', message: 'bootSequence failed', meta: { error: e?.message } });
    });

  // Inject Content-Security-Policy for all renderer responses (lib/rendererCsp.cjs).
  const CSP = require('./lib/rendererCsp.cjs').RENDERER_CSP;
  session.defaultSession.webRequest.onHeadersReceived((details, cb) => {
    // smfile:// serves the Editor's HTML-preview documents. They must NOT
    // inherit the app CSP — `frame-ancestors 'none'` would forbid framing them,
    // and `script-src 'self'` would block the page's own visualization scripts.
    // Isolation comes from the iframe sandbox (opaque origin), not from CSP.
    if (details.url.startsWith('smfile:')) { cb({}); return; }
    cb({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [CSP],
      },
    });
  });

  // smfile:// handler — serves a single home-scoped file for the Editor's HTML
  // preview iframe (and its relative assets: ./chart.js, ./data.json, images).
  // URL shape: smfile://local/<absolute-path>. The pathname IS the absolute
  // path; assertInsideHome enforces containment + rejects symlink escapes. The
  // sandboxed iframe's relative requests resolve against this same scheme, so
  // co-located assets load while everything stays inside home.
  protocol.handle('smfile', async (request) => {
    try {
      const url = new URL(request.url);
      const abs = smfileUrlToPath(url.pathname);
      const { realPath } = assertInsideHome(abs); // throws if outside home
      const st = await fs.promises.stat(realPath);
      if (st.isDirectory()) return new Response('Not a file', { status: 404 });
      const ext = path.extname(realPath).toLowerCase();
      const type = SMFILE_MIME[ext] || 'application/octet-stream';
      if (SMFILE_MEDIA_EXTS.has(ext)) {
        return buildMediaResponse(realPath, st, request.headers.get('range'), type);
      }
      if (st.size > 25 * 1024 * 1024) return new Response('Too large', { status: 413 });
      const buf = await fs.promises.readFile(realPath);
      return new Response(buf, { headers: smfileResponseHeaders(realPath, type) });
    } catch (err) {
      return new Response(`smfile error: ${err && err.message}`, { status: 404 });
    }
  });

  // Grant microphone / media permissions only for trusted origins.
  const MEDIA_PERMS = new Set(['media', 'audioCapture', 'microphone']);
  const isTrustedOrigin = (url) =>
    (typeof url === 'string') &&
    (url.startsWith('file://') || url.startsWith('http://localhost:5173'));
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb, details) => {
    cb(MEDIA_PERMS.has(permission) && isTrustedOrigin(details?.requestingUrl));
  });
  session.defaultSession.setPermissionCheckHandler((_wc, permission, requestingOrigin) => {
    return MEDIA_PERMS.has(permission) && isTrustedOrigin(requestingOrigin);
  });
  // macOS: trigger the OS-level mic consent prompt up front. Safe no-op on
  // other platforms (systemPreferences.askForMediaAccess is darwin-only).
  if (process.platform === 'darwin' && typeof systemPreferences.askForMediaAccess === 'function') {
    try { await systemPreferences.askForMediaAccess('microphone'); } catch { /* */ }
  }

  const heapSnapshotMenuItem = heapSnapshot.buildMenuItem(() => mainWindow);

  // Application menu rules + rationale: session-manager-operations/architecture/application-menu.md
  const template = [
    {
      label: 'Session Manager',
      submenu: [
        {
          label: 'Open / Start Project…',
          accelerator: 'CmdOrCtrl+N',
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed()) {
              sendIfAlive(mainWindow, 'app:new-session');
            }
          },
        },
        {
          label: 'Restart Session Manager App',
          accelerator: 'CmdOrCtrl+Shift+R',
          click: () => { rebootApp().catch((e) => logReboot(`reboot failed: ${e?.message}`)); },
        },
        {
          label: 'Restart Terminal in Active Tab',
          accelerator: 'CmdOrCtrl+Shift+S',
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed()) {
              sendIfAlive(mainWindow, 'app:reboot-session');
            }
          },
        },
        { type: 'separator' },
        { label: 'Quit Session Manager', accelerator: 'CmdOrCtrl+Q', role: 'quit' },
      ],
    },
    {
      label: 'Dev',
      submenu: [
        { label: 'Toggle Developer Tools', accelerator: 'F12', role: 'toggleDevTools' },
        { label: 'Reload App Window', accelerator: 'CmdOrCtrl+R', role: 'reload' },
        // Diagnostic-only; absent unless SM_HEAP_SNAPSHOT=1 (see heapSnapshot.cjs).
        ...(heapSnapshotMenuItem ? [heapSnapshotMenuItem] : []),
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'Book a Free Consultation',
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed()) {
              sendIfAlive(mainWindow, 'app:open-free-hour');
            }
          },
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));

  createWindow();
  ptyManager.attachWindow(mainWindow);
  configMgr.attachWindow(mainWindow);
  transcripts.attachWindow(mainWindow);
  voiceHotkey.init(mainWindow).catch((e) => {
    logs.writeLine({ scope: 'voice-hotkey', level: 'error', message: 'init failed', meta: { error: e?.message } });
  });
  scheduler.attachWindow(mainWindow);
  watchers.attachWindow(mainWindow);
  pluginInstall.attachWindow(mainWindow);
  webRemote.attachWindow(mainWindow);
  chatRunner.attachWindow(mainWindow);
  promptSessionEvents.attachWindow(mainWindow);
  attachDocEditWindow(mainWindow);
  attachProjectPagesWindow(mainWindow);
  // Scheduler ownership (PRD 834): exactly one instance machine-wide runs
  // scheduler mutation (boot reconciliation, ticking, sweep, supervisor) and
  // the admin API. Electron's own single-instance lock is keyed by userData
  // identity, which a dev/e2e/Playwright launch bypasses — live incident
  // 2026-07-31: a secondary instance's boot reconciliation SIGTERM'd the
  // owner's running job and overwrote admin-api.json. Losing instances run
  // scheduler-PASSIVE: read IPC still works (handlers registered above),
  // nothing mutates.
  // Child OOM-kill must not stop the whole app scope (OOMPolicy=continue drop-in).
  try {
    const oom = ensureScopeOomPolicy({ log: (m) => logs.writeLine({ scope: 'main', level: 'warn', message: m }) });
    logs.writeLine({ scope: 'main', level: 'info', message: 'scope OOM policy', meta: oom });
  } catch (e) {
    logs.writeLine({ scope: 'main', level: 'warn', message: 'scope OOM policy failed', meta: { error: e?.message } });
  }
  const ownership = acquireSchedulerOwnership();
  if (ownership.owner) {
    scheduler.init().catch((e) => {
      logs.writeLine({ scope: 'scheduler', level: 'error', message: 'init failed', meta: { error: e?.message } });
    });
    adminHttp.start().then(() => {
      // Weekly memory keep/move/drop Task per project with 'Scripts may run Tasks' on (lib/tasks/memoryConsolidation.cjs).
      require('./lib/tasks/memoryConsolidation.cjs').startConsolidationTimer({
        adminHttp,
        log: (message, meta) => logs.writeLine({ scope: 'memory-consolidation', level: 'info', message, meta }),
      });
      // Model-mitigations review Task when the default executor model id changes (lib/tasks/mitigationReview.cjs).
      require('./lib/tasks/mitigationReview.cjs').startMitigationReviewTimer({
        adminHttp,
        log: (message, meta) => logs.writeLine({ scope: 'mitigation-review', level: 'info', message, meta }),
      });
    }).catch((e) => {
      logs.writeLine({ scope: 'admin-server', level: 'error', message: 'init failed', meta: { error: e?.message } });
    });
  } else {
    console.log(`[main] scheduler ownership held by pid ${ownership.holderPid} — running scheduler-passive (no reconciliation, no admin server)`);
    logs.writeLine({ scope: 'scheduler', level: 'info', message: 'scheduler-passive: ownership held by another instance', meta: { holderPid: ownership.holderPid } });
  }
  // Sweep orphaned `<file>.tmp-<pid>-…` files from crashed atomic writers in the
  // machine-global state dir (per-project dirs belong to reconcile).
  try {
    const { removed } = require('./lib/util/atomicFs.cjs').sweepStaleTmpFiles(path.join(os.homedir(), '.claude', 'session-manager'));
    logs.writeLine({ scope: 'main', level: 'info', message: 'stale tmp sweep', meta: { removed: removed.length } });
  } catch { /* sweep is best-effort */ }
  // First-boot default: install the bundled session-manager-dev plugin (its 3
  // dev skills) from the app's own marketplace. One-shot + idempotent; never
  // throws. SM_SEED_DEV_PLUGIN_DISABLE=1 to opt out.
  webRemote.init().catch((e) => {
    logs.writeLine({ scope: 'webRemote', level: 'error', message: 'init failed', meta: { error: e?.message } });
  });
  // First-boot default: seed the bundled Architect + Dev Lead Agent personas
  // into ~/.claude/agents/ so the Agent Library isn't empty on a fresh
  // install. One-shot + idempotent; never overwrites an existing persona;
  // never throws. SM_SEED_AGENT_PERSONAS_DISABLE=1 to opt out.
  // Seeders run through ONE serial chain (runSeeders.cjs): plugin install and
  // `mcp add --scope user` both write Claude's config files, and concurrent
  // writes can drop an entry. Fire-and-forget relative to window creation.
  bootSeedingPromise = runSeedersSerially([
    { name: 'dev-plugin', run: () => seedDevPlugin({ logger: console, writeLog: logs.writeLine }) },
    { name: 'agent-personas', run: () => seedAgentPersonas({ logger: console, writeLog: logs.writeLine }) },
    // Demo-video kit -> ~/.claude/session-manager/demo-video-kit/ (stamp-gated). SM_SEED_DEMO_VIDEO_KIT_DISABLE=1 to opt out.
    { name: 'demo-video-kit', run: () => seedDemoVideoKit({ logger: console, writeLog: logs.writeLine }) },
    { name: 'scheduler-mcp', run: () => seedSchedulerMcp({ logger: console, writeLog: logs.writeLine }) },
  ]).catch((e) => {
    logs.writeLine({ scope: 'seed', level: 'error', message: 'seed chain failed', meta: { error: e?.message } });
  });
  // Telemetry: bootSequence snapshotted seed status before the seeders ran, so
  // re-send the install record once seeding settles (fulfil OR reject) when the
  // seeds differ from the last reported ones. Fail-inert — see telemetryBoot.cjs.
  {
    const reportSeeds = () => {
      try {
        return require('./lib/telemetry/telemetryBoot.cjs')
          .reportSeedsIfChanged()
          .catch((e) => {
            logs.writeLine({ scope: 'telemetry', level: 'warn', message: 'reportSeedsIfChanged failed', meta: { error: e?.message } });
          });
      } catch { /* telemetry must never break boot */ }
      return undefined;
    };
    bootSeedingPromise.then(reportSeeds, reportSeeds);
  }
  // Rewrite the stable guard-hook shims (~/.claude/session-manager/hooks/) to
  // point at THIS running app's root, on every boot. An already-installed
  // project hook resolves through the shim at invocation time, so an app
  // upgrade (a new npx hash dir) just follows along with no re-install — see
  // guardShims.cjs's header.
  writeGuardShims().catch((e) => {
    logs.writeLine({ scope: 'guard-shims', level: 'error', message: 'writeGuardShims failed', meta: { error: e?.message } });
  });
  // Epic index self-heal: a project whose active-index.json is MISSING or
  // fails to parse has lost every open Epic's status unless the per-Epic
  // status mirror (epicStatusMirror.cjs) can rebuild it. Runs once per boot
  // and only touches a project whose index reads unclean — a clean index is
  // never rewritten. Deferred until the window paints (did-finish-load) so
  // the ~270ms allProjectCwds() scan doesn't compete with the renderer's
  // first IPC round trips for the event loop — see bootSelfHeal.cjs.
  scheduleBootSelfHeal(mainWindow, { fs, allProjectCwds, promptSessionsActiveIndexPath, rebuildActiveIndex, logs });
  // History rollup finalize pass: deferred 30s past boot so it never competes
  // with first-paint, fire-and-forget (cron/offline refresh is PRD 651 — this
  // is just the one-shot in-app pass).
  setTimeout(() => {
    finalizeClosedDays().catch((e) => {
      logs.writeLine({ scope: 'history-rollup', level: 'error', message: 'finalizeClosedDays failed', meta: { error: e?.message } });
    });
    runIntradayRefresh();
    // Run-log retention sweep: runs once 30s after boot, then every 24h (a
    // long-lived app would otherwise never trim). Skipped when this process
    // lost the single-instance lock (lostInstanceLock, set beside
    // terminateLosingInstance above). Read-only unless config.schedulerRunLogRetention
    // opts in (see runLogRetention.cjs's safety model) — non-fatal on error.
    runRunLogRetentionPass();
    const retentionTimer = setInterval(runRunLogRetentionPass, 24 * 60 * 60 * 1000);
    if (retentionTimer.unref) retentionTimer.unref();
    runScriptedApprovalRetryPass();
    const approvalRetryTimer = setInterval(runScriptedApprovalRetryPass, 5 * 60 * 1000);
    if (approvalRetryTimer.unref) approvalRetryTimer.unref();
    // Archived-transcript migration: move embedded `transcript` strings into gzip
    // sidecars, <=50 files per project per boot, yielding between files. Uses the
    // cached allProjectCwds() list (never a fresh ~/.claude/projects scan).
    (async () => {
      try {
        const { migrateProject } = require('./lib/epic/archivedTranscriptMigration.cjs');
        for (const projectCwd of allProjectCwds()) {
          const r = await migrateProject(projectCwd, { limit: 50, yieldFn: () => new Promise((res) => setImmediate(res)) });
          if (r.migrated || r.errors.length) {
            logs.writeLine({ scope: 'main', level: r.errors.length ? 'warn' : 'info', message: 'archived transcript migration', meta: { projectCwd, migrated: r.migrated, freedBytes: r.freedBytes, errors: r.errors.length } });
          }
          await new Promise((res) => setImmediate(res));
        }
      } catch (e) {
        logs.writeLine({ scope: 'main', level: 'error', message: 'archived transcript migration failed', meta: { error: e?.message } });
      }
    })();
  }, 30_000);
  // Scheduled cross-project replies (pending-replies.json): send every held
  // reply whose "deliver when app version > x" now holds, filling {version}
  // with this app's version. Once ~120s past boot, then hourly; unref'd and
  // off the startup path. deliverDueReplies never throws.
  // Overlap is guarded once, inside deliverDueReplies (a pass still running
  // returns { skipped: true } and sends nothing).
  const runDueRepliesPass = () => {
    const appVersion = app.getVersion();
    Promise.resolve()
      .then(() => require('./lib/feedback-remote/crossProjectReply.cjs').deliverDueReplies({ appVersion }))
      .then((r) => {
        const { replyPassLogMeta } = require('./lib/feedback-remote/crossProjectReply.cjs');
        logs.writeLine({ scope: 'feedback-reply', level: r.failed || r.error ? 'warn' : 'info', message: 'scheduled replies pass', meta: replyPassLogMeta(r, appVersion) });
      })
      .catch((e) => {
        logs.writeLine({ scope: 'feedback-reply', level: 'error', message: 'scheduled replies pass failed', meta: { error: e?.message } });
      });
  };
  const dueRepliesBootTimer = setTimeout(() => {
    runDueRepliesPass();
    const dueRepliesTimer = setInterval(runDueRepliesPass, 60 * 60 * 1000);
    if (dueRepliesTimer.unref) dueRepliesTimer.unref();
  }, 120_000);
  if (dueRepliesBootTimer.unref) dueRepliesBootTimer.unref();
  // Keep TODAY's rollup line current so the History dashboard never needs to
  // fall back to a live transcript scan. Shares the same O_EXCL lock file as
  // the external watchdog's finalize pass (src/main/lib/scheduler/watchdogHelpers.cjs)
  // so the two never interleave writes to the rollup; a contended lock just
  // means this tick's refresh is skipped (harmless — the next tick retries).
  // The same tick drives webhook delivery (webhookDelivery.cjs) — no timer of
  // its own. Project cwds come from the scheduler queue's jobs (never the
  // ~/.claude/projects scan, banned on timer paths); a project with no
  // subscriptions is a no-op.
  const runWebhookDelivery = () => {
    Promise.resolve().then(() => scheduler.readQueue())
      .then((q) => require('./lib/telemetry/webhookDelivery.cjs').runDeliveryPass({
        cwds: (Array.isArray(q?.jobs) ? q.jobs : []).map((j) => j && j.cwd).filter((c) => typeof c === 'string' && c),
        logs,
      }))
      .catch((e) => {
        logs.writeLine({ scope: 'webhooks', level: 'error', message: 'webhook delivery tick failed', meta: { error: e?.message } });
      });
  };
  const intradayTimer = setInterval(() => { runIntradayRefresh(); runWebhookDelivery(); }, schedulerConfig.HISTORY_INTRADAY_REFRESH_MS);
  if (intradayTimer.unref) intradayTimer.unref();
  // Keep the machine awake while the app is open. The scheduler polls billing
  // usage every 2 min and runs `claude -p` jobs that must survive an idle
  // laptop — a system suspend (GNOME/Pop!_OS idle or lid timeout) would freeze
  // both. `prevent-app-suspension` stops suspend but still lets the display
  // dim/sleep, so battery impact is limited to keeping the CPU resumable.
  // On Linux this routes through the org.freedesktop.login1 inhibitor.
  try {
    powerBlockerId = powerSaveBlocker.start('prevent-app-suspension');
    logs.writeLine({ scope: 'main', level: 'info', message: 'powerSaveBlocker started', meta: { id: powerBlockerId } });
  } catch (e) {
    logs.writeLine({ scope: 'main', level: 'warn', message: 'powerSaveBlocker failed', meta: { error: e?.message } });
  }
  // Linux backstop — Electron's blocker no-ops under COSMIC (see above).
  startSystemdInhibit();
  // Re-assert every 60s so a dead holder self-revives even if its exit handler
  // was missed. Idempotent; unref'd so it never holds the loop open at quit.
  if (process.platform === 'linux' && !inhibitReassertTimer) {
    inhibitReassertTimer = setInterval(() => { if (!teardownDone) startSystemdInhibit(); }, 60_000);
    if (inhibitReassertTimer.unref) inhibitReassertTimer.unref();
  }

  // OTEL: load persisted config and start the exporter only if `enabled`.
  // Failures are non-fatal — the app must keep working without telemetry.
  otelSettings.load()
    .then((cfg) => otel.applyConfig(cfg))
    .then((res) => {
      if (res && !res.ok && res.error) {
        logs.writeLine({ scope: 'otel', level: 'warn', message: 'init failed', meta: { error: res.error } });
      }
    })
    .catch((e) => {
      logs.writeLine({ scope: 'otel', level: 'error', message: 'init failed', meta: { error: e?.message } });
    });
});

// Centralized teardown. `will-quit` fires on a normal quit, but `app.exit()`
// (in-app reboot, dist-missing abort) bypasses will-quit entirely — so those
// sites must call this directly, otherwise markCleanShutdown never runs and the
// next boot misreports a clean reboot as an UNCLEAN OOM crash, and the
// powerSaveBlocker/inhibitor leak until process death.
let teardownDone = false;
function runShutdownCleanup() {
  if (teardownDone) return;          // idempotent — will-quit may still fire after an app.exit path
  teardownDone = true;
  webRemote.destroy();
  // Mark a clean exit so the next boot can distinguish a graceful quit from an
  // OOM-kill / native crash (which leaves the sentinel `open`).
  crashDiagnostics.markCleanShutdown();
  // Release scheduler ownership on every teardown path, not just before-quit
  // — the app.exit() sites (in-app reboot, dist-missing abort) bypass
  // before-quit entirely and previously left a stale lock behind (fail-closed
  // proc-identity recovery covers a hard crash, but a clean app.exit() should
  // never need it). Pid-scoped and idempotent, so a redundant call from a
  // later before-quit/will-quit firing is a safe no-op.
  releaseSchedulerOwnership();
  try { scheduler.stop(); } catch { /* */ }
  // App preview dev servers die with the app (sync SIGKILL of each tree).
  try { getAppPreviewManager().stopAll(); } catch { /* */ }
  // FreeFall processes die with the app (sync).
  require('./lib/desktop/desktopIpc.cjs').stopDesktopOnQuit();
  // PRD F1 v2 §IPC plumbing: must unregisterAll on will-quit.
  try { require('./lib/ambient/ambientHotkey.cjs').syncStopHotkey({ enabled: false }); } catch { /* */ }
  try { globalShortcut.unregisterAll(); } catch { /* */ }
  voiceHotkey.disposeOnQuit();
  if (powerBlockerId !== -1) {
    try { powerSaveBlocker.stop(powerBlockerId); } catch { /* */ }
    powerBlockerId = -1;
  }
  if (inhibitReassertTimer) { clearInterval(inhibitReassertTimer); inhibitReassertTimer = null; }
  stopSystemdInhibit();
}

app.on('will-quit', runShutdownCleanup);

app.on('window-all-closed', () => {
  require('./lib/ambient/ambientWindow.cjs').closeAmbientWindow();
  if (rebooting) return; // new window is about to be created
  ptyManager.killAll();
  configMgr.closeAllWatchers();
  closeAllProjectPagesWatchers();
  transcripts.closeAll();
  watchers.manager.killAll();
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

app.on('before-quit', () => {
  require('./lib/ambient/ambientWindow.cjs').closeAmbientWindow();
  releaseSchedulerOwnership();
  supervisor.stopSupervisor();
  try { getAppPreviewManager().stopAll(); } catch { /* */ }
  ptyManager.killAll();
  configMgr.closeAllWatchers();
  closeAllProjectPagesWatchers();
  transcripts.closeAll();
  watchers.manager.killAll();
  adminHttp.stop().catch(() => {});
  // Best-effort flush of any pending OTEL spans. shutdown() has its own 2s
  // ceiling so a wedged exporter can't hold quit.
  otel.shutdown().catch(() => {});
  // Best-effort delivery attempt for whatever telemetry accumulated this run.
  // flush() only removes records it actually delivered — an interrupted or
  // failed attempt leaves the queue file intact for the next boot's flush.
  require('./lib/telemetry/telemetryClient.cjs').flush('quit').catch(() => {});
});
