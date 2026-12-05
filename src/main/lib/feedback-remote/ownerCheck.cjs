'use strict';

/**
 * ownerCheck.cjs — deterministic pre-send check that the receiving project
 * really owns the change a cross-project proposal asks for.
 *
 * checkOwnership({ toCwd, fromCwd, where, title, ask }, deps?) resolves each
 * `where` entry to the git repo that holds it and refuses when:
 *   - the entry is the sender's own (verdict 'fix-at-home' — use /develop),
 *   - the entry lives in a third repo (verdict 'reroute', with suggestedCwd),
 *   - an open proposal from the same sender with the same title/ask already
 *     waits in the target (verdict 'duplicate', with existingEpicId).
 * Precedence: fix-at-home, reroute, duplicate. Never throws: an unexpected
 * error fails open (ok:true) and is listed in facts.errors.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { readActiveIndex } = require('../epic/epicMint.cjs');
const { resolveProjectContext } = require('../projectRootResolve.cjs');

const GIT_TIMEOUT_MS = 5000;

/**
 * Default git runner: execFile (no shell), 5 s timeout.
 * @param {string[]} args
 * @returns {Promise<{ stdout: string }>} rejects with { stderr, code, message }
 */
function defaultGit(args) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { timeout: GIT_TIMEOUT_MS, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = String(stderr || err.stderr || '');
        reject(err);
      } else {
        resolve({ stdout: String(stdout) });
      }
    });
  });
}

/** Default Epic lister: active-index rows with their event chains. */
function defaultListEpics(cwd) {
  const { sessions, events } = readActiveIndex(cwd);
  return Object.values(sessions)
    .filter(Boolean)
    .map((s) => ({ ...s, events: Array.isArray(events[s.id]) ? events[s.id] : [] }));
}

/** Strip a leading ~ and a trailing :line[:col]. */
function normalizeEntry(entry) {
  let e = String(entry).trim();
  if (e === '~') e = os.homedir();
  else if (e.startsWith('~/')) e = path.join(os.homedir(), e.slice(2));
  e = e.replace(/:\d+(?::\d+)?$/, '');
  return e;
}

/** Realpath of the nearest existing ancestor joined with the missing tail. */
function realish(p) {
  let cur = path.resolve(p);
  const tail = [];
  for (;;) {
    try {
      return { real: path.join(fs.realpathSync(cur), ...tail), exists: tail.length === 0, existing: fs.realpathSync(cur) };
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return { real: path.resolve(p), exists: false, existing: null };
      tail.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

function isInside(child, parent) {
  if (!child || !parent) return false;
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function norm(s) {
  return typeof s === 'string' ? s.toLowerCase().replace(/\s+/g, ' ').trim() : '';
}

/**
 * Owning repo of an existing path, normalized to the main checkout.
 * @returns {Promise<{ root: string|null, error?: string }>}
 */
async function repoRootOf(p, git, resolveCtx) {
  if (!p) return { root: null };
  let dir = p;
  try { if (!fs.statSync(p).isDirectory()) dir = path.dirname(p); } catch { /* use as-is */ }
  let out;
  try {
    out = await git(['-C', dir, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir']);
  } catch (err) {
    const msg = `${(err && err.stderr) || ''} ${(err && err.message) || ''}`;
    if (/not a git repository/i.test(msg)) return { root: null };
    return { root: null, error: `git failed for ${dir}: ${String((err && (err.code || err.message)) || err).slice(0, 200)}` };
  }
  const lines = String(out && out.stdout != null ? out.stdout : out).split('\n').map((l) => l.trim()).filter(Boolean);
  let root = lines[0] || null;
  if (!root) return { root: null };
  // A linked worktree's common dir is <main>/.git — map back to the main checkout.
  const common = lines[1];
  if (common && path.basename(common) === '.git') root = path.dirname(common);
  try {
    const ctx = resolveCtx({ cwd: root });
    if (ctx && typeof ctx.cwd === 'string' && ctx.cwd) root = ctx.cwd;
  } catch { /* keep the git answer */ }
  try { root = fs.realpathSync(root); } catch { /* keep */ }
  return { root };
}

function sentBack(events) {
  return (Array.isArray(events) ? events : []).some((ev) => ev && (
    (ev.notice === 'owner-comment' && ev.ownerComment && ev.ownerComment.mode === 'send-back')
    || ev.notice === 'cross-project-reply-sent'));
}

/**
 * @param {{ toCwd: string, fromCwd: string, where?: string[], title?: string, ask?: string }} input
 * @param {{ git?: Function, listEpics?: Function, resolveProjectContext?: Function }} [deps]
 * @returns {Promise<{ ok: true, facts: object } | { ok: false, verdict: 'fix-at-home'|'reroute'|'duplicate', reason: string, suggestedCwd?: string, existingEpicId?: string }>}
 */
async function checkOwnership(input, deps = {}) {
  const facts = { where: [], unowned: [], errors: [] };
  try {
    const git = deps.git || defaultGit;
    const listEpics = deps.listEpics || defaultListEpics;
    const resolveCtx = deps.resolveProjectContext || resolveProjectContext;
    const { toCwd, fromCwd, title, ask } = input || {};
    const where = Array.isArray(input && input.where) ? input.where : [];

    const toReal = realish(toCwd).real;
    const fromReal = fromCwd ? realish(fromCwd).real : null;
    const fromUnderTo = fromReal && toReal !== fromReal && isInside(fromReal, toReal);

    let toRoot = null;
    let fromRoot = null;
    if (where.length) {
      const t = await repoRootOf(toReal, git, resolveCtx);
      if (t.error) facts.errors.push(t.error);
      toRoot = t.root;
      if (fromReal) {
        const f = await repoRootOf(fromReal, git, resolveCtx);
        if (f.error) facts.errors.push(f.error);
        fromRoot = f.root;
      }
    }

    let fixAtHome = null;
    let reroute = null;
    for (const raw of where) {
      if (typeof raw !== 'string' || !raw.trim()) continue;
      const entry = normalizeEntry(raw);
      const abs = path.isAbsolute(entry) ? entry : path.resolve(toCwd, entry);
      const r = realish(abs);
      const fact = { entry: raw, resolved: r.real, exists: r.exists, ownerRepo: null };
      facts.where.push(fact);

      const inFrom = fromReal && isInside(r.real, fromReal);
      const inTo = isInside(r.real, toReal);
      if (inFrom && (!inTo || fromUnderTo)) {
        fact.ownerRepo = fromRoot || fromReal;
        if (!fixAtHome) fixAtHome = raw;
        continue;
      }
      if (inTo) { fact.ownerRepo = toRoot || toReal; continue; }

      const o = await repoRootOf(r.existing, git, resolveCtx);
      if (o.error) { facts.errors.push(o.error); continue; }
      fact.ownerRepo = o.root;
      if (!o.root) { facts.unowned.push(raw); continue; }
      if (toRoot && o.root === toRoot) continue;
      if (fromRoot && o.root === fromRoot) { if (!fixAtHome) fixAtHome = raw; continue; }
      if (!reroute) reroute = { entry: raw, root: o.root };
    }

    // A git error makes path ownership unreliable: skip the path verdicts,
    // but still run the duplicate check (it reads the target's Epics, no git).
    const pathVerdictsReliable = facts.errors.length === 0;
    if (pathVerdictsReliable && fixAtHome) {
      return {
        ok: false,
        verdict: 'fix-at-home',
        reason: `"${fixAtHome}" lives in the sending project (${fromCwd}); fix it there with /develop instead of sending a proposal.`,
      };
    }
    if (pathVerdictsReliable && reroute) {
      return {
        ok: false,
        verdict: 'reroute',
        reason: `"${reroute.entry}" lives in ${reroute.root}, not in ${toCwd}; send the proposal to that project instead.`,
        suggestedCwd: reroute.root,
      };
    }

    const nTitle = norm(title);
    const nAsk = norm(ask);
    if (nTitle || nAsk) {
      let rows = [];
      try { rows = listEpics(toCwd) || []; } catch (err) { facts.errors.push(`listEpics failed: ${String(err && err.message || err)}`); }
      for (const e of rows) {
        if (!e || e.status !== 'proposed') continue;
        const src = e.source || {};
        if (src.producer !== 'cross-project-feedback' || src.fromCwd !== fromCwd) continue;
        if (sentBack(e.events)) continue;
        const sameTitle = nTitle && norm(e.goalText) === nTitle;
        const sameAsk = nAsk && src.proposal && norm(src.proposal.ask) === nAsk;
        if (sameTitle || sameAsk) {
          return {
            ok: false,
            verdict: 'duplicate',
            reason: `An open proposal from this project already waits in ${toCwd} (${e.id}); add to it instead of sending another.`,
            existingEpicId: e.id,
          };
        }
      }
    }
    return { ok: true, facts };
  } catch (err) {
    facts.errors.push(`ownerCheck failed: ${String((err && err.message) || err)}`);
    return { ok: true, facts };
  }
}

module.exports = { checkOwnership, normalizeEntry };
