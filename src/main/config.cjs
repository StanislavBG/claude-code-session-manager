/**
 * ConfigManager — filesystem access layer for Claude Code config surfaces.
 *
 * Responsibilities:
 *   - Read/write JSON and text files across user/project/local scopes.
 *   - Atomic writes (tmp + rename).
 *   - Watch files for external changes (editor edits, claude writes) and notify
 *     the renderer via IPC events scoped by absolute path.
 *   - List directories for skills/agents/commands/projects enumeration.
 *
 * Everything in here is path-addressed — callers pass absolute paths. Scope
 * resolution (what's "user" vs "project" vs "local" for a given config file)
 * lives in the renderer, because it depends on the active tab's cwd which
 * only the renderer owns.
 */

const { ipcMain } = require('electron');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { assertOpsWrite, ensureRuntimeIgnoreForPath, opsPath, OWNERS, OPS_ROOT_DIR } = require('./lib/opsOwnership.cjs');
const { walkImports } = require('./lib/persona-macro/personaImportHealth.cjs');
const chokidar = require('chokidar');
const logs = require('./logs.cjs');
const { sendIfAlive } = require('./lib/sendToRenderer.cjs');
const { expandHome } = require('./lib/util/expandHome.cjs');
const { listReferencedFiles } = require('./lib/importReferences.cjs');
const atomicFs = require('./lib/util/atomicFs.cjs');
const insideHome = require('./lib/insideHome.cjs');

// Platform + matching path module, read per call so tests can inject win32.
const platformNow = () => process.platform;
const pathFor = () => (platformNow() === 'win32' ? path.win32 : path);
const within = (real, root) => insideHome.isContainedIn(real, root, platformNow());
const canon = (p) => insideHome.realpath(p, { platform: platformNow() });

/** Map<watchKey, {watcher, refCount}> — one chokidar watcher per path (+ depth, see watchKeyOf). */
const watchers = new Map();
/** Map<senderId, Map<watchKey, count>> — per-sender watch contributions for reload teardown. */
const senderWatches = new Map();
let window = null;

function attachWindow(w) {
  window = w;
}

/**
 * Resolve a path to its realpath, handling non-existent files by resolving
 * the nearest existing ancestor directory instead. Prevents symlink
 * traversal attacks.
 *
 * A fresh target can be missing more than one directory level, for example
 * "<tmpdir>/session-manager-operations/prompt-sessions/x.json" right after
 * `mkdtemp`, where neither `session-manager-operations` nor
 * `prompt-sessions` exists yet. Walk up one directory at a time until one
 * exists, realpath that ancestor, then join every segment below it back on.
 * Why: stopping after a single parent hop returns the lexical (not
 * realpath'd) path on macOS, where `os.tmpdir()` sits under `/var`, a
 * symlink to `/private/var`. The caller's root check then compares that
 * unresolved `/var/...` path against a sibling root that DID resolve to
 * `/private/var/...` and always rejects it, even for paths that belong
 * squarely inside the allowed root.
 */
function realResolve(abs) {
  return canon(expandHome(abs));
}

/**
 * Validate that a resolved path stays within an allowed boundary. Prevents
 * path traversal attacks where a renderer-controlled path uses `..` segments
 * or symlinks to escape into arbitrary filesystem locations.
 *
 * Allowed roots: home directory and any cwd the app has seen (project scopes).
 */
const allowedRoots = new Set([os.homedir()]);

function addAllowedRoot(dir) {
  if (dir) allowedRoots.add(pathFor().resolve(dir));
}

/**
 * Remove a root registered via addAllowedRoot (same normalization). Returns
 * true when one was removed; the built-in home root is never removed.
 */
function removeAllowedRoot(dir) {
  if (!dir) return false;
  const abs = pathFor().resolve(dir);
  if (abs === pathFor().resolve(os.homedir())) return false;
  return allowedRoots.delete(abs);
}

/** Snapshot of the registered roots (main-process-registered only). */
function getAllowedRoots() {
  return [...allowedRoots];
}

// PromptSession archive writes (state/promptSessions.ts's markCompleted ->
// window.api.config.writeJson(promptSessionArchivePath(...))) reach this
// generic IPC handler with no pty ever having spawned for their cwd (a
// chat-only Epic on a cold boot), same hazard prdCreate.cjs:152-155 already
// documents for PRD creation. Registering the root here — narrowly, only
// when the resolved path is actually under a project's
// session-manager-operations/prompt-sessions/ — mirrors that precedent for
// the one other write path (besides mergeActiveIndex's own) that needs it,
// without widening addAllowedRoot's use to every config:write-json call.
const PROMPT_SESSIONS_MARKER = `${path.sep}session-manager-operations${path.sep}prompt-sessions${path.sep}`;

function registerPromptSessionsRoot(p) {
  if (!p || typeof p !== 'string') return;
  let abs;
  try {
    abs = path.resolve(expandHome(p));
  } catch {
    return;
  }
  const idx = abs.indexOf(PROMPT_SESSIONS_MARKER);
  if (idx === -1) return;
  addAllowedRoot(abs.slice(0, idx));
}

/**
 * markCompleted's status edge, main side. The renderer's markCompleted lands
 * the completion durably by writing the Epic's archive
 * (`prompt-sessions/<epicId>.json`, `session.status === 'completed'`) through
 * config:write-json. That write IS the active/proposed -> completed edge, so
 * it goes through lib/epic/epicTransitions.cjs's transitionEpic (prior status
 * read from the mirror the archive is about to overwrite). An illegal edge
 * throws, so the archive write is refused. A non-archive write, or any other
 * path, passes through untouched. Required lazily: epicTransitions pulls in
 * the audit + event logs, which config.cjs's own load must not depend on.
 */
function transitionEpicArchiveWrite(p, data) {
  if (!p || typeof p !== 'string' || !data || typeof data !== 'object') return;
  const sess = data.session;
  if (!sess || typeof sess !== 'object' || sess.status !== 'completed') return;
  const { parseEpicMirrorPath, readEpicMirrorStatus } = require('./lib/epic/epicStatusMirror.cjs');
  let parsed;
  try { parsed = parseEpicMirrorPath(expandHome(p)); } catch { parsed = null; }
  if (!parsed) return;
  const { transitionEpic } = require('./lib/epic/epicTransitions.cjs');
  const prior = readEpicMirrorStatus(parsed.cwd, parsed.epicId);
  const epic = { id: parsed.epicId, cwd: parsed.cwd, status: prior };
  const ok = prior
    ? transitionEpic(epic, 'completed', { reason: 'markCompleted', source: 'config:write-json:archive' })
    : transitionEpic(epic, 'completed', { reason: 'markCompleted', source: 'config:write-json:archive-no-prior-mirror', allowAnyFrom: true });
  if (!ok) throw new Error(`Epic ${parsed.epicId}: illegal status transition ${prior} -> completed`);
}

function validatePath(abs) {
  const real = realResolve(abs);
  for (const root of allowedRoots) {
    let realRoot;
    try {
      realRoot = canon(root);
    } catch {
      realRoot = root;
    }
    if (within(real, realRoot)) return real;
  }
  throw new Error(`Path outside allowed boundaries: ${real}`);
}

// Paths that are allowed as write destinations. Built from the REALPATH of
// home because validateWrite compares against a realpath — on macOS a HOME
// under os.tmpdir() (/var → /private/var) otherwise never matches.
const REAL_HOME = (() => {
  try { return canon(os.homedir()); } catch { return os.homedir(); }
})();
const WRITE_PREFIXES = [
  path.join(REAL_HOME, '.claude'),
  path.join(REAL_HOME, '.claude.json'), // global MCP servers config
  path.join(REAL_HOME, '.config', 'claude-code'),
];

/**
 * Restricts write operations to a tighter set of destinations than reads.
 * Never allows writing to .credentials.json.
 * Call after validatePath (which provides the realpath).
 */
function validateWrite(realAbs) {
  if (path.basename(realAbs) === '.credentials.json') {
    throw new Error(`Write to .credentials.json denied`);
  }
  const inWritePrefix = WRITE_PREFIXES.some(
    (p) => within(realAbs, p)
  );
  if (inWritePrefix) return;
  // The app's own userData dir (update-check.json cache).
  try {
    const ud = require('electron').app.getPath('userData');
    if (realAbs === path.join(ud, 'update-check.json')) return;
  } catch { /* electron app unavailable (unit tests) */ }
  // Also allowed inside a registered project root's .claude/ subtree.
  for (const root of allowedRoots) {
    if (root === os.homedir()) continue;
    let realRoot;
    try { realRoot = canon(root); } catch { realRoot = root; }
    if (within(realAbs, realRoot)) {
      // Project-scope MCP servers live in <root>/.mcp.json — the one
      // root-level file allowed (exact match on the realpath, so a symlink
      // escaping the root resolves elsewhere and is refused).
      if (realAbs === path.join(realRoot, '.mcp.json')) return;
      const claudeSub = path.join(realRoot, '.claude');
      if (within(realAbs, claudeSub)) {
        return;
      }
      // Writable ops namespaces under a registered project root — every
      // namespace declared in opsOwnership.cjs's OWNERS map is writable here
      // by construction (PRD 1410): OWNERS is the single source of truth for
      // "this namespace exists and has an owner", so a namespace can never
      // again be declared owned yet unwritable (incident: PRD 1398 added
      // 'ui-prefs' to OWNERS but this list was hand-maintained separately and
      // never updated, so every ui-prefs write threw here before
      // assertOpsWrite's per-writer check ever ran). Which WRITER may use a
      // given namespace is still assertOpsWrite's job below, not this list's.
      // Paths come from opsOwnership.opsPath (PRD 1082) — the one ops-root
      // resolver — which THROWS for an ephemeral root (a linked worktree that
      // pty.cjs registered as an allowed root for its spawn cwd, or
      // os.tmpdir()). That throw is the point: a worktree's ops subtree is
      // never a writable destination, so its exemptions simply do not exist.
      let opsSubs;
      try {
        opsSubs = Object.keys(OWNERS).map((ns) => opsPath(realRoot, ns));
      } catch {
        opsSubs = [];
      }
      for (const sub of opsSubs) {
        if (within(realAbs, sub)) return;
      }
    }
  }
  throw new Error(`Write outside allowed write boundaries: ${realAbs}`);
}

// ── Renderer instruction-file writes ────────────────────────────────────────
// The renderer's config:write-text (and only it) may also save instruction
// files: any CLAUDE.md / CLAUDE.local.md inside the read boundary, and any file
// main itself proves sits in the @-import closure of a CLAUDE.md /
// CLAUDE.local.md the caller names as `importedBy`. Main's own writers
// (writeTextAtomic, writeJson, writeJsonSync, writeBinaryAtomic) never take
// this path — they keep validateWrite's strict boundary.
const INSTRUCTION_FILE_NAMES = new Set(['CLAUDE.md', 'CLAUDE.local.md']);

function isInstructionFileName(p) {
  return INSTRUCTION_FILE_NAMES.has(pathFor().basename(p));
}

/** True when any path segment is the ops root dir (single-writer law territory). */
function isInsideOpsRoot(realAbs) {
  return realAbs.split(/[\\/]/).includes(OPS_ROOT_DIR);
}

/**
 * Instruction-file rule for renderer writes. `realAbs` must already have
 * passed validatePath (it is the realpath).
 * @param {string} realAbs
 * @param {{ importedBy?: string }} [opts]
 * @returns {{ ok: true } | { ok: false, reason: 'sensitive' | 'ops-root' | 'not-imported' }}
 */
function checkInstructionWrite(realAbs, { importedBy } = {}) {
  let realHome;
  try { realHome = canon(os.homedir()); } catch { realHome = os.homedir(); }
  try {
    insideHome.assertNotSensitiveWrite(realAbs, realHome);
  } catch {
    return { ok: false, reason: 'sensitive' };
  }
  if (isInsideOpsRoot(realAbs)) return { ok: false, reason: 'ops-root' };
  if (isInstructionFileName(realAbs)) return { ok: true };
  if (typeof importedBy === 'string' && importedBy) {
    let realImporter = null;
    try { realImporter = validatePath(expandHome(importedBy)); } catch { realImporter = null; }
    if (realImporter && isInstructionFileName(realImporter)) {
      for (const entry of walkImports(realImporter)) {
        if (!entry.exists) continue;
        let realImport;
        try { realImport = canon(entry.importPath); } catch { continue; }
        if (realImport === realAbs) return { ok: true };
      }
    }
  }
  return { ok: false, reason: 'not-imported' };
}

/**
 * The one decision both config:write-text and config:can-write use for a
 * realpath that already passed validatePath: the strict validateWrite
 * boundary, else the instruction-file rule.
 */
function decideRendererWrite(real, importedBy) {
  try {
    validateWrite(real);
    return { ok: true };
  } catch {
    return checkInstructionWrite(real, { importedBy });
  }
}

/** config:write-text's writer — validateWrite OR checkInstructionWrite, then the ops law + atomic write. */
async function writeRendererText(abs, text, { writer, importedBy } = {}) {
  const real = validatePath(expandHome(abs));
  if (!decideRendererWrite(real, importedBy).ok) {
    throw new Error(`Write outside allowed write boundaries: ${real}`);
  }
  assertOpsWrite(real, writer);
  ensureRuntimeIgnoreForPath(real);
  await atomicFs.writeTextAtomic(real, text, {});
  const stat = await fsp.stat(real);
  return { ok: true, mtimeMs: stat.mtimeMs };
}

async function readJson(abs) {
  try {
    abs = validatePath(expandHome(abs));
    const raw = await fsp.readFile(abs, 'utf8');
    let data = null;
    let parseError = null;
    try {
      data = raw.trim() === '' ? null : JSON.parse(raw);
    } catch (e) {
      parseError = e.message;
    }
    const stat = await fsp.stat(abs);
    return { exists: true, raw, data, parseError, mtimeMs: stat.mtimeMs, error: null };
  } catch (e) {
    if (e.code === 'ENOENT') {
      return { exists: false, raw: '', data: null, parseError: null, mtimeMs: 0, error: null };
    }
    return { exists: false, raw: '', data: null, parseError: null, mtimeMs: 0, error: e.message };
  }
}

async function readText(abs, opts = {}) {
  const { maxBytes } = opts;
  try {
    abs = validatePath(expandHome(abs));
    if (maxBytes == null) {
      const raw = await fsp.readFile(abs, 'utf8');
      const stat = await fsp.stat(abs);
      return { exists: true, text: raw, mtimeMs: stat.mtimeMs, error: null, truncated: false };
    }
    const handle = await fsp.open(abs, 'r');
    try {
      const stat = await handle.stat();
      const readLen = Math.min(maxBytes, stat.size);
      const buf = Buffer.alloc(readLen);
      if (readLen > 0) {
        await handle.read(buf, 0, readLen, 0);
      }
      const truncated = stat.size > readLen;
      let text = buf.toString('utf8');
      if (truncated) {
        // A byte-bounded read can split a multi-byte UTF-8 char or a JSONL
        // line mid-way; drop the partial trailing line so callers never
        // JSON.parse a truncated fragment.
        const lastNewline = text.lastIndexOf('\n');
        text = lastNewline === -1 ? '' : text.slice(0, lastNewline + 1);
      }
      return { exists: true, text, mtimeMs: stat.mtimeMs, error: null, truncated };
    } finally {
      await handle.close();
    }
  } catch (e) {
    if (e.code === 'ENOENT') {
      return { exists: false, text: '', mtimeMs: 0, error: null, truncated: false };
    }
    return { exists: false, text: '', mtimeMs: 0, error: e.message, truncated: false };
  }
}

/**
 * Atomic write — write to <path>.tmp-<pid>-<ts> then rename. Creates parent
 * directories if missing. Cleans up the tmp file on rename failure.
 *
 * opts.mode: optional POSIX permission bits, applied to the tmp file before
 * rename. Used by voiceSettings/otelSettings for 0o600 credential storage.
 */
async function writeTextAtomic(abs, text, opts = {}) {
  const real = validatePath(expandHome(abs));
  validateWrite(real);
  assertOpsWrite(real, opts.writer);
  ensureRuntimeIgnoreForPath(real);
  await atomicFs.writeTextAtomic(real, text, opts);
  const stat = await fsp.stat(real);
  return { ok: true, mtimeMs: stat.mtimeMs };
}

/**
 * Binary-safe sibling of writeTextAtomic — same validate + tmp+rename flow,
 * for callers (screenshot capture) whose payload is a Buffer, not utf8 text.
 */
async function writeBinaryAtomic(abs, buffer, opts = {}) {
  const real = validatePath(expandHome(abs));
  validateWrite(real);
  assertOpsWrite(real, opts.writer);
  ensureRuntimeIgnoreForPath(real);
  const dir = path.dirname(real);
  await fsp.mkdir(dir, { recursive: true });
  const tmp = `${real}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    await fsp.writeFile(tmp, buffer);
    await fsp.rename(tmp, real);
  } catch (e) {
    try { await fsp.unlink(tmp); } catch { /* tmp never created or already gone */ }
    throw e;
  }
  const stat = await fsp.stat(real);
  return { ok: true, mtimeMs: stat.mtimeMs };
}

async function writeJson(abs, data, opts = {}) {
  const pretty = JSON.stringify(data, null, 2) + '\n';
  return writeTextAtomic(abs, pretty, opts);
}

/**
 * Sync variant — only for child-exit handlers and similar callbacks where
 * an event-loop yield would deadlock the caller. Use writeJson/writeTextAtomic
 * for everything else.
 */
function writeJsonSync(abs, data, opts = {}) {
  const real = validatePath(expandHome(abs));
  validateWrite(real);
  assertOpsWrite(real, opts.writer);
  ensureRuntimeIgnoreForPath(real);
  atomicFs.writeJsonAtomicSync(real, data, opts);
  const stat = fs.statSync(real);
  return { ok: true, mtimeMs: stat.mtimeMs };
}

/**
 * One-shot best-effort move of a legacy config file to its new home. No-op
 * (silent) when the new path already exists or the old path never existed —
 * either way there is nothing to migrate. Same-filesystem rename is atomic,
 * so there is no partial-write window to worry about.
 */
function migrateLegacyHomeFile(oldPath, newPath) {
  try {
    if (fs.existsSync(newPath) || !fs.existsSync(oldPath)) return;
    fs.mkdirSync(path.dirname(newPath), { recursive: true });
    fs.renameSync(oldPath, newPath);
  } catch { /* best-effort; a stale/missing legacy file must never block boot */ }
}

async function listDir(abs, { filesOnly = false, dirsOnly = false, includeHidden = false } = {}) {
  try {
    abs = validatePath(expandHome(abs));
    const entries = await fsp.readdir(abs, { withFileTypes: true });
    const results = [];
    for (const e of entries) {
      if (!includeHidden && e.name.startsWith('.')) continue;
      if (filesOnly && !e.isFile()) continue;
      if (dirsOnly && !e.isDirectory()) continue;
      const full = path.join(abs, e.name);
      let mtimeMs = 0;
      let size = 0;
      try {
        const st = await fsp.stat(full);
        mtimeMs = st.mtimeMs;
        size = st.size;
      } catch {
        /* ignore */
      }
      results.push({
        name: e.name,
        path: full,
        isDirectory: e.isDirectory(),
        isFile: e.isFile(),
        mtimeMs,
        size,
      });
    }
    return { ok: true, entries: results, error: null };
  } catch (e) {
    if (e.code === 'ENOENT') return { ok: true, entries: [], error: null };
    return { ok: false, entries: [], error: e.message };
  }
}

/**
 * Whether config:write-text would accept `abs` — same decision as
 * writeRendererText, plus a W_OK probe on the file (or its nearest existing
 * parent folder when it does not exist yet).
 * @returns {Promise<{ ok: boolean, reason?: 'outside-boundary' | 'sensitive' | 'ops-root' | 'not-imported' | 'permission' }>}
 */
async function canWrite(abs, { importedBy } = {}) {
  let real;
  try {
    real = validatePath(expandHome(abs));
  } catch {
    return { ok: false, reason: 'outside-boundary' };
  }
  const decision = decideRendererWrite(real, importedBy);
  if (!decision.ok) return decision;
  let probe = real;
  for (;;) {
    try {
      await fsp.access(probe, fs.constants.F_OK);
      break;
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  try {
    await fsp.access(probe, fs.constants.W_OK);
  } catch {
    return { ok: false, reason: 'permission' };
  }
  return { ok: true };
}

async function exists(abs) {
  try {
    abs = validatePath(expandHome(abs));
    await fsp.access(abs);
    return true;
  } catch {
    return false;
  }
}

/**
 * Normalize a path to a consistent map key: expand ~ then resolve to an
 * absolute lexical path. Used as the refcount Map key in both watch() and
 * unwatch() so callers can use either spelling interchangeably.
 */
function normalizePathKey(p) {
  return path.resolve(expandHome(p));
}

/** Watcher-map key: the resolved path, plus a depth suffix for non-default (bounded) watches. */
function watchKeyOf(key, depth) {
  return depth === undefined ? key : `${key}\u0000d${depth}`;
}

/**
 * Watch one or more absolute paths. Each call increments a refcount per path.
 * Unwatch decrements; when refcount hits zero the underlying watcher is closed.
 * Fires IPC event `config:changed` with {path, mtimeMs, kind} on any change.
 */
function watch(paths, senderId, opts) {
  const depth = opts?.depth;
  const watched = [];
  const rejected = [];
  for (const rawPath of paths) {
    try {
      validatePath(expandHome(rawPath)); // security check — throws if out of bounds
    } catch (err) {
      // Per-path: one bad path must not abort the rest of the batch.
      rejected.push(rawPath);
      if (!warnedRejectedPaths.has(rawPath)) {
        warnedRejectedPaths.add(rawPath);
        logs.writeLine({ level: 'warn', scope: 'config', message: 'config:watch path reject', meta: { path: rawPath, error: err?.message } });
      }
      continue;
    }
    watched.push(rawPath);
    const key = normalizePathKey(rawPath);
    const mapKey = watchKeyOf(key, depth);
    if (senderId != null) {
      if (!senderWatches.has(senderId)) senderWatches.set(senderId, new Map());
      const sm = senderWatches.get(senderId);
      sm.set(mapKey, (sm.get(mapKey) || 0) + 1);
    }
    const existing = watchers.get(mapKey);
    if (existing) {
      existing.refCount++;
      continue;
    }
    const w = chokidar.watch(key, {
      ...(depth === undefined ? {} : { depth }),
      ignoreInitial: true,
      persistent: true,
      awaitWriteFinish: { stabilityThreshold: 50, pollInterval: 25 },
    });
    const emit = (kind) => async () => {
      let mtimeMs = 0;
      try {
        const st = await fsp.stat(key);
        mtimeMs = st.mtimeMs;
      } catch {
        /* file may have been deleted */
      }
      sendIfAlive(window, 'config:changed', { path: key, mtimeMs, kind });
    };
    w.on('add', emit('add'));
    w.on('change', emit('change'));
    w.on('unlink', emit('unlink'));
    w.on('error', (err) => {
      console.warn('[config] watcher error for', key, err.message);
    });
    watchers.set(mapKey, { watcher: w, refCount: 1 });
  }
  return { watched, rejected };
}

// Distinct rejected watch paths already warned about (once per process).
const warnedRejectedPaths = new Set();

function unwatch(paths, senderId, opts) {
  for (const rawPath of paths) {
    const key = watchKeyOf(normalizePathKey(rawPath), opts?.depth);
    if (senderId != null) {
      const sm = senderWatches.get(senderId);
      if (sm) {
        const c = (sm.get(key) || 0) - 1;
        if (c <= 0) sm.delete(key);
        else sm.set(key, c);
        if (sm.size === 0) senderWatches.delete(senderId);
      }
    }
    const entry = watchers.get(key);
    if (!entry) continue;
    entry.refCount--;
    if (entry.refCount <= 0) {
      entry.watcher.close().catch(() => {});
      watchers.delete(key);
    }
  }
}

function releaseWatchesForSender(senderId) {
  const sm = senderWatches.get(senderId);
  if (!sm) return;
  senderWatches.delete(senderId);
  for (const [key, count] of sm) {
    const entry = watchers.get(key);
    if (!entry) continue;
    entry.refCount -= count;
    if (entry.refCount <= 0) {
      entry.watcher.close().catch(() => {});
      watchers.delete(key);
    }
  }
}

/**
 * Release a renderer's watches whenever its frame starts navigating (Ctrl+R,
 * HMR full reload) — the fresh renderer re-registers its own. The sender id is
 * captured at registration so the listener never reaches back through a
 * window/webContents reference that may since have been nulled or destroyed.
 * @param {import('node:events').EventEmitter & { id: number }} webContents
 */
function bindWatchReleaseOnNavigation(webContents) {
  const senderId = webContents.id;
  webContents.on('did-start-navigation', () => {
    releaseWatchesForSender(senderId);
  });
}

/** Watch keys currently registered by `senderId` (test / diagnostics seam). */
function watchedPathsForSender(senderId) {
  const sm = senderWatches.get(senderId);
  return sm ? [...sm.keys()] : [];
}

function closeAllWatchers() {
  for (const { watcher } of watchers.values()) {
    watcher.close().catch(() => {});
  }
  watchers.clear();
}

/**
 * The config:write-json path (also the app.settings_set agent op): register a
 * prompt-sessions root, apply the archive edge, then write.
 */
function writeRendererJson(p, data, { writer } = {}) {
  registerPromptSessionsRoot(p);
  transitionEpicArchiveWrite(p, data);
  return writeJson(p, data, { writer });
}

/**
 * The renderer builds the ui-prefs path from the folder the user opened. When
 * that folder is a subfolder of a git repo or a linked worktree, the file lives
 * at the project's one ops root instead, so map it there. Every other path, and
 * any path whose project root cannot be resolved, is returned unchanged and
 * meets the usual boundary checks.
 */
function resolveUiPrefsPath(p) {
  try {
    const segs = path.resolve(expandHome(p)).split(path.sep);
    const idx = segs.lastIndexOf(OPS_ROOT_DIR);
    if (idx < 1 || segs[idx + 1] !== 'ui-prefs') return p;
    return opsPath(segs.slice(0, idx).join(path.sep) || path.sep, ...segs.slice(idx + 1));
  } catch {
    return p; // opsPath refuses an ephemeral root
  }
}

/** @-imports of one instruction file (config:parse-imports + config.view parse_imports). */
function parseImports(p) {
  try {
    const real = validatePath(expandHome(p));
    return { ok: true, imports: listReferencedFiles(real) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function registerConfigHandlers() {
  const { schemas: s, validated: v } = require('./ipcSchemas.cjs');
  ipcMain.handle('config:read-json', v(s.configPath, ({ path: p }) => readJson(resolveUiPrefsPath(p))));
  ipcMain.handle('config:read-text', v(s.configReadText, ({ path: p, maxBytes }) => readText(p, { maxBytes })));
  // `writer` is the renderer's declared owner id for the single-writer law
  // (lib/opsOwnership.cjs). Ignored outside the ops root; required inside it.
  ipcMain.handle('config:write-json', v(s.configWriteJson, ({ path: p, data, writer }) => writeRendererJson(resolveUiPrefsPath(p), data, { writer })));
  ipcMain.handle('config:write-text', v(s.configWriteText, ({ path: p, text, writer, importedBy }) => writeRendererText(p, text, { writer, importedBy })));
  ipcMain.handle('config:list-dir', v(s.configListDir, ({ path: p, opts }) => listDir(p, opts || {})));
  ipcMain.handle('config:can-write', v(s.configCanWrite, ({ path: p, importedBy }) => canWrite(p, { importedBy })));
  ipcMain.handle('config:exists', v(s.configPath, ({ path: p }) => exists(p)));
  ipcMain.handle('config:parse-imports', v(s.configParseImports, async ({ path: p }) => parseImports(p)));
  ipcMain.on('config:watch', (e, { paths, opts }) => { try { s.configWatch.parse(paths); s.configWatchOpts.parse(opts); watch(paths, e.sender.id, opts); } catch (err) { logs.writeLine({ level: 'warn', scope: 'config', message: 'config:watch schema reject', meta: { error: err?.message } }); } });
  ipcMain.on('config:unwatch', (e, { paths, opts }) => { try { s.configWatch.parse(paths); s.configWatchOpts.parse(opts); unwatch(paths, e.sender.id, opts); } catch (err) { logs.writeLine({ level: 'warn', scope: 'config', message: 'config:unwatch schema reject', meta: { error: err?.message } }); } });
}

module.exports = {
  attachWindow,
  registerConfigHandlers,
  closeAllWatchers,
  releaseWatchesForSender,
  bindWatchReleaseOnNavigation,
  watchedPathsForSender,
  watch,
  unwatch,
  // exported for tests / direct use
  readJson,
  writeRendererJson,
  resolveUiPrefsPath,
  readText,
  writeJson,
  writeJsonSync,
  migrateLegacyHomeFile,
  writeTextAtomic,
  writeBinaryAtomic,
  writeRendererText,
  checkInstructionWrite,
  canWrite,
  listDir,
  exists,
  parseImports,
  addAllowedRoot,
  removeAllowedRoot,
  getAllowedRoots,
  registerPromptSessionsRoot,
  transitionEpicArchiveWrite,
  validatePath,
  validateWrite,
  realResolve,
};
