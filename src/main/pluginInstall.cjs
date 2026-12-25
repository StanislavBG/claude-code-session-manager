/**
 * Plugin install — hidden pty wrapper around `claude plugin install <slug>`.
 *
 * Why pty (not exec/spawn): the CLI emits interactive progress, prompts, and
 * colored output. A real pty gives the user faithful console output streamed
 * into the Discover panel. Slow (~5s) but transparent.
 *
 * Channels:
 *   ipcMain.handle('plugins:install', { slug }) -> { ok, exitCode }
 *   sendIfAlive('plugins:install-progress', { slug, line })
 *
 * Safety:
 *   - slug must match /^[a-z0-9\-/]+$/ (lowercase, hyphen, slash for owner/name).
 *   - No shell:true — argv array passed directly to pty.spawn.
 *   - cwd pinned to os.homedir().
 *   - Only one install per slug at a time (concurrent calls reject early).
 */

const { ipcMain } = require('electron');
// Guard like pty.cjs: a node-pty ABI mismatch must not crash the whole app at
// module load (index.cjs requires this unconditionally). install() reports a
// clean error if the native module is unavailable.
let pty = null;
try {
  pty = require('node-pty');
} catch (e) {
  // eslint-disable-next-line no-console
  console.error('[pluginInstall] node-pty failed to load:', e?.message);
}
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { cleanChildEnv, pathWithUserBins } = require('./lib/process/cleanEnv.cjs');
const { resolveClaudeBin, claudeSpawnTarget } = require('./lib/claude/claudeBin.cjs');
const { sendIfAlive } = require('./lib/sendToRenderer.cjs');
const { schemas } = require('./ipcSchemas.cjs');
const claudeConfig = require('./lib/claudeConfig.cjs');

// Must start with an alphanumeric so a leading `-` can't smuggle a CLI flag into
// `claude plugin install <slug>` (argv flag injection).
const SLUG_RE = /^[a-z0-9][a-z0-9\-/]*$/;
// Marketplace name: same shape as a plugin slug. Marketplace source (`add`):
// a GitHub `owner/repo` (case-sensitive) or a dotted/hyphenated path segment.
// Deliberately excludes whitespace, flags (leading `-`), and shell metachars.
const MKT_NAME_RE = /^[a-z0-9][a-z0-9\-/]*$/;
const MKT_ADD_RE = /^[A-Za-z0-9][A-Za-z0-9._\-]*\/[A-Za-z0-9._\-]+$/;
// Sentinel: register the marketplace that ships inside this app's own files
// (the npx distribution). Resolved to an absolute path in-process so the
// renderer never supplies a filesystem path. Works offline — no GitHub/npm.
const BUNDLED_ADD = 'bundled';
const MAX_LINE_BYTES = 16 * 1024;

/** Absolute path to the packaged marketplace root (package dir holding
 *  `.claude-plugin/marketplace.json`). src/main/ → ../../ */
function bundledMarketplaceDir() {
  return path.join(__dirname, '..', '..');
}
const KILL_AFTER_MS = 5 * 60 * 1000; // 5 min hard ceiling per install
const KILL_GRACE_MS = 5_000;          // SIGTERM → SIGKILL escalation window

let mainWindow = null;
const inFlight = new Map(); // slug -> proc

function attachWindow(window) {
  mainWindow = window;
}

function send(channel, payload) {
  sendIfAlive(mainWindow, channel, payload);
}

function childEnv() {
  return cleanChildEnv({
    PATH: pathWithUserBins(),
    TERM: 'xterm-256color',
    FORCE_COLOR: '0', // strip ANSI so the renderer doesn't have to.
  });
}

/**
 * Run one `claude plugin …` pty step, streaming output under `slug` and
 * resolving with the exit code. `register`/`unregister` thread the live proc
 * into the inFlight map so plugins:abort can kill whichever step is current.
 */
function runStep({ slug, args, register, unregister }) {
  return new Promise((resolve) => {
    if (!pty) {
      resolve({ ok: false, exitCode: -1, error: 'node-pty unavailable (native module failed to load)' });
      return;
    }
    const claudeBin = resolveClaudeBin();
    // node-pty has NO `argv0` option, so the alias symlink is the only naming
    // mechanism here — the comm is set, argv0 stays the alias path (which still
    // contains the word `claude`). Do not try to pass argv0.
    const { command } = claudeSpawnTarget('aux', 'plugin', claudeBin);
    let proc;
    try {
      proc = pty.spawn(command, args, {
        name: 'xterm-256color',
        cols: 120,
        rows: 30,
        cwd: os.homedir(),
        env: childEnv(),
      });
    } catch (err) {
      resolve({ ok: false, exitCode: -1, error: `spawn failed: ${err?.message ?? String(err)}` });
      return;
    }

    register(proc);

    let lineBuf = '';
    let settled = false;

    const killTimer = setTimeout(() => {
      try { proc.kill('SIGTERM'); } catch { /* */ }
      const escalate = setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch { /* already dead */ }
      }, KILL_GRACE_MS);
      if (escalate.unref) escalate.unref();
    }, KILL_AFTER_MS);
    if (killTimer.unref) killTimer.unref();

    // Belt-and-suspenders: if onExit never fires (broken pty event path after
    // SIGKILL — analogous to anthropics/claude-code #61735's unreachable pts),
    // force-resolve so the step (and its inFlight lock) isn't permanently stuck.
    const deadman = setTimeout(() => {
      if (settled) return;
      settled = true;
      unregister();
      resolve({ ok: false, exitCode: -1, error: 'install hung — pty onExit never fired' });
    }, KILL_AFTER_MS + KILL_GRACE_MS + 30_000);
    if (deadman.unref) deadman.unref();

    proc.onData((data) => {
      lineBuf += data;
      let nl;
      while ((nl = lineBuf.indexOf('\n')) >= 0) {
        const line = lineBuf.slice(0, nl).replace(/\r$/, '');
        lineBuf = lineBuf.slice(nl + 1);
        send('plugins:install-progress', { slug, line });
      }
      if (lineBuf.length > MAX_LINE_BYTES) {
        send('plugins:install-progress', { slug, line: lineBuf });
        lineBuf = '';
      }
    });

    proc.onExit(({ exitCode }) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      clearTimeout(deadman);
      if (lineBuf.length > 0) {
        send('plugins:install-progress', { slug, line: lineBuf });
        lineBuf = '';
      }
      unregister();
      const code = typeof exitCode === 'number' ? exitCode : -1;
      resolve({ ok: code === 0, exitCode: code });
    });
  });
}

/**
 * Install a plugin. Without `marketplace`, runs `claude plugin install <slug>`
 * (official catalog is pre-registered). With `marketplace: { add, name }`,
 * first runs `claude plugin marketplace add <add>` to register the source, then
 * installs `<slug>@<name>` — this is what a non-official plugin (e.g. the
 * bundled session-manager-dev) needs on a fresh machine.
 */
async function install({ slug, marketplace }) {
  if (typeof slug !== 'string' || !SLUG_RE.test(slug) || slug.length > 128) {
    return { ok: false, exitCode: -1, error: 'invalid slug' };
  }
  let mkt = null;
  if (marketplace != null) {
    const { add, name } = marketplace;
    const addValid = typeof add === 'string' && add.length <= 200 &&
      (add === BUNDLED_ADD || MKT_ADD_RE.test(add));
    if (!addValid || typeof name !== 'string' || !MKT_NAME_RE.test(name) || name.length > 128) {
      return { ok: false, exitCode: -1, error: 'invalid marketplace' };
    }
    // Resolve the `bundled` sentinel to the app's own packaged marketplace dir.
    let addArg = add;
    if (add === BUNDLED_ADD) {
      const dir = bundledMarketplaceDir();
      if (!fs.existsSync(path.join(dir, '.claude-plugin', 'marketplace.json'))) {
        return { ok: false, exitCode: -1, error: 'bundled marketplace not found' };
      }
      addArg = dir;
    }
    mkt = { add: addArg, name };
  }
  if (inFlight.has(slug)) {
    return { ok: false, exitCode: -1, error: 'install already in progress' };
  }

  // Reserve the slug for the whole sequence; each step swaps in its live proc.
  inFlight.set(slug, null);
  const register = (proc) => inFlight.set(slug, proc);
  const release = () => inFlight.delete(slug);
  // Between steps the slug stays reserved (set to null) so a concurrent call
  // can't slip in; runStep's unregister only clears the per-step proc handle.
  const unregisterStep = () => inFlight.set(slug, null);

  try {
    if (mkt) {
      const added = await runStep({
        slug,
        args: ['plugin', 'marketplace', 'add', mkt.add],
        register,
        unregister: unregisterStep,
      });
      // Tolerate "already added" — the add command exits non-zero when the
      // marketplace is already registered; fall through to install regardless.
      if (!added.ok) {
        send('plugins:install-progress', { slug, line: `[marketplace add exit ${added.exitCode} — continuing to install]` });
      }
    }
    const installTarget = mkt ? `${slug}@${mkt.name}` : slug;
    return await runStep({
      slug,
      args: ['plugin', 'install', installTarget],
      register,
      unregister: unregisterStep,
    });
  } finally {
    release();
  }
}

/**
 * Refresh an already-installed plugin to the marketplace's current version.
 * Subcommands confirmed from `claude plugin marketplace --help` / `claude plugin --help`:
 * `claude plugin marketplace update <name>` then `claude plugin update <slug>@<name>`.
 * Same pty spawn path as install(); no shell.
 */
async function update({ slug, marketplaceName }) {
  if (typeof slug !== 'string' || !SLUG_RE.test(slug) || slug.length > 128 ||
      typeof marketplaceName !== 'string' || !MKT_NAME_RE.test(marketplaceName) || marketplaceName.length > 128) {
    return { ok: false, exitCode: -1, error: 'invalid slug or marketplace' };
  }
  if (inFlight.has(slug)) {
    return { ok: false, exitCode: -1, error: 'install already in progress' };
  }
  inFlight.set(slug, null);
  const register = (proc) => inFlight.set(slug, proc);
  const unregister = () => inFlight.set(slug, null);
  try {
    const refreshed = await runStep({ slug, args: ['plugin', 'marketplace', 'update', marketplaceName], register, unregister });
    if (!refreshed.ok) return refreshed;
    return await runStep({ slug, args: ['plugin', 'update', `${slug}@${marketplaceName}`], register, unregister });
  } finally {
    inFlight.delete(slug);
  }
}

// ── Installed-plugin truth: ONE definition ────────────────────────────────
// A plugin is "installed" iff ~/.claude/plugins/installed_plugins.json has an
// entry under key `name@marketplace`. "Enabled" is user-scope
// ~/.claude/settings.json enabledPlugins[key] === true (same meaning as
// delegationReadiness's check).
const PLUGIN_KEY_RE = /^[a-z0-9][a-z0-9._\-]*@[a-z0-9][a-z0-9._\-]*$/i;

/**
 * Parsed JSON of `file`, or null when it is missing. Unreadable or invalid JSON is also null,
 * unless `strict`, which throws an error naming the file (never quoting its content: settings.json
 * can hold secrets, and JSON.parse messages include a snippet).
 * @param {string} file @param {boolean} strict
 */
function readPluginJson(file, strict) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    const err = /** @type {NodeJS.ErrnoException} */ (e);
    if (!strict || err.code === 'ENOENT') return null;
    throw new Error(`could not read ${file}: ${err.message}`);
  }
  try {
    return JSON.parse(raw);
  } catch {
    if (!strict) return null;
    throw new Error(`could not read ${file}: not valid JSON`);
  }
}

/**
 * @param {string} [home]
 * @param {{ strict?: boolean }} [opts]  strict: throw when a plugin file exists but cannot be read or parsed
 */
function listInstalled(home, { strict = false } = {}) {
  const h = home || os.homedir();
  let installed = {};
  let enabledMap = {};
  const raw = readPluginJson(path.join(h, '.claude', 'plugins', 'installed_plugins.json'), strict);
  if (raw && typeof raw.plugins === 'object' && raw.plugins && !Array.isArray(raw.plugins)) installed = raw.plugins;
  const st = readPluginJson(path.join(h, '.claude', 'settings.json'), strict);
  if (st && typeof st.enabledPlugins === 'object' && st.enabledPlugins) enabledMap = st.enabledPlugins;
  return Object.keys(installed).map((key) => {
    const at = key.lastIndexOf('@');
    const rec = Array.isArray(installed[key]) ? installed[key][0] : installed[key];
    return {
      key,
      name: at > 0 ? key.slice(0, at) : key,
      marketplace: at > 0 ? key.slice(at + 1) : '',
      version: rec && typeof rec.version === 'string' ? rec.version : null,
      scope: rec && typeof rec.scope === 'string' ? rec.scope : null,
      installPath: rec && typeof rec.installPath === 'string' ? rec.installPath : null,
      enabled: enabledMap[key] === true,
    };
  });
}

/** @param {string} key  name@marketplace @param {string} [home] */
function isInstalled(key, home) {
  return listInstalled(home).some((p) => p.key === key);
}

/** Write enabledPlugins[key] in user settings.json via claudeConfig.patch. */
async function setEnabled({ key, enabled, home }) {
  if (typeof key !== 'string' || !PLUGIN_KEY_RE.test(key) || key.length > 256 || typeof enabled !== 'boolean') {
    return { ok: false, error: 'invalid plugin key' };
  }
  try {
    await claudeConfig.patch({ fileId: 'settings', scope: 'user', home, keyPath: ['enabledPlugins', key], value: enabled });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message ?? String(err) };
  }
}

/**
 * Uninstall `<slug>@<marketplaceName>` through the same runStep pty runner.
 * `runner` is injectable for tests; defaults to runStep.
 */
async function uninstall({ slug, marketplaceName, runner }) {
  if (typeof slug !== 'string' || !SLUG_RE.test(slug) || slug.length > 128 ||
      typeof marketplaceName !== 'string' || !MKT_NAME_RE.test(marketplaceName) || marketplaceName.length > 128) {
    return { ok: false, exitCode: -1, error: 'invalid slug or marketplace' };
  }
  if (inFlight.has(slug)) {
    return { ok: false, exitCode: -1, error: 'install already in progress' };
  }
  inFlight.set(slug, null);
  try {
    return await (runner || runStep)({
      slug,
      args: ['plugin', 'uninstall', `${slug}@${marketplaceName}`],
      register: (proc) => inFlight.set(slug, proc),
      unregister: () => inFlight.set(slug, null),
    });
  } finally {
    inFlight.delete(slug);
  }
}

/** plugins:install body (shared with the plugin.install agent op). @param {any} payload */
async function installPlugin(payload) {
  const parsed = schemas.pluginsInstall.safeParse(payload);
  if (!parsed.success) return { ok: false, exitCode: -1, error: 'invalid slug' };
  return install({ slug: parsed.data.slug, marketplace: parsed.data.marketplace });
}

/** plugins:set-enabled body (shared with plugin.set_enabled). @param {any} payload */
async function setPluginEnabled(payload) {
  const parsed = schemas.pluginsSetEnabled.safeParse(payload);
  if (!parsed.success) return { ok: false, error: 'invalid plugin key' };
  return setEnabled(parsed.data);
}

/** plugins:uninstall body (shared with plugin.uninstall). @param {any} payload */
async function uninstallPlugin(payload) {
  const parsed = schemas.pluginsUninstall.safeParse(payload);
  if (!parsed.success) return { ok: false, exitCode: -1, error: 'invalid slug or marketplace' };
  return uninstall(parsed.data);
}

function registerPluginInstallHandlers() {
  // installPlugin safeParses to preserve the `{ ok:false, exitCode:-1, error }` shape.
  ipcMain.handle('plugins:install', async (_e, payload) => installPlugin(payload));

  ipcMain.handle('plugins:list', async (_e, payload) => {
    schemas.pluginsList.parse(payload ?? {});
    return listInstalled(undefined, { strict: true });
  });

  ipcMain.handle('plugins:set-enabled', async (_e, payload) => setPluginEnabled(payload));

  ipcMain.handle('plugins:uninstall', async (_e, payload) => uninstallPlugin(payload));

  // plugins:abort — send SIGKILL to a stuck install and release the inFlight
  // lock immediately, analogous to pty:kill. UI wiring is a follow-up PRD.
  ipcMain.handle('plugins:abort', async (_e, payload) => abortInstall(payload));
}

/** plugins:abort body (also the plugin.abort agent op). @param {any} payload */
function abortInstall(payload) {
  const parsed = schemas.pluginsAbort.safeParse(payload);
  if (!parsed.success) {
    return { ok: false, error: 'invalid slug' };
  }
  const { slug } = parsed.data;
  const proc = inFlight.get(slug);
  if (!proc) return { ok: false, error: 'no install in progress for slug' };
  try { proc.kill('SIGKILL'); } catch { /* */ }
  inFlight.delete(slug);
  return { ok: true };
}

module.exports = {
  registerPluginInstallHandlers, abortInstall, attachWindow, install, update, bundledMarketplaceDir,
  listInstalled, isInstalled, setEnabled, uninstall, installPlugin, setPluginEnabled, uninstallPlugin,
};
