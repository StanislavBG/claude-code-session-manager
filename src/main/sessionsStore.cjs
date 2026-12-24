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

const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { ipcMain } = require('electron');
const config = require('./config.cjs');
const { isProjectRoot } = require('./lib/projectRootBound.cjs');
const { projectRootOf } = require('./lib/activeSessions.cjs');

/**
 * Register every persisted tab's cwd as a config.cjs allowed root. Main learns
 * a tab's cwd here (tabs.json load + every renderer sessions:save), before any
 * pty spawn — a chat-only or not-yet-spawned tab otherwise left its project's
 * ops root (e.g. ui-prefs/prefs.json) outside validatePath's boundary. The root
 * comes only from the tab list, never from a requested write path.
 * A tab opened at a repo subfolder or a linked worktree keeps its ops root at
 * the project root above it, so that root is registered too (same bound check).
 */
function registerTabRoots(tabs) {
  if (!Array.isArray(tabs)) return;
  for (const t of tabs) {
    const cwd = t && typeof t.cwd === 'string' ? t.cwd : '';
    const r = isProjectRoot(cwd);
    if (r.ok && r.realPath) config.addAllowedRoot(r.realPath);
    const root = projectRootOf(cwd);
    if (root === cwd) continue;
    const pr = isProjectRoot(root);
    if (pr.ok && pr.realPath) config.addAllowedRoot(pr.realPath);
  }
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
