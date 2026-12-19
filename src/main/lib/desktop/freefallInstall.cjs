/**
 * freefallInstall.cjs — fetch the pinned FreeFall artifact for this OS,
 * verify its SHA-256 against freefall.lock.json BEFORE anything runs, and
 * unpack it into ~/.claude/session-manager/freefall/<tag>/. Machine-global
 * state outside the operations root (like voice.json). Never throws.
 */
'use strict';

const nodeFs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const childProcess = require('node:child_process');
const { readPin, assetFor } = require('./freefallPin.cjs');

const DOWNLOAD_TIMEOUT_MS = 300_000;
const inflight = new Map();

function fail(reason, detail) {
  console.warn(`[freefallInstall] ${reason}${detail ? `: ${detail}` : ''}`);
  return { ok: false, reason };
}

function run(spawnImpl, cmd, args) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(cmd, args, { stdio: 'ignore', windowsHide: true });
    } catch (e) {
      resolve({ code: -1, error: e.message });
      return;
    }
    let done = false;
    const finish = (r) => { if (!done) { done = true; resolve(r); } };
    child.on('error', (e) => finish({ code: -1, error: e.message }));
    child.on('close', (code) => finish({ code }));
  });
}

function clearDir(fsImpl, dir) {
  try {
    for (const n of fsImpl.readdirSync(dir)) fsImpl.rmSync(path.join(dir, n), { recursive: true, force: true });
  } catch { /* best effort */ }
}

async function download(asset, partPath, fetchImpl, fsImpl) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), DOWNLOAD_TIMEOUT_MS);
  let fd = null;
  try {
    const res = await fetchImpl(asset.url, { signal: ac.signal, redirect: 'follow' });
    if (!res || !res.ok) throw new Error(`HTTP ${res ? res.status : '?'}`);
    const hash = crypto.createHash('sha256');
    fd = fsImpl.openSync(partPath, 'w');
    const write = (chunk) => {
      const buf = Buffer.from(chunk);
      hash.update(buf);
      fsImpl.writeSync(fd, buf);
    };
    if (res.body && typeof res.body[Symbol.asyncIterator] === 'function') {
      for await (const chunk of res.body) write(chunk);
    } else {
      write(new Uint8Array(await res.arrayBuffer()));
    }
    fsImpl.closeSync(fd);
    fd = null;
    return { ok: true, sha256: hash.digest('hex') };
  } catch (e) {
    if (fd !== null) { try { fsImpl.closeSync(fd); } catch { /* ignore */ } }
    try { fsImpl.rmSync(partPath, { force: true }); } catch { /* ignore */ }
    return { ok: false, error: e && e.message };
  } finally {
    clearTimeout(timer);
  }
}

async function extract({ platform, artifact, dir, spawnImpl, fsImpl }) {
  if (platform === 'linux') {
    fsImpl.chmodSync(artifact, 0o755);
    return { ok: true, entry: artifact };
  }
  if (platform === 'win32') {
    // Administrative extract: no elevation, no shell.
    const r = await run(spawnImpl, 'msiexec', ['/a', artifact, '/qn', `TARGETDIR=${dir}`]);
    return r.code === 0 ? { ok: true, entry: dir } : { ok: false, error: `msiexec exit ${r.code}` };
  }
  if (platform === 'darwin') {
    const mount = path.join(dir, '.mnt');
    fsImpl.mkdirSync(mount, { recursive: true });
    const a = await run(spawnImpl, 'hdiutil', ['attach', artifact, '-nobrowse', '-readonly', '-mountpoint', mount]);
    if (a.code !== 0) return { ok: false, error: `hdiutil attach exit ${a.code}` };
    const app = path.join(dir, 'Freefall.app');
    const c = await run(spawnImpl, 'cp', ['-R', path.join(mount, 'Freefall.app'), app]);
    await run(spawnImpl, 'hdiutil', ['detach', mount, '-quiet']);
    if (c.code !== 0) return { ok: false, error: `cp exit ${c.code}` };
    // Not notarized: trust comes from the pinned SHA-256 verified above.
    const x = await run(spawnImpl, 'xattr', ['-dr', 'com.apple.quarantine', app]);
    if (x.code !== 0) return { ok: false, error: `xattr exit ${x.code}` };
    return { ok: true, entry: app };
  }
  return { ok: false, error: `no extractor for ${platform}` };
}

async function install(o) {
  const { platform, pin, home, fetchImpl, spawnImpl, fsImpl } = o;
  const asset = assetFor(pin, platform, o.arch);
  if (!asset) return fail('unsupported-platform', `${platform}-${o.arch}`);
  const tag = pin.tag;
  const dir = path.join(home, '.claude/session-manager/freefall', tag);
  const marker = path.join(dir, '.verified');
  const artifact = path.join(dir, asset.name);
  const entryFor = () => entryOf(platform, dir, asset.name);

  try {
    if (fsImpl.existsSync(marker) && fsImpl.readFileSync(marker, 'utf8').trim() === asset.sha256) {
      return { ok: true, tag, dir, entry: entryFor() };
    }
  } catch { /* fall through to reinstall */ }

  const partPath = `${artifact}.part`;
  try {
    fsImpl.mkdirSync(dir, { recursive: true });
    fsImpl.rmSync(partPath, { force: true }); // never resume a stale .part
  } catch (e) {
    return fail('download-failed', e.message);
  }

  const dl = await download(asset, partPath, fetchImpl, fsImpl);
  if (!dl.ok) return fail('download-failed', dl.error);
  if (dl.sha256 !== asset.sha256) {
    try { fsImpl.rmSync(partPath, { force: true }); } catch { /* ignore */ }
    return fail('checksum-mismatch', `${asset.name} got ${dl.sha256}`);
  }
  try {
    fsImpl.renameSync(partPath, artifact);
  } catch (e) {
    try { fsImpl.rmSync(partPath, { force: true }); } catch { /* ignore */ }
    return fail('download-failed', e.message);
  }

  let ex;
  try {
    ex = await extract({ platform, artifact, dir, spawnImpl, fsImpl });
  } catch (e) {
    ex = { ok: false, error: e.message };
  }
  if (!ex.ok) {
    clearDir(fsImpl, dir);
    return fail('extract-failed', ex.error);
  }
  try {
    fsImpl.writeFileSync(marker, asset.sha256);
  } catch (e) {
    clearDir(fsImpl, dir);
    return fail('extract-failed', e.message);
  }
  return { ok: true, tag, dir, entry: ex.entry };
}

/**
 * @returns {Promise<{ok:true, tag:string, dir:string, entry:string} | {ok:false, reason:string}>}
 */
async function ensureInstalled(opts = {}) {
  // Mac: the Freefall.app bridge is retired until the embedded kernel ships.
  if ((opts.platform || process.platform) === 'darwin') return { ok: false, reason: 'mac-embedded-kernel-pending' };
  try {
    const o = {
      platform: opts.platform || process.platform,
      arch: opts.arch || process.arch,
      home: opts.home || os.homedir(),
      fetchImpl: opts.fetchImpl || globalThis.fetch,
      spawnImpl: opts.spawnImpl || childProcess.spawn,
      fsImpl: opts.fsImpl || nodeFs,
      pin: opts.pin || readPin(),
    };
    const key = `${o.home}\0${o.pin.tag}\0${o.platform}-${o.arch}`;
    if (inflight.has(key)) return await inflight.get(key);
    const p = install(o).catch((e) => fail('extract-failed', e && e.message));
    inflight.set(key, p);
    try { return await p; } finally { inflight.delete(key); }
  } catch (e) {
    return fail('unsupported-platform', e && e.message);
  }
}

function entryOf(platform, dir, assetName) {
  return platform === 'win32' ? dir : platform === 'darwin' ? path.join(dir, 'Freefall.app') : path.join(dir, assetName);
}

/**
 * Read-only install check: the .verified marker must equal the pinned asset
 * sha256 (same test install() uses). Never creates dirs, never fetches, never throws.
 * @returns {{installed:true, tag:string, dir:string, entry:string} | {installed:false, tag:string|null}}
 */
function isInstalled(opts = {}) {
  let tag = null;
  try {
    const platform = opts.platform || process.platform;
    if (platform === 'darwin') return { installed: false, tag: null };
    const arch = opts.arch || process.arch;
    const home = opts.home || os.homedir();
    const fsImpl = opts.fsImpl || nodeFs;
    const pin = opts.pin || readPin();
    tag = pin.tag;
    const asset = assetFor(pin, platform, arch);
    if (!asset) return { installed: false, tag };
    const dir = path.join(home, '.claude/session-manager/freefall', tag);
    const marker = path.join(dir, '.verified');
    if (fsImpl.readFileSync(marker, 'utf8').trim() !== asset.sha256) return { installed: false, tag };
    return { installed: true, tag, dir, entry: entryOf(platform, dir, asset.name) };
  } catch {
    return { installed: false, tag };
  }
}

module.exports = { ensureInstalled, isInstalled, DOWNLOAD_TIMEOUT_MS };
