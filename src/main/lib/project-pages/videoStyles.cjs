'use strict';

/**
 * videoStyles.cjs — the saved video styles store ("Save this look as a style"):
 * session-manager-operations/project-pages/videos/_styles/<id>.json (namespace
 * 'project-pages', owner 'project-home' in lib/opsOwnership.cjs).
 *
 * A SavedStyle = { id, name, base, referenceEntryId, createdAt }: a name, a base
 * built-in style and the finished video entry it was saved from.
 * Plain Node: no Electron import. Paths come from opsPath; every write goes
 * through assertOpsWrite + util/atomicFs.cjs.
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { opsPath, assertOpsWrite } = require('../opsOwnership.cjs');
const { writeJsonAtomic, readJsonOr } = require('../util/atomicFs.cjs');
const { kebabCase } = require('../util/kebabCase.cjs');
const { ENTRY_ID_RE } = require('../../ipcSchemas.cjs');

const WRITER = 'project-home';
const NAME_MAX = 60;
const MAX_STYLES = 50;
const BASES = Object.freeze(['Professional', 'Fun', 'Animated whiteboard', 'Kinetic typography']);

/**
 * @typedef {{ id: string, name: string, base: string, referenceEntryId: string, createdAt: string }} SavedStyle
 */

function stylesDir(cwd) {
  return opsPath(cwd, 'project-pages', 'videos', '_styles');
}

function validId(id) {
  return typeof id === 'string' && ENTRY_ID_RE.test(id);
}

/** @param {any} s @returns {s is SavedStyle} */
function isStyle(s) {
  return !!s && typeof s === 'object' && validId(s.id) && typeof s.name === 'string'
    && BASES.includes(s.base) && validId(s.referenceEntryId) && typeof s.createdAt === 'string';
}

/** @returns {Promise<SavedStyle[]>} newest first; unreadable/malformed files skipped. */
async function listStyles(cwd) {
  const dir = stylesDir(cwd);
  let names;
  try { names = await fsp.readdir(dir); } catch { return []; }
  const out = [];
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    const s = await readJsonOr(path.join(dir, n), null).catch(() => null);
    if (isStyle(s) && `${s.id}.json` === n) {
      out.push({ id: s.id, name: s.name, base: s.base, referenceEntryId: s.referenceEntryId, createdAt: s.createdAt });
    }
  }
  out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  return out;
}

let lastStampMs = 0;
function nowIso() {
  let ms = Date.now();
  if (ms <= lastStampMs) ms = lastStampMs + 1;
  lastStampMs = ms;
  return new Date(ms).toISOString();
}

/** Per-cwd promise chain: count check + write (and delete) run one at a time per project. */
const chains = new Map();
function withCwdLock(cwd, fn) {
  const key = path.resolve(cwd);
  const prev = chains.get(key) || Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(() => {}, () => {});
  chains.set(key, tail);
  tail.then(() => { if (chains.get(key) === tail) chains.delete(key); });
  return run;
}

function saveStyle(cwd, input) {
  return withCwdLock(cwd, () => saveStyleLocked(cwd, input));
}

function deleteStyle(cwd, id) {
  return withCwdLock(cwd, () => deleteStyleLocked(cwd, id));
}

async function saveStyleLocked(cwd, input) {
  const { name, base, referenceEntryId } = input || {};
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!trimmed) return { ok: false, error: 'name is required' };
  if (trimmed.length > NAME_MAX) return { ok: false, error: `name must be at most ${NAME_MAX} characters` };
  if (!BASES.includes(base)) return { ok: false, error: `base must be one of: ${BASES.join(', ')}` };
  if (!validId(referenceEntryId)) return { ok: false, error: 'invalid referenceEntryId' };
  if (!fs.existsSync(opsPath(cwd, 'project-pages', 'videos', referenceEntryId, 'meta.json'))) {
    return { ok: false, error: `no video entry ${referenceEntryId}` };
  }
  if ((await listStyles(cwd)).length >= MAX_STYLES) {
    return { ok: false, error: `at most ${MAX_STYLES} saved styles` };
  }
  const suffix = crypto.randomBytes(3).toString('hex');
  const slug = kebabCase(trimmed, { maxLen: 64 - suffix.length - 1, fallback: 'style' }).replace(/-+$/, '') || 'style';
  const id = `${slug}-${suffix}`;
  const style = { id, name: trimmed, base, referenceEntryId, createdAt: nowIso() };
  const abs = path.join(stylesDir(cwd), `${id}.json`);
  assertOpsWrite(abs, WRITER);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  await writeJsonAtomic(abs, style);
  return { ok: true, style };
}

async function deleteStyleLocked(cwd, id) {
  if (!validId(id)) return { ok: false, error: 'invalid id' };
  const abs = path.join(stylesDir(cwd), `${id}.json`);
  assertOpsWrite(abs, WRITER);
  try { await fsp.unlink(abs); } catch { return { ok: false, error: `no saved style ${id}` }; }
  return { ok: true };
}

module.exports = { listStyles, saveStyle, deleteStyle, BASES, MAX_STYLES, NAME_MAX, _withCwdLock: withCwdLock };
