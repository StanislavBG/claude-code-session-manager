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
 */
'use strict';

const fs = require('node:fs');
const { readPin, validatePin, DEFAULT_LOCK_PATH } = require('../src/main/lib/desktop/freefallPin.cjs');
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

async function bump({ fetchImpl = globalThis.fetch, lockPath = DEFAULT_LOCK_PATH, write = true, timeoutMs = 20000 } = {}) {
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
