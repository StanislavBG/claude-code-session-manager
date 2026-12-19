#!/usr/bin/env node
/**
 * freefall-bump.cjs — re-pin src/main/lib/desktop/freefall.lock.json to the
 * latest upstream FreeFall GitHub release, only if it is still compatible:
 * protocol/freefall-protocol.v1.json exists, every pinned MCP tool is still a
 * `def` in src/freefall/mcp/__init__.py, and every pinned asset is listed in
 * SHA256SUMS. An incompatible release keeps the old pin and says why.
 *
 * Usage: npm run freefall:bump [-- --check]   (--check = never write)
 *
 * Outcomes (last line printed; exit code):
 *   PINNED  'freefall-bump: PINNED <old> -> <new>'                       0 (lock written)
 *   PINNED  'freefall-bump: WOULD PIN <old> -> <new>' (--check dry run)  0 (no write)
 *   SAME    'freefall-bump: SAME <tag>'                                  0 (no write)
 *   KEEP    'freefall-bump: KEEP <pinned> (latest <tag> is not newer)'   0 (no write)
 *   HOLD    'freefall-bump: HOLD <tag> <reason: missing tool/asset, bad-tag, 404, invalid-lock>'  0 (no write)
 *   SKIP    'freefall-bump: SKIP <reason>' (network/timeout/rate limit/5xx)  0 (no write)
 *   ERROR   'freefall-bump: ERROR <reason>' (unreadable/invalid local lock, failed write)  1
 *
 * kernelSource 'sm' (SM builds the kernel itself) adds, after the checks above:
 * shallow-clone upstream at <tag>, apply-patches --check, dispatch
 * desktop-kernel.yml, wait (cap 60 min), pin smAssets from the SM release.
 *   PINNED  'freefall-bump: PINNED <old> -> <new>' (every arch green; lock + smAssets + smReleaseTag written)  0
 *   CHECK   'freefall-bump: WOULD DISPATCH <tag>' (--check; patches checked, gh never called)  0
 *   HOLD    'freefall-bump: HOLD <tag> patches-stale <patch>' (apply-patches exit 1)  0
 *   HOLD    'freefall-bump: HOLD <tag> patches-missing' (apply-patches exit 2)  0
 *   HOLD    'freefall-bump: HOLD <tag> build-failed <arch>: <first error line>'  0
 *   SKIP    'freefall-bump: SKIP <reason>' (clone failed, gh missing/unauthenticated, wait timeout, network)  0
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { readPin, validatePin, kernelSourceOf, smAssetName, SM_SUPPORTED, DEFAULT_LOCK_PATH } = require('../src/main/lib/desktop/freefallPin.cjs');
const { writeJsonAtomicSync } = require('../src/main/lib/util/atomicFs.cjs');

const TAG_RE = /^v\d+\.\d+\.\d+$/;
const P = 'freefall-bump:';

class Skip extends Error {}
class Hold extends Error {}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const semver = (t) => t.slice(1).split('.').map(Number);
function cmp(a, b) {
  const x = semver(a);
  const y = semver(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

async function get(fetchImpl, url, timeoutMs, label) {
  const ac = new AbortController();
  let timer;
  const timeout = new Promise((_, rej) => {
    timer = setTimeout(() => { ac.abort(); rej(new Skip(`${label} timed out after ${timeoutMs}ms`)); }, timeoutMs);
  });
  try {
    return await Promise.race([
      (async () => {
        let res;
        try {
          res = await fetchImpl(url, { signal: ac.signal, headers: { 'User-Agent': 'freefall-bump', Accept: 'application/vnd.github+json' } });
        } catch (e) {
          throw new Skip(`${label} fetch failed: ${e && e.message}`);
        }
        if (res.status === 404) throw new Hold(`${label} 404`);
        if (res.status !== 200) throw new Skip(`${label} HTTP ${res.status}`);
        try {
          return await res.text();
        } catch (e) {
          throw new Skip(`${label} body read failed: ${e && e.message}`);
        }
      })(),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const WAIT_CAP_MS = 60 * 60 * 1000;

/** Default process runner: (cmd) => (args, {timeoutMs}) => {code, stdout, stderr, timedOut, missing}. */
function procRunner(cmd) {
  return async (args, opts = {}) => {
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: opts.timeoutMs, maxBuffer: 64 * 1024 * 1024 });
    const ecode = r.error && r.error.code;
    return {
      code: r.status,
      stdout: r.stdout || '',
      stderr: (r.stderr || '') + (r.error ? String(r.error.message) : ''),
      timedOut: ecode === 'ETIMEDOUT',
      missing: ecode === 'ENOENT',
    };
  };
}

function defaultApplyPatches(argv) {
  const lines = [];
  const out = { log: (m) => lines.push(String(m)), error: (m) => lines.push(String(m)) };
  const code = require('./desktop-kernel/apply-patches.cjs').run(argv, out);
  return { code, output: lines.join('\n') };
}

const firstLine = (s) => String(s || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';

/** SM-source steps after the upstream checks pass. Throws Hold/Skip; returns { smReleaseTag, smAssets } or { wouldDispatch: true }. */
async function smBuild({ pin, raw, tag, write, gitRunner, ghRunner, applyPatches, waitCapMs, now, sleep }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ffbump-src-'));
  const src = path.join(tmp, 'upstream');
  try {
    const c = await gitRunner(['clone', '--depth', '1', '--branch', tag, `https://github.com/${pin.repo}.git`, src]);
    if (!c || c.code !== 0) throw new Skip(`clone failed: ${firstLine(c && c.stderr) || 'git error'}`);
    const a = await applyPatches(['--check', src, tag]);
    if (a.code === 1) {
      const m = /STALE (\S+)/.exec(a.output || '');
      throw new Hold(`patches-stale ${m ? m[1] : '?'}`);
    }
    if (a.code === 2) throw new Hold('patches-missing');
    if (a.code !== 0) throw new Skip(`apply-patches exit ${a.code}: ${firstLine(a.output)}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  if (!write) return { wouldDispatch: true };

  const gh = async (args, opts) => {
    const r = await ghRunner(args, opts);
    if (r && r.missing) throw new Skip('gh missing');
    return r || { code: 1, stdout: '', stderr: 'no result' };
  };
  const auth = await gh(['auth', 'status']);
  if (auth.code !== 0) throw new Skip(`gh unauthenticated: ${firstLine(auth.stderr)}`);

  const smReleaseTag = `desktop-kernel-${tag}`;
  const repoArgs = ['-R', raw.smRepo];
  const start = now();
  const d = await gh(['workflow', 'run', 'desktop-kernel.yml', ...repoArgs, '-f', `tag=${tag}`, '-f', `release_tag=${smReleaseTag}`]);
  if (d.code !== 0) throw new Skip(`dispatch failed: ${firstLine(d.stderr)}`);

  let runId = null;
  for (let i = 0; i < 10 && runId == null; i++) {
    if (now() - start > waitCapMs) throw new Skip('wait timed out after 60 min');
    const l = await gh(['run', 'list', '--workflow', 'desktop-kernel.yml', ...repoArgs, '--json', 'databaseId,createdAt,headSha', '--limit', '5']);
    if (l.code !== 0) throw new Skip(`run list failed: ${firstLine(l.stderr)}`);
    let runs;
    try { runs = JSON.parse(l.stdout); } catch { throw new Skip('run list is not JSON'); }
    const fresh = (Array.isArray(runs) ? runs : []).filter((r) => Date.parse(r.createdAt) >= start - 5000);
    if (fresh.length) runId = fresh.sort((x, y) => Date.parse(y.createdAt) - Date.parse(x.createdAt))[0].databaseId;
    else await sleep(3000);
  }
  if (runId == null) throw new Skip('dispatched run not found');

  const remaining = Math.max(1, waitCapMs - (now() - start));
  const w = await gh(['run', 'watch', String(runId), ...repoArgs, '--exit-status'], { timeoutMs: remaining });
  if (w.timedOut) throw new Skip('wait timed out after 60 min');
  if (w.code !== 0) {
    const v = await gh(['run', 'view', String(runId), ...repoArgs, '--json', 'jobs']);
    let jobs = [];
    try { jobs = JSON.parse(v.stdout).jobs || []; } catch { /* fall through */ }
    const bad = jobs.find((j) => /^build-/.test(j.name || '') && j.conclusion && j.conclusion !== 'success');
    if (!bad) throw new Skip(`run ${runId} failed: ${firstLine(w.stderr) || 'no failed build job'}`);
    const arch = bad.name.replace(/^build-/, '');
    const lf = await gh(['run', 'view', String(runId), ...repoArgs, '--log-failed']);
    const lines = String(lf.stdout || '').split(/\r?\n/);
    const errLine = lines.find((x) => /error/i.test(x)) || lines.find((x) => x.trim()) || 'unknown error';
    throw new Hold(`build-failed ${arch}: ${errLine.trim()}`);
  }

  const dl = await gh(['release', 'download', smReleaseTag, ...repoArgs, '-p', 'SHA256SUMS', '-O', '-']);
  if (dl.code !== 0) throw new Skip(`SHA256SUMS download failed: ${firstLine(dl.stderr)}`);
  const sha = new Map();
  for (const line of String(dl.stdout).split(/\r?\n/)) {
    const m = /^([0-9a-f]{64})\s+\*?(.+)$/.exec(line.trim());
    if (m) sha.set(m[2], m[1]);
  }
  const keys = [...new Set([...SM_SUPPORTED, ...Object.keys(raw.smAssets || {})])];
  const smAssets = {};
  for (const k of keys) {
    const name = smAssetName(k);
    if (!sha.has(name)) throw new Hold(`missing sm asset ${name}`);
    smAssets[k] = { name, sha256: sha.get(name) };
  }
  return { smReleaseTag, smAssets };
}

async function bump({
  fetchImpl = globalThis.fetch, lockPath = DEFAULT_LOCK_PATH, write = true, timeoutMs = 20000,
  gitRunner = procRunner('git'), ghRunner = procRunner('gh'), applyPatches = defaultApplyPatches,
  waitCapMs = WAIT_CAP_MS, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  const err = (m) => ({ status: 'ERROR', line: `${P} ERROR ${m}`, exitCode: 1 });
  let pin;
  let raw;
  try {
    pin = readPin(lockPath);
    raw = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch (e) {
    return err(e.message);
  }

  let tag = '';
  try {
    const body = await get(fetchImpl, `https://api.github.com/repos/${pin.repo}/releases/latest`, timeoutMs, 'releases/latest');
    let latest;
    try { latest = JSON.parse(body); } catch { throw new Skip('releases/latest body is not JSON'); }
    if (!latest || typeof latest.tag_name !== 'string' || typeof latest.published_at !== 'string') {
      throw new Skip('releases/latest body is malformed');
    }
    tag = latest.tag_name;
    if (!TAG_RE.test(tag)) throw new Hold('bad-tag');
    if (tag === pin.tag) return { status: 'SAME', line: `${P} SAME ${tag}`, exitCode: 0 };
    if (cmp(tag, pin.tag) <= 0) {
      return { status: 'KEEP', line: `${P} KEEP ${pin.tag} (latest ${tag} is not newer)`, exitCode: 0 };
    }

    const raw0 = `https://raw.githubusercontent.com/${pin.repo}/${tag}`;
    const [sums, , tools] = await Promise.all([
      get(fetchImpl, `https://github.com/${pin.repo}/releases/download/${tag}/SHA256SUMS`, timeoutMs, 'SHA256SUMS'),
      get(fetchImpl, `${raw0}/protocol/freefall-protocol.${pin.protocol}.json`, timeoutMs, 'protocol file'),
      get(fetchImpl, `${raw0}/src/freefall/mcp/__init__.py`, timeoutMs, 'tool file'),
    ]);

    for (const t of pin.mcpTools) {
      if (!new RegExp(`^\\s*(async\\s+)?def\\s+${esc(t)}\\s*\\(`, 'm').test(tools)) throw new Hold(`missing tool ${t}`);
    }
    const sha = new Map();
    for (const line of sums.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const m = /^([0-9a-f]{64})\s+\*?(.+)$/.exec(line);
      if (!m) throw new Hold('unparseable SHA256SUMS');
      sha.set(m[2], m[1]);
    }
    for (const a of Object.values(pin.assets)) {
      if (!sha.has(a.name)) throw new Hold(`missing asset ${a.name}`);
    }

    const next = { ...raw, tag, publishedAt: latest.published_at, assets: {} };
    for (const [k, a] of Object.entries(raw.assets)) next.assets[k] = { ...a, sha256: sha.get(a.name) };
    if (kernelSourceOf(pin) === 'sm') {
      const r = await smBuild({ pin, raw, tag, write, gitRunner, ghRunner, applyPatches, waitCapMs, now, sleep });
      if (r.wouldDispatch) return { status: 'CHECK', line: `${P} WOULD DISPATCH ${tag}`, exitCode: 0 };
      next.smReleaseTag = r.smReleaseTag;
      next.smAssets = r.smAssets;
    }
    if (!validatePin(next).ok) throw new Hold('invalid-lock');
    if (!write) return { status: 'PINNED', line: `${P} WOULD PIN ${pin.tag} -> ${tag}`, exitCode: 0 };
    {
      try {
        writeJsonAtomicSync(lockPath, next);
        readPin(lockPath);
      } catch (e) {
        return err(`write failed: ${e.message}`);
      }
    }
    return { status: 'PINNED', line: `${P} PINNED ${pin.tag} -> ${tag}`, exitCode: 0 };
  } catch (e) {
    if (e instanceof Hold) return { status: 'HOLD', line: `${P} HOLD ${tag || '(none)'} ${e.message}`, exitCode: 0 };
    if (e instanceof Skip) return { status: 'SKIP', line: `${P} SKIP ${e.message}`, exitCode: 0 };
    return { status: 'SKIP', line: `${P} SKIP ${e && e.message}`, exitCode: 0 };
  }
}

/** Resolves to the exit code (bump is async). */
async function main(argv, deps = {}) {
  const { log = console.log, ...rest } = deps;
  const r = await bump({ ...rest, write: !argv.includes('--check') });
  log(r.line);
  return r.exitCode;
}

module.exports = { bump, main };

if (require.main === module) main(process.argv.slice(2), {}).then((c) => process.exit(c));
