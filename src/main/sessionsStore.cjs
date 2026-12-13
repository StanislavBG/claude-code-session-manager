/**
 * SessionsStore — persists the renderer's tab list to disk so the app can
 * restore tabs + resume claude sessions after an electron restart.
 *
 * Storage: ~/.claude/session-manager/tabs.json
 * Shape: { tabs: PersistedTab[], activeTabId: string | null, savedAt: number }
 *
 * Only serializable, durable fields are persisted: id, sessionId, cwd,
 * label, presetId. Runtime-only fields (pid, status, startupCommand,
 * exitCode) are recomputed on boot.
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { ipcMain } = require('electron');
const config = require('./config.cjs');

/**
 * Register every persisted tab's cwd as a config.cjs allowed root. Main learns
 * a tab's cwd here (tabs.json load + every renderer sessions:save), before any
 * pty spawn — a chat-only or not-yet-spawned tab otherwise left its project's
 * ops root (e.g. ui-prefs/prefs.json) outside validatePath's boundary. The root
 * comes only from the tab list, never from a requested write path.
 */
function registerTabRoots(tabs) {
  if (!Array.isArray(tabs)) return;
  for (const t of tabs) {
    const cwd = t && typeof t.cwd === 'string' ? t.cwd : '';
    if (!cwd || !path.isAbsolute(cwd)) continue;
    let real;
    try { real = fs.realpathSync(cwd); } catch { continue; }
    if (!isProjectRoot(real)) { warnRefused(cwd); continue; }
    config.addAllowedRoot(real);
  }
}

const refusedWarned = new Set();
function warnRefused(cwd) {
  if (refusedWarned.has(cwd)) return;
  refusedWarned.add(cwd);
  console.warn(`[sessionsStore] refusing tab cwd as allowed root: ${cwd}`);
}

/**
 * Lower bound for a tab root: never a filesystem root, HOME, or a HOME
 * ancestor. Inside HOME any dir counts (matches pty.cjs checkInsideHomeOrRoots);
 * outside HOME only a dir that itself holds `.git` or `session-manager-operations`.
 */
function isProjectRoot(real) {
  if (path.parse(real).root === real) return false;
  let home;
  try { home = fs.realpathSync(os.homedir()); } catch { home = path.resolve(os.homedir()); }
  if (real === home) return false;
  const up = path.relative(real, home);
  if (!up.startsWith('..') && !path.isAbsolute(up)) return false;
  const down = path.relative(home, real);
  if (down && !down.startsWith('..') && !path.isAbsolute(down)) return true;
  return fs.existsSync(path.join(real, '.git')) || fs.existsSync(path.join(real, 'session-manager-operations'));
}

let migrated = false;
function storePath() {
  const p = path.join(os.homedir(), '.claude', 'session-manager', 'tabs.json');
  if (!migrated) {
    migrated = true;
    config.migrateLegacyHomeFile(path.join(os.homedir(), '.config', 'session-manager', 'tabs.json'), p);
  }
  return p;
}

async function load() {
  const p = storePath();
  try {
    const raw = await fsp.readFile(p, 'utf8');
    const data = JSON.parse(raw);
    if (!data || !Array.isArray(data.tabs)) return { tabs: [], activeTabId: null, freshStart: false };
    registerTabRoots(data.tabs);
    return {
      tabs: data.tabs,
      activeTabId: typeof data.activeTabId === 'string' ? data.activeTabId : null,
      freshStart: !!data.freshStart,
    };
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn('[sessionsStore] load failed:', e.message);
    return { tabs: [], activeTabId: null, freshStart: false };
  }
}

async function save({ tabs, activeTabId, freshStart }) {
  registerTabRoots(tabs);
  const payload = { tabs, activeTabId, savedAt: Date.now() };
  if (freshStart) payload.freshStart = true;
  await config.writeJson(storePath(), payload);
  return { ok: true };
}

function registerSessionsHandlers() {
  const { schemas: s, validated: v } = require('./ipcSchemas.cjs');
  ipcMain.handle('sessions:load', () => load());
  ipcMain.handle('sessions:save', v(s.sessionsPayload, (payload) => save(payload)));
}

/** Rewrite persisted tabs with fresh session IDs so next boot starts new sessions. */
async function markFreshRestart() {
  const { tabs, activeTabId } = await load();
  if (tabs.length === 0) return;
  const crypto = require('node:crypto');
  const freshTabs = tabs.map((t) => ({
    ...t,
    sessionId: crypto.randomUUID(),
  }));
  await save({ tabs: freshTabs, activeTabId, freshStart: true });
}

module.exports = { registerSessionsHandlers, load, save, storePath, markFreshRestart, registerTabRoots };
