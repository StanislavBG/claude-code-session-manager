'use strict';

/**
 * ortRuntime.cjs — on-demand fetch of onnxruntime-node for the opt-in Parakeet engine.
 * The published app does not ship onnxruntime-node (220 MB, only a transitive devDependency).
 * install() downloads the pinned tarballs, verifies sha512 SRI, extracts with system tar
 * (no shell, no postinstall), and writes .verified last. install() never throws.
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const VERSION = '1.24.3';
const PINS = Object.freeze([
  {
    name: 'onnxruntime-node',
    version: VERSION,
    url: 'https://registry.npmjs.org/onnxruntime-node/-/onnxruntime-node-1.24.3.tgz',
    integrity: 'sha512-JH7+czbc8ALA819vlTgcV+Q214/+VjGeBHDjX81+ZCD0PCVCIFGFNtT0V4sXG/1JXypKPgScQcB3ij/hk3YnTg==',
  },
  {
    name: 'onnxruntime-common',
    version: VERSION,
    url: 'https://registry.npmjs.org/onnxruntime-common/-/onnxruntime-common-1.24.3.tgz',
    integrity: 'sha512-GeuPZO6U/LBJXvwdaqHbuUmoXiEdeCjWi/EG7Y1HNnDwJYuk6WUbNXpF6luSUY8yASul3cmUlLGrCCL1ZgVXqA==',
  },
].map(Object.freeze));

const DOWNLOAD_TIMEOUT_MS = 900 * 1000;

function runtimeDir(home) {
  return path.join(home, '.claude', 'session-manager', 'models', `onnxruntime-${VERSION}`);
}

function markerPath(home) { return path.join(runtimeDir(home), '.verified'); }

function isInstalled(home) {
  try { return fs.statSync(markerPath(home)).isFile(); } catch { return false; }
}

const PROGRESS_INTERVAL_MS = 250;

/** Throttled progress reporter: at most one call per integer percent or 250 ms; final call always emitted. */
function makeReporter(file, total, onProgress, now = Date.now) {
  if (typeof onProgress !== 'function') return { tick() {}, finish() {} };
  let lastPct = -1;
  let lastAt = 0;
  let lastBytes = -1;
  const emit = (bytes) => {
    lastBytes = bytes;
    try { onProgress({ file, bytes, total }); } catch { /* caller bug */ }
  };
  return {
    tick(bytes) {
      const t = now();
      const pct = total ? Math.floor((100 * bytes) / total) : -1;
      if ((total && pct !== lastPct) || t - lastAt >= PROGRESS_INTERVAL_MS) {
        lastPct = pct; lastAt = t; emit(bytes);
      }
    },
    finish(bytes) { if (bytes !== lastBytes) emit(bytes); },
  };
}

async function download(pin, dest, fetchImpl, timeoutMs, onProgress) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  const [algo, want] = [pin.integrity.slice(0, pin.integrity.indexOf('-')), pin.integrity.slice(pin.integrity.indexOf('-') + 1)];
  let handle;
  try {
    const res = await fetchImpl(pin.url, { signal: ac.signal, redirect: 'follow' });
    if (!res || res.status !== 200 || !res.body) return 'download-failed';
    const hash = crypto.createHash(algo);
    const len = Number(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : NaN);
    const total = Number.isFinite(len) && len > 0 ? len : null;
    const reporter = makeReporter(pin.name, total, onProgress);
    let bytes = 0;
    handle = await fsp.open(dest, 'w');
    for await (const chunk of res.body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hash.update(buf);
      await handle.write(buf);
      bytes += buf.length;
      reporter.tick(bytes);
    }
    reporter.finish(bytes);
    await handle.close(); handle = null;
    if (hash.digest('base64') !== want) return 'integrity-mismatch';
    return null;
  } catch {
    return 'download-failed';
  } finally {
    clearTimeout(timer);
    if (handle) await handle.close().catch(() => {});
  }
}

function extract(spawnImpl, tgz, outDir) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl('tar', ['-xzf', tgz, '-C', outDir, '--strip-components=1'], { stdio: 'ignore' });
    } catch { resolve(false); return; }
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
}

let running = false;

async function install({ home, fetchImpl = globalThis.fetch, spawnImpl = spawn, pins = PINS, timeoutMs = DOWNLOAD_TIMEOUT_MS, onProgress } = {}) {
  if (running) return { ok: false, reason: 'already-running' };
  running = true;
  const dir = runtimeDir(home);
  const parts = [];
  try {
    await fsp.mkdir(dir, { recursive: true });
    await fsp.rm(markerPath(home), { force: true });
    for (const pin of pins) {
      const part = path.join(dir, `${pin.name}-${pin.version}.tgz.part`);
      parts.push(part);
      const err = await download(pin, part, fetchImpl, timeoutMs, onProgress);
      if (err) return { ok: false, reason: err, package: pin.name };
      const out = path.join(dir, 'node_modules', pin.name);
      await fsp.rm(out, { recursive: true, force: true });
      await fsp.mkdir(out, { recursive: true });
      if (!(await extract(spawnImpl, part, out))) {
        await fsp.rm(out, { recursive: true, force: true }).catch(() => {});
        return { ok: false, reason: 'extract-failed', package: pin.name };
      }
      await fsp.rm(part, { force: true });
    }
    await fsp.writeFile(markerPath(home), `${new Date().toISOString()}\n`);
    return { ok: true, dir };
  } catch {
    return { ok: false, reason: 'extract-failed' };
  } finally {
    for (const p of parts) await fsp.rm(p, { force: true }).catch(() => {});
    running = false;
  }
}

function load(home) {
  const fail = (msg, cause) => {
    const e = new Error(msg);
    /** @type {any} */ (e).code = 'PARAKEET_LOAD';
    if (cause) /** @type {any} */ (e).cause = cause;
    return e;
  };
  if (!isInstalled(home)) throw fail('onnxruntime-node is not installed');
  try {
    return require(path.join(runtimeDir(home), 'node_modules', 'onnxruntime-node'));
  } catch (err) {
    throw fail(`onnxruntime-node failed to load: ${err && err.message}`, err);
  }
}

module.exports = { PINS, VERSION, runtimeDir, isInstalled, install, load };
