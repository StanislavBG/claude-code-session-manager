'use strict';

/**
 * missionLibrary.cjs — loads a mission: a markdown file with the instructions,
 * tools and servers for one kind of work, run by the one agent, `sm`.
 *
 * RULES
 *   - A mission never sets a model or an effort. Both always come from sm: the
 *     installed `<globalDir>/sm.md` when it sets a real value (not empty, not
 *     `inherit`), else the bundled `src/seed/agents/sm.md`. Such a line inside
 *     a mission file is ignored.
 *   - Shipped missions live in `src/seed/missions/<id>.md`, project missions in
 *     `<cwd>/.claude/missions/<id>.md`. A missing folder means no missions.
 *   - A `craft:` line names craft notes; agentModelResolve.cjs adds them to the
 *     prompt when a job starts.
 *   - The ids `sm` and `claude` are reserved: they never name a mission.
 *   - A caller that injects `globalDir` without `missionsDir` sees no shipped
 *     missions (same rule as agentLibrary.cjs `installBundledOnMiss`).
 *   - An invalid id, an absent file or an unclosed `---` fence is null. Never
 *     throws.
 *
 * SECURITY: `MISSION_ID_RE` gates the id before any path is built, and files
 * outside the app package (project missions, the installed sm) are read only
 * through `validatePath`.
 *
 * Sync fs on purpose: `readPersonaModel` must stay synchronous. Never require
 * personaResolve.cjs or epicMint.cjs here: that would be a require cycle.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { splitFrontmatter } = require('../prd/prdFrontmatter.cjs');
const configMgr = require('../../config.cjs');
const { loadoutState } = require('./personaLoadout.cjs');

const MISSION_ID_RE = /^[a-z][a-z0-9-]*$/;
const RESERVED_MISSION_IDS = Object.freeze(['sm', 'claude']);

/** Missions the app no longer ships, and what to use instead. */
const RETIRED_MISSIONS = new Map([
  ['blender-artist', 'the app no longer ships this mission. Use a mission loop with the craft notes game-3d-assets, or forma-artist for the Forma tools'],
]);

/** What to use instead of a mission the app no longer ships, else null. @param {string} id */
const retiredMissionHint = (id) => RETIRED_MISSIONS.get(id) || null;

const SEED_DIR = path.join(__dirname, '..', '..', '..', 'seed');
const BUNDLED_SM = path.join(SEED_DIR, 'agents', 'sm.md');

/**
 * @typedef {{ missionsDir?: string, globalDir?: string, validatePath?: (p: string) => string }} MissionDeps
 * @typedef {{ fm: Record<string,string>, body: string, text: string, path: string,
 *   source: 'mission'|'project-mission', loadout: 'undecided'|'bare'|'equipped'|'unbound',
 *   shadowedProjectPath: null }} Mission
 */

/** Absolute path to the missions shipped with the app. */
function shippedMissionsDir() {
  return path.join(SEED_DIR, 'missions');
}

/** @param {unknown} id @returns {id is string} */
function isMissionId(id) {
  return typeof id === 'string' && MISSION_ID_RE.test(id) && !RESERVED_MISSION_IDS.includes(id);
}

/** The shipped folder this caller may see, or null. @param {MissionDeps} deps */
function visibleMissionsDir(deps) {
  if (deps.missionsDir) return deps.missionsDir;
  return deps.globalDir ? null : shippedMissionsDir();
}

/** Frontmatter of an sm.md, or {} when it cannot be read. @param {() => string} getPath */
function readSmFm(getPath) {
  try {
    return splitFrontmatter(fs.readFileSync(getPath(), 'utf8')).fm;
  } catch {
    return {};
  }
}

/** @param {unknown} v @returns {string|null} */
function realValue(v) {
  const s = typeof v === 'string' ? v.trim() : '';
  return s && s !== 'inherit' ? s : null;
}

/** sm's model and effort, each decided on its own. @param {MissionDeps} deps */
function smModelAndEffort(deps) {
  const validatePath = deps.validatePath || configMgr.validatePath;
  const globalDir = deps.globalDir || path.join(os.homedir(), '.claude', 'agents');
  const installed = readSmFm(() => validatePath(path.join(globalDir, 'sm.md')));
  const bundled = readSmFm(() => BUNDLED_SM);
  /** @type {Record<string,string>} */
  const out = {};
  for (const key of ['model', 'effort']) {
    const v = realValue(installed[key]) || realValue(bundled[key]);
    if (v) out[key] = v;
  }
  return out;
}

/**
 * @param {string} file @param {Mission['source']} source @param {MissionDeps} deps
 * @returns {Mission|null} null when the frontmatter fence is unclosed; throws when unreadable
 */
function load(file, source, deps) {
  const text = fs.readFileSync(file, 'utf8');
  const { fm: raw, body, fmLineCount } = splitFrontmatter(text);
  if (fmLineCount === 0 && text.trimStart().startsWith('---')) return null;
  const { model: _model, effort: _effort, ...own } = raw;
  const fm = { ...own, ...smModelAndEffort(deps) };
  return { fm, body, text, path: file, source, loadout: loadoutState(fm), shadowedProjectPath: null };
}

/** @param {string} id @param {MissionDeps} [deps] @returns {Mission|null} */
function resolveShippedMission(id, deps = {}) {
  try {
    const dir = isMissionId(id) ? visibleMissionsDir(deps) : null;
    return dir ? load(path.join(dir, `${id}.md`), 'mission', deps) : null;
  } catch {
    return null;
  }
}

/** @param {string} cwd @param {string} id */
const projectMissionPath = (cwd, id) => path.join(cwd, '.claude', 'missions', `${id}.md`);

/** @param {string} cwd @param {string} id @param {MissionDeps} [deps] @returns {Mission|null} */
function resolveProjectMission(cwd, id, deps = {}) {
  try {
    if (!cwd || !isMissionId(id)) return null;
    const validatePath = deps.validatePath || configMgr.validatePath;
    return load(validatePath(projectMissionPath(cwd, id)), 'project-mission', deps);
  } catch {
    return null;
  }
}

/** Sorted ids of the shipped missions that resolve. @param {MissionDeps} [deps] @returns {string[]} */
function listShippedMissions(deps = {}) {
  try {
    const dir = visibleMissionsDir(deps);
    if (!dir) return [];
    return fs.readdirSync(dir)
      .filter((name) => name.endsWith('.md'))
      .map((name) => name.slice(0, -'.md'.length))
      .filter((id) => resolveShippedMission(id, deps) !== null)
      .sort();
  } catch {
    return [];
  }
}

/** @param {string} id @param {Mission} m */
function missionRow(id, m) {
  // Lazy: agentLibrary.cjs pulls in a large graph; the parsers live there only.
  const { parseTools, parseCapabilityList } = require('../../agentLibrary.cjs');
  const str = (/** @type {unknown} */ v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  return {
    id,
    title: str(m.fm.title) || str(m.fm.name),
    description: str(m.fm.description),
    tools: parseTools(m.fm.tools),
    mcpServers: parseCapabilityList(m.fm.mcpServers),
    packs: parseCapabilityList(m.fm.packs),
    loadout: m.loadout,
    source: m.source,
    path: m.path,
    body: m.body,
  };
}

/**
 * Every shipped mission, then the missions of one project; each group sorted by id.
 * A project mission sharing a shipped id is left out (the shipped one wins at run time).
 * Never throws.
 * @param {{ cwd?: string }} [opts] @param {MissionDeps} [deps]
 */
function listMissions({ cwd } = {}, deps = {}) {
  const rows = [];
  const shipped = listShippedMissions(deps);
  for (const id of shipped) {
    const m = resolveShippedMission(id, deps);
    if (m) rows.push(missionRow(id, m));
  }
  if (!cwd) return rows;
  let names = [];
  try {
    const validatePath = deps.validatePath || configMgr.validatePath;
    names = fs.readdirSync(validatePath(path.join(cwd, '.claude', 'missions')));
  } catch {
    return rows;
  }
  const ids = names
    .filter((n) => typeof n === 'string' && n.endsWith('.md'))
    .map((n) => n.slice(0, -'.md'.length))
    .filter((id) => isMissionId(id) && !shipped.includes(id))
    .sort();
  for (const id of ids) {
    const m = resolveProjectMission(cwd, id, deps);
    if (m) rows.push(missionRow(id, m));
  }
  return rows;
}

module.exports = {
  BUNDLED_SM,
  listMissions,
  MISSION_ID_RE,
  RESERVED_MISSION_IDS,
  retiredMissionHint,
  shippedMissionsDir,
  listShippedMissions,
  resolveShippedMission,
  resolveProjectMission,
  projectMissionPath,
};
