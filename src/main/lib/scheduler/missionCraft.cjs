'use strict';

/**
 * missionCraft.cjs — loads craft notes: short markdown files of know-how for one
 * kind of work, named by a mission brief (`craft`) and given to its maker.
 *
 * Shipped notes live in `src/seed/craft/<id>.md`, project notes in
 * `<cwd>/.claude/craft/<id>.md`; a shipped note wins. `cwd` is the project
 * folder, never a job worktree: `.claude/` is often gitignored.
 *
 * SECURITY: `CRAFT_ID_RE` gates the id before any path is built, and project
 * notes are read only through `validatePath`.
 *
 * Sync fs on purpose: missionLibrary.cjs must stay synchronous. Never throws.
 */

const fs = require('node:fs');
const path = require('node:path');
const configMgr = require('../../config.cjs');
const { CRAFT_ID_RE } = require('./missionBrief.cjs');

const CRAFT_NOTE_MAX = 8000;
const CUT_MARK = `\n[... note cut at ${CRAFT_NOTE_MAX} characters ...]`;
const SHIPPED_DIR = path.join(__dirname, '..', '..', '..', 'seed', 'craft');
// A prompt holding one of these is refused at spawn, which would cost the round.
const CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f]/g;

/**
 * @typedef {{ shippedDir?: string, validatePath?: (p: string) => string }} CraftDeps
 * @typedef {{ id: string, text: string, source: 'shipped'|'project' }} CraftNote
 * @typedef {{ id: string, error: string }} CraftMiss
 */

/** @param {unknown} id @returns {id is string} */
const isCraftId = (id) => typeof id === 'string' && CRAFT_ID_RE.test(id);

/** The project's notes folder. @param {string} cwd */
const projectDir = (cwd) => path.join(cwd, '.claude', 'craft');

/** @param {string} raw */
function clean(raw) {
  const text = raw.replace(CONTROL_RE, '').trim();
  if (text.length <= CRAFT_NOTE_MAX) return text;
  return text.slice(0, CRAFT_NOTE_MAX - CUT_MARK.length).replace(/[\uD800-\uDBFF]$/, '') + CUT_MARK;
}

/** @param {() => string} getFile @returns {{ text: string } | { error: string }} */
function read(getFile) {
  try {
    const file = getFile();
    // Not a plain read: opening a named pipe would hang the app.
    if (!fs.statSync(file).isFile()) return { error: 'not a file' };
    const text = clean(fs.readFileSync(file, 'utf8'));
    return text ? { text } : { error: 'the file is empty' };
  } catch (e) {
    return { error: e?.code === 'ENOENT' ? 'not found' : 'could not be read' };
  }
}

/**
 * One note, or why there is none.
 * @param {unknown} id @param {{ cwd?: string|null }} [opts] @param {CraftDeps} [deps]
 * @returns {CraftNote | CraftMiss}
 */
function loadCraftNote(id, { cwd } = {}, deps = {}) {
  if (!isCraftId(id)) return { id: String(id), error: 'not a valid id' };
  const shipped = read(() => path.join(deps.shippedDir || SHIPPED_DIR, `${id}.md`));
  if ('text' in shipped) return { id, text: shipped.text, source: 'shipped' };
  if (!cwd) return { id, error: shipped.error };
  const validatePath = deps.validatePath || configMgr.validatePath;
  const own = read(() => validatePath(path.join(projectDir(cwd), `${id}.md`)));
  return 'text' in own ? { id, text: own.text, source: 'project' } : { id, error: own.error };
}

/**
 * Every note a brief names, in its order.
 * @param {unknown} ids @param {{ cwd?: string|null }} [opts] @param {CraftDeps} [deps]
 * @returns {Array<CraftNote | CraftMiss>}
 */
function loadCraftNotes(ids, opts = {}, deps = {}) {
  return (Array.isArray(ids) ? ids : []).map((id) => loadCraftNote(id, opts, deps));
}

/**
 * Sorted ids of the shipped and project notes that load.
 * @param {{ cwd?: string|null }} [opts] @param {CraftDeps} [deps] @returns {string[]}
 */
function listCraftNotes({ cwd } = {}, deps = {}) {
  const validatePath = deps.validatePath || configMgr.validatePath;
  const idsIn = (/** @type {() => string} */ getDir) => {
    try {
      return fs.readdirSync(getDir()).filter((n) => n.endsWith('.md')).map((n) => n.slice(0, -'.md'.length));
    } catch {
      return [];
    }
  };
  const names = idsIn(() => deps.shippedDir || SHIPPED_DIR);
  if (cwd) names.push(...idsIn(() => validatePath(projectDir(cwd))));
  return [...new Set(names)].filter((id) => 'text' in loadCraftNote(id, { cwd }, deps)).sort();
}

module.exports = { loadCraftNote, loadCraftNotes, listCraftNotes, CRAFT_NOTE_MAX };
