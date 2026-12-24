// @ts-check
/**
 * artifactAdminRoutes.cjs — loopback admin HTTP routes in front of the per-project
 * Artifacts store (artifactStore.cjs, the ONE writer of `artifacts/`). The artifact
 * MCP tool and other local callers reach the store only through here:
 *   POST /admin/artifacts/publish { path, title?, kind?, cwd?, originClaudeSessionId?, sourcePromptId? }
 *        -> { ok, storedPath, revealPath, entry }
 *   GET  /admin/artifacts?cwd=                                   -> { ok, projectRoot, artifacts }
 *
 * The bearer-token check is the transport's (localAdminHttp.cjs handleRequest), shared
 * by every admin route. The calling project + Epic come from resolveProjectContext
 * (projectRootResolve.cjs), so a caller inside an Epic worktree, or one that only knows
 * its claude session id, still lands on the main project and its Epic. A relative
 * `path` resolves against the folder the Epic's session works in (worktreeSpawnDir:
 * `<worktree>/<subfolder>` for a subfolder project), then the worktree top; with no
 * worktree, against the project root.
 * Allowed source roots: project root, the Epic worktree, the artifact staging base,
 * os.tmpdir().
 *
 * Refusals are 4xx `{ ok:false, error, message }` where `error` names the reason:
 * bad_request, no_project, no_epic, not_found, outside_root, not_a_file, too_large,
 * refused. Deliberately NO route that mints an Epic (SINGLE-CREATOR LAW, epicMint.cjs).
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readBody, sendJson } = require('../feedback-remote/localAdminHttp.cjs');
const { worktreeSpawnDir } = require('./epicSpawnCwd.cjs');

const MAX_PATH = 4096;
const MAX_TITLE = 500;
const MAX_ID = 200;

class RouteError extends Error {
  /** @param {number} status @param {string} code @param {string} message */
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** @param {string} message */
const bad = (message) => new RouteError(400, 'bad_request', message);

/** @param {any} req @returns {Promise<Record<string, unknown>>} */
async function readJsonBody(req) {
  let raw;
  try {
    raw = await readBody(req);
  } catch (/** @type {any} */ e) {
    throw bad(`request body rejected: ${e?.message ?? 'unreadable'}`);
  }
  /** @type {any} */
  let body;
  try {
    body = raw ? JSON.parse(raw) : {};
  } catch {
    throw bad('invalid JSON body');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('body must be a JSON object');
  return body;
}

/** @param {unknown} v @param {string} name @param {number} max @returns {string | undefined} */
function optString(v, name, max) {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' || v.length > max) throw bad(`${name} must be a string of at most ${max} characters`);
  return v;
}

/** @param {unknown} v @returns {string | undefined} */
function optAbsCwd(v) {
  const s = optString(v, 'cwd', MAX_PATH);
  if (s !== undefined && !path.isAbsolute(s)) throw bad('cwd must be an absolute path');
  return s;
}

/**
 * Map an artifactStore refusal string to a status + reason code.
 * @param {string} error
 * @returns {RouteError}
 */
function storeRefusal(error) {
  const msg = String(error || 'publish refused');
  if (/outside every allowed root|already inside the artifacts store/.test(msg)) return new RouteError(400, 'outside_root', msg);
  if (/not a regular file|is a symlink/.test(msg)) return new RouteError(400, 'not_a_file', msg);
  if (/oversize/.test(msg)) return new RouteError(413, 'too_large', msg);
  if (/source unreadable|source unresolvable/.test(msg)) {
    return /ENOENT/.test(msg) ? new RouteError(404, 'not_found', msg) : new RouteError(400, 'not_a_file', msg);
  }
  if (/kind must be|absolute path|unsafe epicId|exactly one of/.test(msg)) return new RouteError(400, 'bad_request', msg);
  if (/copy failed|ledger write failed|publish failed/.test(msg)) return new RouteError(500, 'internal', msg);
  return new RouteError(400, 'refused', msg);
}

/** The artifact staging base (<worktreeBase>/artifact-staging), or null when unresolvable. */
function defaultStagingBase() {
  try {
    const { worktreeBase } = require('../scheduler/schedulerPaths.cjs');
    return path.join(worktreeBase(), 'artifact-staging');
  } catch {
    return null;
  }
}

/**
 * The Epic's own worktree record from its PromptSession, or null without an absolute `dir`.
 * @param {(cwd: string) => { sessions: Record<string, any> }} readActiveIndexFn
 * @param {string} projectCwd
 * @param {string} epicId
 * @returns {{ dir: string, subdir?: string } | null}
 */
function epicWorktree(readActiveIndexFn, projectCwd, epicId) {
  try {
    const { sessions } = readActiveIndexFn(projectCwd);
    const worktree = sessions && sessions[epicId] && sessions[epicId].worktree;
    return worktree && typeof worktree.dir === 'string' && path.isAbsolute(worktree.dir) ? worktree : null;
  } catch {
    return null;
  }
}

/** @param {string} p @returns {fs.Stats | null} */
function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

/**
 * Where a relative `path` points for a session in `worktree`: its session folder, or the same
 * path under the worktree top when only that one is a file. A symlink in the session folder is
 * kept, so the store refuses it instead of a different file being published. Found in neither
 * (or the top path would leave the worktree): the session-folder path, which the store reports.
 * @param {{ dir: string, subdir?: string }} worktree
 * @param {string} relPath
 * @returns {string}
 */
function resolveInWorktree(worktree, relPath) {
  const inSession = path.resolve(worktreeSpawnDir(worktree), relPath);
  const st = lstatOrNull(inSession);
  if (st && (st.isFile() || st.isSymbolicLink())) return inSession;
  const top = path.resolve(worktree.dir);
  const inTop = path.resolve(top, relPath);
  return inTop.startsWith(top + path.sep) && lstatOrNull(inTop)?.isFile() ? inTop : inSession;
}

/**
 * @param {(req: any, query: URLSearchParams) => Promise<Record<string, unknown>>} fn
 */
function route(fn) {
  return async (/** @type {any} */ req, /** @type {any} */ res, /** @type {URLSearchParams} */ query) => {
    try {
      sendJson(res, 200, await fn(req, query || new URLSearchParams()));
    } catch (e) {
      if (e instanceof RouteError) {
        sendJson(res, e.status, { ok: false, error: e.code, message: e.message });
        return;
      }
      sendJson(res, 500, { ok: false, error: 'internal', message: e instanceof Error ? e.message : 'request failed' });
    }
  };
}

/**
 * @typedef {{
 *   store?: { publishArtifact: Function, listArtifacts: Function },
 *   resolveProjectContext?: Function,
 *   readActiveIndex?: (cwd: string) => { sessions: Record<string, any> },
 *   stagingBase?: () => string | null,
 *   tmpdir?: () => string,
 *   postArtifactReadyNotice?: Function,
 * }} ArtifactRouteDeps
 */

/**
 * @param {any} adminHttp
 * @param {ArtifactRouteDeps} [deps] test seams
 */
function registerAdminRoute(adminHttp, deps = {}) {
  const store = () => deps.store || require('./artifactStore.cjs');
  const resolveCtx = (/** @type {any} */ args) => (
    deps.resolveProjectContext || require('../projectRootResolve.cjs').resolveProjectContext
  )(args);
  const readIndex = (/** @type {string} */ cwd) => (deps.readActiveIndex || require('./epicMint.cjs').readActiveIndex)(cwd);
  const stagingBase = deps.stagingBase || defaultStagingBase;
  const tmpdir = deps.tmpdir || os.tmpdir;
  const postNotice = deps.postArtifactReadyNotice || require('./artifactNotice.cjs').postArtifactReadyNotice;

  adminHttp.registerRoute('POST', '/admin/artifacts/publish', route(async (req) => {
    const b = await readJsonBody(req);
    const rawPath = optString(b.path, 'path', MAX_PATH);
    if (!rawPath) throw bad('path is required');
    const title = optString(b.title, 'title', MAX_TITLE);
    const kind = optString(b.kind, 'kind', 20);
    const cwd = optAbsCwd(b.cwd);
    const originClaudeSessionId = optString(b.originClaudeSessionId, 'originClaudeSessionId', MAX_ID);
    const sourcePromptId = optString(b.sourcePromptId, 'sourcePromptId', MAX_ID);

    const ctx = resolveCtx({ cwd, originClaudeSessionId, epicId: sourcePromptId }) || {};
    const projectRoot = typeof ctx.cwd === 'string' && ctx.cwd ? ctx.cwd : null;
    if (!projectRoot) throw new RouteError(400, 'no_project', 'could not resolve the calling project: give cwd, originClaudeSessionId or sourcePromptId');
    const epicId = typeof ctx.epicId === 'string' && ctx.epicId ? ctx.epicId : null;
    if (!epicId) throw new RouteError(400, 'no_epic', 'no Epic resolved for this caller: give originClaudeSessionId or sourcePromptId of an Epic in this project');

    const worktree = epicWorktree(readIndex, ctx.epicCwd || projectRoot, epicId);
    const srcPath = worktree && !path.isAbsolute(rawPath)
      ? resolveInWorktree(worktree, rawPath)
      : path.resolve(projectRoot, rawPath);
    const allowedRoots = [projectRoot, worktree && worktree.dir, stagingBase(), tmpdir()]
      .filter((r) => typeof r === 'string' && path.isAbsolute(r));

    const result = await store().publishArtifact({
      projectRoot,
      epicId,
      srcPath,
      title,
      kind,
      producer: { epicId, sessionId: originClaudeSessionId || null },
      allowedRoots,
    });
    if (!result || !result.ok) throw storeRefusal(result && result.error);
    // One 'artifact-ready' notice per publish call, in the owning Epic's chat (never throws).
    await postNotice({ cwd: projectRoot, epicId, entries: [{ storedPath: result.storedPath, entry: result.entry }] });
    const revealPath = path.relative(projectRoot, result.storedPath).split(path.sep).join('/');
    return { ok: true, storedPath: result.storedPath, revealPath, entry: result.entry };
  }));

  adminHttp.registerRoute('GET', '/admin/artifacts', route(async (_req, q) => {
    const cwd = optAbsCwd(q.get('cwd'));
    if (!cwd) throw bad('cwd is required (absolute path)');
    const ctx = resolveCtx({ cwd }) || {};
    const projectRoot = typeof ctx.cwd === 'string' && ctx.cwd ? ctx.cwd : null;
    if (!projectRoot) throw new RouteError(400, 'no_project', `could not resolve a project for ${cwd}`);
    return { ok: true, projectRoot, artifacts: store().listArtifacts(projectRoot) };
  }));
}

module.exports = { registerAdminRoute };
