// Load the native node-pty lazily-guarded: if its prebuilt/rebuilt binary
// doesn't match this Electron's ABI, a bare top-level require would throw and
// crash the WHOLE app at startup (index.cjs requires this module). Instead we
// capture the error and surface an actionable message when a tab is opened, so
// the app still boots and the user sees exactly how to fix the terminal.
let pty = null;
let ptyLoadError = null;
try {
  pty = require('node-pty');
} catch (e) {
  ptyLoadError = e;
  // eslint-disable-next-line no-console
  console.error('[pty] node-pty failed to load:', e?.message);
}
const { ipcMain } = require('electron');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { addAllowedRoot, getAllowedRoots } = require('./config.cjs');
const { aliasedShellBin } = require('./lib/process/smProcNames.cjs');
const { cleanChildEnv, pathWithUserBins } = require('./lib/process/cleanEnv.cjs');
const { checkInsideHomeOrRoots } = require('./lib/insideHome.cjs');
const { isProjectRoot } = require('./lib/projectRootBound.cjs');
const { defaultShell } = require('./lib/process/defaultShell.cjs');
const { sendIfAlive } = require('./lib/sendToRenderer.cjs');
const opsErrorLog = require('./lib/telemetry/opsErrorLog.cjs');
const { planEpicSpawn } = require('./lib/epic/epicSpawnPlan.cjs');
const { resolveEpicSpawnCwd } = require('./lib/epic/epicSpawnCwd.cjs');
const epicDepsSync = require('./lib/epic/epicDepsSync.cjs');
const telemetryCounters = require('./lib/telemetry/telemetryCounters.cjs');
const artifactStore = require('./lib/epic/artifactStore.cjs');
const artifactNotice = require('./lib/epic/artifactNotice.cjs');
const { findEpicByClaudeSessionId } = require('./lib/claude/agentModelResolve.cjs');

// Absolute path to the installed package root (src/main/ -> ../../), shown in
// the remediation message so the user can cd there and rebuild.
const PKG_DIR = path.join(__dirname, '..', '..');

// Per-session replay buffer ceiling. Big enough that switching away from an
// Epic and back shows a meaningful working history, small enough that a dozen
// chatty sessions can't balloon main-process memory.
const REPLAY_BUFFER_MAX = 256 * 1024;

// Coalescing window for pty:data IPC sends. A busy terminal emits thousands
// of tiny node-pty onData chunks/sec; each used to cost its own main->renderer
// IPC serialization + xterm write task. Buffering for a few ms and flushing
// once collapses that into a handful of sends/sec with no visible latency.
const PTY_FLUSH_MS = 8;
// Immediate-flush size cap so a single burst (e.g. `cat` on a big file) can't
// grow the buffer unbounded while waiting for the timer.
const PTY_FLUSH_MAX_BYTES = 64 * 1024;

// An Epic Terminal's artifact staging folder is swept on this cadence (a
// Terminal-only Epic never ends a chat turn, which is the other ingest point),
// taking only files untouched for ARTIFACT_MIN_AGE_MS so a file still being
// written is never moved. One last sweep with no age floor runs on exit.
const ARTIFACT_INGEST_MS = 15_000;
const ARTIFACT_MIN_AGE_MS = 10_000;

/**
 * Sweep an Epic Terminal's artifact staging folder (runId = tabId) into the
 * Artifacts store every ARTIFACT_INGEST_MS. Returns stop(), which clears the
 * interval and runs one final sweep with no age floor (after any in-flight
 * sweep). Each sweep (interval or exit) that published one or more files posts
 * ONE 'artifact-ready' notice to the Epic chat, as the chat turn-end ingest
 * does; an empty sweep posts nothing. Errors are logged, never thrown.
 */
function startArtifactIngest({ cwd, epicId, tabId }) {
  let running = Promise.resolve();
  let busy = false;
  const sweep = (minAgeMs) => {
    busy = true;
    running = running.then(async () => {
      try {
        const srcDir = artifactStore.stagingDirFor({ runId: tabId }); // re-creates it if missing
        const res = await artifactStore.ingestDir({
          projectRoot: cwd, epicId, srcDir, minAgeMs, producer: { epicId, sessionId: tabId },
        });
        for (const s of res?.skipped || []) {
          if (s.reason !== 'still being written') console.error('[pty] artifact not ingested', s.path, s.reason);
        }
        if (res && Array.isArray(res.published) && res.published.length > 0) {
          try {
            await artifactNotice.postArtifactReadyNotice({ cwd, epicId, entries: res.published });
          } catch (err) {
            console.error('[pty] artifact-ready notice failed', tabId, err?.message ?? err);
          }
        }
      } catch (err) {
        console.error('[pty] artifact ingest failed', tabId, err?.message ?? err);
      }
    }).finally(() => { busy = false; });
    return running;
  };
  const timer = setInterval(() => {
    if (!busy) sweep(ARTIFACT_MIN_AGE_MS);
  }, ARTIFACT_INGEST_MS);
  if (typeof timer?.unref === 'function') timer.unref();
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    sweep(0);
  };
}

/**
 * ANSI-formatted terminal text explaining a native-module / immediate-exit
 * failure and exactly how to fix it. Written straight into the tab's output so
 * a dead terminal explains itself instead of just going blank.
 */
function nativeModuleHelp(reason) {
  const mac = process.platform === 'darwin';
  const head = [
    '',
    `\x1b[1;33m[session-manager] Terminal could not start.\x1b[0m`,
    `\x1b[33m${reason}\x1b[0m`,
    '',
  ];
  if (process.platform === 'win32') {
    return (
      [
        ...head,
        `This is almost always a damaged install (the node-pty native module`,
        `is missing or does not match this build). Reinstall session-manager:`,
        '',
        `  - Installed app: run the latest installer again.`,
        `  - npm package:   \x1b[36mnpm install -g claude-code-session-manager@latest\x1b[0m`,
        '',
        `Then quit and reopen session-manager.`,
        '',
      ].join('\r\n') + '\r\n'
    );
  }
  const lines = [
    ...head,
    `node-pty ships prebuilt binaries for macOS, Linux and Windows on x64 and`,
    `arm64. This machine is \x1b[36m${process.platform}-${process.arch}\x1b[0m. If the module failed to load, the`,
    `install is probably damaged. Reinstall session-manager:`,
    '',
    `  \x1b[36mnpm i -g claude-code-session-manager@latest\x1b[0m`,
    `  (or re-run the npx command)`,
    '',
    `On any other platform node-pty compiles from source and needs build tools:`,
    mac ? `  macOS: \x1b[36mxcode-select --install\x1b[0m` : `  Linux: build-essential + python3`,
    '',
    `Then quit and reopen session-manager.`,
    '',
  ].filter((l) => l !== '');
  return lines.join('\r\n') + '\r\n';
}

/**
 * PtyManager — owns every claude PTY process, keyed by tabId (renderer-generated UUID).
 * Streams output to the renderer via IPC channels scoped by tabId.
 */
class PtyManager {
  constructor() {
    this.sessions = new Map(); // tabId -> { proc, cwd, created }
    this.killed = new Set();   // tabIds explicitly killed — suppress their exit events
    // tabId -> recent output, replayed verbatim on reattach. An Epic's
    // Terminal pane unmounts whenever the user views a DIFFERENT Epic while
    // its claude keeps running (Epic ⇄ claude-session is 1:1 and must survive
    // browsing), so "pre-reattach output is lost" — tolerable for a dev
    // reload — would read as the session having been wiped. Bounded ring so a
    // long-lived session can't grow this without limit.
    this.buffers = new Map();
    // tabId -> pending un-sent output, flushed on a timer or size cap (see
    // PTY_FLUSH_MS / PTY_FLUSH_MAX_BYTES / #flushOutput below).
    this.outBuffers = new Map();
    this.flushTimers = new Map(); // tabId -> Timeout
    this.window = null;
  }

  /** Send any pending buffered output for `tabId` now, and clear its timer. */
  #flushOutput(tabId) {
    const timer = this.flushTimers.get(tabId);
    if (timer) {
      clearTimeout(timer);
      this.flushTimers.delete(tabId);
    }
    const pending = this.outBuffers.get(tabId);
    if (pending) {
      this.outBuffers.delete(tabId);
      sendIfAlive(this.window, `pty:data:${tabId}`, pending);
    }
  }

  /** Discard pending buffered output for `tabId` without sending (kill/dispose). */
  #dropOutput(tabId) {
    const timer = this.flushTimers.get(tabId);
    if (timer) clearTimeout(timer);
    this.flushTimers.delete(tabId);
    this.outBuffers.delete(tabId);
  }

  attachWindow(window) {
    this.window = window;
  }

  spawn({ tabId, cwd, cols = 120, rows = 30 }) {
    console.log('[pty] spawn requested', { tabId });

    // Native module unavailable — explain in the tab and report a clean exit
    // rather than throwing (which would surface as an opaque IPC error).
    if (!pty || ptyLoadError) {
      const reason = `node-pty failed to load: ${ptyLoadError?.message ?? 'module missing'}`;
      sendIfAlive(this.window, `pty:data:${tabId}`, nativeModuleHelp(reason));
      setImmediate(() => sendIfAlive(this.window, `pty:exit:${tabId}`, { exitCode: 1, signal: undefined }));
      return { pid: null, cwd, reattached: false, error: 'node-pty unavailable' };
    }

    // Validate that cwd is inside homedir or an already-registered project root
    // (never a renderer-supplied one) before widening the allowed-root set.
    if (cwd) {
      const r = checkInsideHomeOrRoots(cwd, getAllowedRoots());
      if (!r.ok) throw new Error(`pty ${r.error}`);
      // Containment above is unchanged; registration is bounded separately —
      // a refused cwd (HOME, marker-less dir outside HOME) still spawns.
      const bound = isProjectRoot(r.realPath);
      if (bound.ok && bound.realPath) addAllowedRoot(bound.realPath);
    }

    // Idempotent reattach: renderer reloads (HMR/Ctrl+R) re-run App.tsx's
    // hydrate path, which calls pty.spawn for each persisted tabId. The PTY
    // from the previous renderer-load is still registered here, so rather
    // than throwing (and stranding the user with an exited-looking tab + a
    // live-but-orphan claude process), return the existing session. The
    // renderer will re-register its data/exit listeners on the same IPC
    // channels. The data stream is live; pre-reattach output is lost, which
    // is acceptable for a dev reload.
    //
    // Telemetry: this branch deliberately does NOT call
    // telemetryCounters.trackSessionOpen({ surface: 'terminal' }) (see below, after the real spawn).
    // Tab = claudeSessionId is a 1:1 mapping (CLAUDE.md domain model) — a
    // reattach is the SAME session process still running, not a new one, so
    // counting it here would double-count every renderer reload and every
    // switch back to an already-open Epic's Terminal pane within the same
    // Electron process. `session.open` counts fresh PTY spawns only; see
    // telemetry.md for the full rationale and its trade-off.
    const existing = this.sessions.get(tabId);
    if (existing) {
      console.log('[pty] reattach to existing session tabId=', tabId, 'pid=', existing.proc.pid);
      // Apply the new viewport size in case the window was resized while
      // the old renderer was gone.
      try {
        existing.proc.resize(cols, rows);
      } catch {
        /* pty may have exited between the check and the resize */
      }
      // Replay recent output so a reattached viewport isn't blank. The caller
      // registers its pty:data listener BEFORE invoking spawn (see
      // EpicTerminalPane / Terminal), and this fires on the next tick, so the
      // listener is always in place by the time the replay lands. Sent as one
      // chunk ahead of any live data, preserving ordering.
      const replay = this.buffers.get(tabId);
      if (replay) {
        setImmediate(() => sendIfAlive(this.window, `pty:data:${tabId}`, replay));
      }
      // If the process has already exited but its session wasn't cleaned up,
      // fire a synthetic exit after the renderer re-registers its onExit handler.
      if (existing.proc.exitCode != null) {
        const exitCode = existing.proc.exitCode;
        setImmediate(() => {
          sendIfAlive(this.window, `pty:exit:${tabId}`, { exitCode, signal: undefined });
        });
      }
      return { pid: existing.proc.pid, cwd: existing.cwd, reattached: true };
    }

    // Prefer `claude` on PATH; extend PATH with common user + Homebrew bin dirs
    // since Electron can launch with a stripped environment (Apple Silicon
    // Homebrew is /opt/homebrew, absent from the default Electron PATH).
    const env = cleanChildEnv({
      PATH: pathWithUserBins(),
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      FORCE_COLOR: '1',
      // Tag the session so hook server / transcript tail can correlate.
      SESSION_MANAGER_TAB_ID: tabId,
      // Tab ID = claudeSessionId by design (see CLAUDE.md domain model), and
      // for an Epic, Terminal/Chat are two views over the SAME session — so
      // this is exactly the id chatRunner.cjs sets for headless chat runs.
      // Without it, a PRD queued via scheduler_create_prd from an
      // interactive Epic terminal (not headless chat) had no way to resolve
      // back to its originating Epic and minted an unrelated sibling one
      // instead (prdCreate.cjs's resolveSourcePromptIdFromClaudeSession).
      SM_CHAT_SESSION_ID: tabId,
      // The real project cwd (never the worktree spawnCwd resolved below) —
      // forwarded by scheduler-mcp-server.cjs as originProjectRoot so
      // create-prd/open-session/readiness resolve the right project even
      // from a worktree pwd. See projectRootResolve.cjs.
      SM_PROJECT_ROOT: cwd,
    });
    // An Epic's Terminal gets the SAME artifact staging folder as its Chat view (runId = the
    // session id; EPIC : CLI session = 1:1), so files written there are ingested at the next
    // chat turn's close. Non-Epic terminals get none. Never fails the spawn.
    delete env.SM_ARTIFACTS_DIR; // never inherit the app's own value
    let artifactEpicId = null;
    try {
      const epic = findEpicByClaudeSessionId(cwd, tabId);
      if (epic) {
        artifactEpicId = typeof epic.id === 'string' && epic.id ? epic.id : tabId;
        env.SM_ARTIFACTS_DIR = artifactStore.stagingDirFor({ runId: tabId });
      }
    } catch (err) {
      console.error('[pty] artifact staging dir unavailable', tabId, err?.message ?? err);
    }

    const shell = defaultShell({ platform: process.platform, env: process.env, exists: fs.existsSync });
    console.log('[pty] spawning shell', shell.file);
    // Tab ID = claudeSessionId (see CLAUDE.md), and Chat/Terminal are two views over ONE session,
    // so this asks the same decision function chatRunner.cjs does (epicSpawnPlan.cjs). `cwd`
    // itself is NEVER repointed; only this actual PTY spawn option is (epicSpawnCwd.cjs's
    // ops-root hazard). A refused plan is surfaced in-tab rather than spawning into a bad cwd.
    // Split: Chat and Terminal share this one verdict function, but the Terminal additionally
    // downgrades `epic_closed` to a plain shell — it opens `$SHELL -il` (no --resume, no
    // transcript write), not a chat turn. That path uses the read-side resolver WITHOUT
    // `deps.restore`, so opening a closed Epic's terminal never re-attaches a checkout.
    const plan = planEpicSpawn({ cwd, claudeSessionId: tabId });
    let spawnCwd;
    if (plan.ok) {
      spawnCwd = plan.execCwd;
    } else if (plan.code === 'epic_closed') {
      spawnCwd = resolveEpicSpawnCwd({ cwd, claudeSessionId: tabId });
      sendIfAlive(
        this.window,
        `pty:data:${tabId}`,
        `\r\nThis Epic is completed \u2014 opening a read-only shell in ${spawnCwd}. Start a new Epic for new work.\r\n`,
      );
    } else {
      opsErrorLog.appendError({
        cwd,
        scope: 'pty',
        tabId,
        tags: ['spawn-refused', plan.code],
        message: plan.message,
      });
      sendIfAlive(this.window, `pty:data:${tabId}`, `\r\n${plan.message}\r\n`);
      setImmediate(() => sendIfAlive(this.window, `pty:exit:${tabId}`, { exitCode: 1, signal: undefined }));
      return { pid: null, cwd, reattached: false, error: plan.message };
    }
    if (spawnCwd !== cwd) {
      console.log(`[pty] tabId=${tabId} isolated in worktree ${spawnCwd}`);
      // Refresh the worktree's node_modules links (fire-and-forget, throttled).
      epicDepsSync.syncEpicWorktreeDeps({ projectCwd: cwd, worktreeCwd: spawnCwd });
    }
    let proc;
    try {
      // Interactive login shell so aliases / nvm / PATH resolve correctly.
      // `sm-shell` comm (pn-03) via symlink — node-pty has no argv0 option.
      // ONLY interactive terminal tabs get this alias. supervisor.cjs
      // getChildBashCmdlines matches comm === 'bash' EXACTLY over a scheduler
      // job's descendants; no shell in a job's process tree is ever spawned
      // through here, so that detection is unaffected. Non-bash/zsh shells and
      // any alias failure fall back to the real path.
      const shellFile = process.platform === 'win32' ? shell.file : aliasedShellBin(shell.file);
      proc = pty.spawn(shellFile, shell.args, {
        name: 'xterm-256color',
        cols,
        rows,
        cwd: spawnCwd,
        env,
      });
    } catch (err) {
      console.error('[pty] pty.spawn threw:', err);
      opsErrorLog.appendError({
        cwd,
        scope: 'pty',
        tabId,
        tags: ['spawn-failed'],
        message: `pty.spawn threw: ${err?.message ?? String(err)}`,
      });
      // Surface the cause in the tab + report a clean exit rather than throwing
      // an opaque IPC error (covers a missing/invalid cwd or a native fault).
      sendIfAlive(this.window, `pty:data:${tabId}`, nativeModuleHelp(`pty.spawn failed: ${err?.message ?? String(err)}`));
      setImmediate(() => sendIfAlive(this.window, `pty:exit:${tabId}`, { exitCode: 1, signal: undefined }));
      return { pid: null, cwd, reattached: false, error: String(err?.message || 'spawn-failed') };
    }
    console.log('[pty] spawned pid=', proc.pid, 'for tabId=', tabId);
    telemetryCounters.trackSessionOpen({ surface: 'terminal' });

    const spawnedAt = Date.now();
    let gotData = false;

    proc.onData((data) => {
      gotData = true;
      this.#appendReplay(tabId, data);
      const next = (this.outBuffers.get(tabId) ?? '') + data;
      if (next.length >= PTY_FLUSH_MAX_BYTES) {
        this.outBuffers.set(tabId, next);
        this.#flushOutput(tabId);
      } else {
        this.outBuffers.set(tabId, next);
        if (!this.flushTimers.has(tabId)) {
          this.flushTimers.set(tabId, setTimeout(() => this.#flushOutput(tabId), PTY_FLUSH_MS));
        }
      }
    });

    const stopArtifactIngest = artifactEpicId
      ? startArtifactIngest({ cwd, epicId: artifactEpicId, tabId })
      : () => {};

    proc.onExit(({ exitCode, signal }) => {
      console.log('[pty] exit tabId=', tabId, 'code=', exitCode, 'signal=', signal);
      stopArtifactIngest();
      // Suppress exit broadcast for explicitly killed sessions — a new PTY
      // may already be listening on the same channel after a restart.
      if (this.killed.delete(tabId)) {
        console.log('[pty] suppressed exit broadcast for killed tabId=', tabId);
        this.sessions.delete(tabId);
        this.buffers.delete(tabId);
        this.#dropOutput(tabId);
        return;
      }
      // Flush any still-buffered output BEFORE the exit event so the renderer
      // sees every byte the process produced, in order.
      this.#flushOutput(tabId);
      // Fast-exit detector: a shell that dies in <1.2s with a non-zero status
      // and never printed anything almost certainly couldn't exec (broken
      // node-pty spawn-helper / ABI on macOS). Explain it in the tab instead of
      // leaving a blank, instantly-closed terminal. Guarded by !gotData so a
      // real interactive shell (which prints a prompt immediately) is exempt.
      if (!gotData && exitCode !== 0 && Date.now() - spawnedAt < 1200) {
        sendIfAlive(this.window, `pty:data:${tabId}`, nativeModuleHelp(`The shell exited immediately (code ${exitCode}).`));
        opsErrorLog.appendError({
          cwd,
          scope: 'pty',
          tabId,
          tags: ['immediate-exit'],
          message: `shell exited immediately (code ${exitCode}, signal ${signal ?? 'none'}) after ${Date.now() - spawnedAt}ms with no output`,
        });
      }
      sendIfAlive(this.window, `pty:exit:${tabId}`, { exitCode, signal });
      this.sessions.delete(tabId);
      this.buffers.delete(tabId);
    });

    this.sessions.set(tabId, { proc, cwd, created: spawnedAt });
    return { pid: proc.pid, cwd, reattached: false };
  }

  /** Append to a session's bounded replay buffer, trimming oldest output. */
  #appendReplay(tabId, data) {
    const next = (this.buffers.get(tabId) ?? '') + data;
    this.buffers.set(
      tabId,
      next.length > REPLAY_BUFFER_MAX ? next.slice(next.length - REPLAY_BUFFER_MAX) : next,
    );
  }

  write({ tabId, data }) {
    const s = this.sessions.get(tabId);
    if (!s) {
      // Tab was removed or never existed — tell the renderer so it can surface
      // "skipped" feedback rather than silently dropping the write.
      sendIfAlive(this.window, 'pty:write-error', { tabId, reason: 'no-pty' });
      return { ok: false, reason: 'no-pty' };
    }
    try {
      s.proc.write(data);
      return { ok: true };
    } catch (err) {
      // node-pty throws synchronously (or the underlying net.Socket emits an
      // error that node-pty re-throws) when writing to an exited process.
      // Catch here so the uncaught-exception handler never sees it, and notify
      // the renderer to surface "skipped" feedback.
      const reason = String(err?.message || 'write-failed');
      sendIfAlive(this.window, 'pty:write-error', { tabId, reason });
      return { ok: false, reason };
    }
  }

  resize({ tabId, cols, rows }) {
    const s = this.sessions.get(tabId);
    if (s) {
      try {
        s.proc.resize(cols, rows);
      } catch {
        /* pty may have exited */
      }
    }
  }

  kill(tabId) {
    const s = this.sessions.get(tabId);
    if (s) {
      this.killed.add(tabId);
      try {
        s.proc.kill();
      } catch {
        /* already dead */
      }
      this.sessions.delete(tabId);
      this.buffers.delete(tabId);
      this.#dropOutput(tabId);
    }
  }

  killAll() {
    for (const tabId of [...this.sessions.keys()]) this.kill(tabId);
  }

  /** Subset of `ids` that currently have a live PTY in the sessions map.
   *  Lets the Epics workspace reconcile Terminal-mode attachment after a
   *  renderer reload (the PTY survives; the renderer's in-memory attachment
   *  record does not — PRD 833 C1). */
  aliveOf(ids) {
    return ids.filter((id) => this.sessions.has(id));
  }
}

const manager = new PtyManager();

function registerPtyHandlers() {
  const { schemas: s, validated: v } = require('./ipcSchemas.cjs');
  ipcMain.handle('pty:spawn', v(s.ptySpawn, (payload) => manager.spawn(payload)));
  ipcMain.on('pty:write', (_e, payload) => { try { manager.write(s.ptyWrite.parse(payload)); } catch { /* ignore */ } });
  ipcMain.on('pty:resize', (_e, payload) => { try { manager.resize(s.ptyResize.parse(payload)); } catch { /* ignore */ } });
  ipcMain.on('pty:kill', (_e, tabId) => {
    if (typeof tabId !== 'string') return;
    manager.kill(tabId);
  });
  ipcMain.handle('pty:alive', v(s.ptyAlive, ({ tabIds }) => manager.aliveOf(tabIds)));
}

module.exports = { manager, registerPtyHandlers };
