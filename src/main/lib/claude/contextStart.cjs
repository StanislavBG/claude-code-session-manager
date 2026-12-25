// @ts-check
'use strict';

/**
 * contextStart.cjs — measured size of an agent's context at the start of a
 * session: the token count of the first main-chain model reply of the newest
 * session of one agent in one project. Measured from a transcript, never
 * estimated. Never throws. File reads are asynchronous and one at a time: this
 * runs in the Electron main process, where a synchronous scan freezes the app.
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { parseJsonLines } = require('./effectiveModelInfo.cjs');
const { resolveEpicTranscriptPath } = require('../epic/epicTranscriptPath.cjs');

const MAX_SESSIONS = 20;
const MAX_ARCHIVE_FILES = 200;
const MAX_HEAD_BYTES = 4 * 1024 * 1024;

/**
 * @typedef {{ tokens: number, measuredAt: string|null, claudeSessionId: string, model: string|null }} ContextStart
 * @typedef {{ claudeSessionId?: string, agentType?: string|null, agentCli?: string|null, createdAt?: string }} SessionLike
 */

/**
 * @param {SessionLike|null|undefined} s
 * @param {string|null} agentType
 * @returns {boolean}
 */
function matches(s, agentType) {
  if (!s || typeof s !== 'object' || typeof s.claudeSessionId !== 'string' || !s.claudeSessionId) return false;
  if (s.agentCli) return false;
  return agentType ? s.agentType === agentType : !s.agentType;
}

/** @param {unknown} n */
function num(n) {
  return typeof n === 'number' && Number.isFinite(n) ? n : 0;
}

/**
 * @param {string} text
 * @returns {{ tokens: number, measuredAt: string|null, model: string|null }|null}
 */
function firstReplyUsage(text) {
  for (const e of parseJsonLines(text)) {
    if (!e || e.type !== 'assistant' || e.isSidechain === true) continue;
    const m = e.message;
    if (!m || !m.usage || typeof m.usage !== 'object' || m.model === '<synthetic>') continue;
    const u = m.usage;
    return {
      tokens: num(u.input_tokens) + num(u.cache_creation_input_tokens) + num(u.cache_read_input_tokens),
      measuredAt: typeof e.timestamp === 'string' ? e.timestamp : null,
      model: typeof m.model === 'string' ? m.model : null,
    };
  }
  return null;
}

/**
 * First `maxBytes` of a file; null on any read failure.
 * @param {string} filePath
 * @param {number} maxBytes
 * @returns {Promise<string|null>}
 */
async function readHeadAsync(filePath, maxBytes) {
  try {
    const handle = await fs.promises.open(filePath, 'r');
    try {
      const { size } = await handle.stat();
      const buffer = Buffer.alloc(Math.min(maxBytes, size));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return buffer.toString('utf8', 0, bytesRead);
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

/**
 * @param {string} cwd
 * @param {string|null} agentType
 * @param {Record<string, any>} deps
 * @returns {Promise<SessionLike[]>}
 */
async function collectSessions(cwd, agentType, deps) {
  /** @type {Map<string, SessionLike>} */
  const byId = new Map();
  try {
    const readActiveIndex = deps.readActiveIndex || require('../epic/epicMint.cjs').readActiveIndex;
    const { sessions } = readActiveIndex(cwd);
    for (const s of Object.values(sessions || {})) {
      if (matches(/** @type {SessionLike} */ (s), agentType)) byId.set(/** @type {SessionLike} */ (s).claudeSessionId || '', /** @type {SessionLike} */ (s));
    }
  } catch {
    // no active index
  }
  try {
    const opsPath = deps.opsPath || require('../opsOwnership.cjs').opsPath;
    const dir = opsPath(cwd, 'prompt-sessions');
    const files = [];
    for (const name of await fs.promises.readdir(dir)) {
      if (!name.endsWith('.json') || name === 'active-index.json') continue;
      try {
        files.push({ file: path.join(dir, name), mtimeMs: (await fs.promises.stat(path.join(dir, name))).mtimeMs });
      } catch {
        // vanished
      }
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    let read = 0;
    let found = 0;
    for (const f of files) {
      if (found >= MAX_SESSIONS || read >= MAX_ARCHIVE_FILES) break;
      read++;
      try {
        const s = JSON.parse(await fs.promises.readFile(f.file, 'utf8'))?.session;
        if (matches(s, agentType)) {
          found++;
          if (!byId.has(s.claudeSessionId)) byId.set(s.claudeSessionId, s);
        }
      } catch {
        // malformed archive — skipped
      }
    }
  } catch {
    // no archive folder
  }
  const t = (/** @type {SessionLike} */ s) => Date.parse(s.createdAt || '') || 0;
  return [...byId.values()].sort((a, b) => t(b) - t(a)).slice(0, MAX_SESSIONS);
}

/**
 * @param {{ cwd?: string, agentType?: string|null, deps?: Record<string, any> }} [opts]
 * @returns {Promise<ContextStart|null>}
 */
async function readContextStart({ cwd, agentType = null, deps = {} } = {}) {
  try {
    if (!cwd || typeof cwd !== 'string') return null;
    const { projectRootOf } = deps.activeSessions || require('../activeSessions.cjs');
    const root = projectRootOf(path.resolve(cwd));
    const homeDir = deps.homeDir || os.homedir();
    for (const s of await collectSessions(root, agentType || null, deps)) {
      try {
        const id = s.claudeSessionId || '';
        const filePath = resolveEpicTranscriptPath({ cwd: root, claudeSessionId: id, session: s, deps: { homeDir } }).path;
        if (!filePath) continue;
        const head = await readHeadAsync(filePath, MAX_HEAD_BYTES);
        if (!head) continue;
        const r = firstReplyUsage(head);
        if (r) return { tokens: r.tokens, measuredAt: r.measuredAt, claudeSessionId: id, model: r.model };
      } catch {
        // next session
      }
    }
    return null;
  } catch {
    return null;
  }
}

module.exports = { readContextStart };
