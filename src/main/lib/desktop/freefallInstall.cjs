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
const { readPin, assetFor, kernelSourceOf } = require('./freefallPin.cjs');
const { layoutFor, binsFor } = require('./smArchiveLayout.cjs');

/** Install dir for the pin's active kernelSource. */
function installDir(home, pin) {
  return kernelSourceOf(pin) === 'sm'
    ? path.join(home, '.claude/session-manager/desktop', pin.smReleaseTag)
    : path.join(home, '.claude/session-manager/freefall', pin.tag);
}

/** Active tag: smReleaseTag under sm, else the upstream tag. */
function activeTag(pin) {
  return kernelSourceOf(pin) === 'sm' ? pin.smReleaseTag : pin.tag;
}

/** Refusal for a platform with no asset. */
function noAssetReason(pin, platform, arch) {
  if (kernelSourceOf(pin) === 'sm' && arch === 'arm64') {
    if (platform === 'win32') return 'unsupported-windows-arm';
    if (platform === 'linux') return 'unsupported-linux-arm';
  }
  return 'unsupported-platform';
}

/** Root binaries of an sm asset, from the archive contract. */
function smBinaries(platform) {
  const b = binsFor(platform);
  return { brain: b.brain, client: b.client };
}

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
      child = spawnImpl(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    } catch (e) {
      resolve({ code: -1, error: e.message });
      return;
    }
    let done = false;
    let out = '';
    if (child.stdout) child.stdout.on('data', (d) => { if (out.length < 4_000_000) out += String(d); });
    const finish = (r) => { if (!done) { done = true; resolve({ ...r, stdout: out }); } };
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
    if (!res || !res.ok) {
      const err = new Error(`HTTP ${res ? res.status : '?'}`);
      /** @type {any} */ (err).status = res ? res.status : null;
      throw err;
    }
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
    return { ok: false, error: e && e.message, status: e && e.status };
  } finally {
    clearTimeout(timer);
  }
}

/** True when a path.relative() result leaves its base: '..', '../x' (either separator) or absolute. '..foo' stays inside. */
function outside(rel) {
  return rel === '..' || rel.startsWith('..' + path.sep) || rel.startsWith('../') || path.isAbsolute(rel);
}

/** True when a tar member name would land outside dir. */
function escapes(dir, name) {
  const n = name.replace(/\\/g, '/');
  if (!n || n.startsWith('/') || /^[A-Za-z]:/.test(n)) return true;
  const rel = path.relative(dir, path.resolve(dir, n));
  return outside(rel);
}

/**
 * Walk every path under dir with lstat only (links are never followed or descended).
 * A symlink is accepted only when its target is relative and resolves inside dir;
 * an absolute, escaping or unreadable link throws `unsafe symlink in archive: <rel>`.
 * The lexical check is then backed by fs.realpathSync: the on-disk resolution (through
 * any chain of links) must exist and stay inside realpath(dir), so chained or dangling
 * links are rejected too.
 */
function walkSafeLinks(fsImpl, dir, sub = '', realRoot = fsImpl.realpathSync(dir)) {
  for (const n of fsImpl.readdirSync(path.join(dir, sub))) {
    const rel = path.join(sub, n);
    const st = fsImpl.lstatSync(path.join(dir, rel));
    if (st.isSymbolicLink()) {
      let target;
      try { target = String(fsImpl.readlinkSync(path.join(dir, rel))); } catch { target = null; }
      if (!target || path.isAbsolute(target) || /^[A-Za-z]:/.test(target)
        || escapes(dir, path.join(path.dirname(rel), target))) {
        throw new Error(`unsafe symlink in archive: ${rel}`);
      }
      let real;
      try { real = String(fsImpl.realpathSync(path.join(dir, rel))); } catch { real = null; }
      const r = real === null ? null : path.relative(realRoot, real);
      if (r === null || outside(r)) {
        throw new Error(`unsafe symlink in archive: ${rel}`);
      }
      continue;
    }
    if (st.isDirectory()) walkSafeLinks(fsImpl, dir, rel, realRoot);
  }
}

/** sm asset: list (reject escaping names), tar -xf (bsdtar reads the win32 zip), reject symlinks, require every contract entry. */
async function extractSm({ platform, arch, artifact, dir, spawnImpl, fsImpl }) {
  const list = await run(spawnImpl, 'tar', ['-tf', artifact]);
  if (list.code !== 0) return { ok: false, error: `tar list exit ${list.code}` };
  for (const name of String(list.stdout || '').split(/\r?\n/).filter(Boolean)) {
    if (escapes(dir, name)) return { ok: false, error: `entry escapes install dir: ${name}` };
  }
  const x = await run(spawnImpl, 'tar', ['-xf', artifact, '-C', dir]);
  if (x.code !== 0) return { ok: false, error: `tar exit ${x.code}` };
  try { walkSafeLinks(fsImpl, dir); } catch (e) { return { ok: false, error: e.message }; }
  const layout = layoutFor(`${platform}-${arch}`);
  if (!layout) return { ok: false, error: `no archive layout for ${platform}-${arch}` };
  for (const e of layout.entries) {
    if (!fsImpl.existsSync(path.join(dir, ...e.split('/')))) return { ok: false, error: `missing ${e}` };
  }
  return { ok: true, entry: dir };
}

async function extract({ platform, arch, artifact, dir, spawnImpl, fsImpl, source }) {
  if (source === 'sm') return extractSm({ platform, arch, artifact, dir, spawnImpl, fsImpl });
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
  if (!asset) return fail(noAssetReason(pin, platform, o.arch), `${platform}-${o.arch}`);
  const source = kernelSourceOf(pin);
  const tag = activeTag(pin);
  const dir = installDir(home, pin);
  const marker = path.join(dir, '.verified');
  const artifact = path.join(dir, asset.name);
  const entryFor = () => entryOf(platform, dir, asset.name, source);

  try {
    if (fsImpl.existsSync(marker) && fsImpl.readFileSync(marker, 'utf8').trim() === asset.sha256) {
      return { ok: true, tag, dir, entry: entryFor(), ...(source === 'sm' ? { kernelSource: 'sm' } : {}) };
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
  if (!dl.ok) return fail(source === 'sm' && dl.status === 404 ? 'artifact-missing' : 'download-failed', dl.error);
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
    ex = await extract({ platform, arch: o.arch, artifact, dir, spawnImpl, fsImpl, source });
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
  return { ok: true, tag, dir, entry: ex.entry, ...(source === 'sm' ? { kernelSource: 'sm' } : {}) };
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
    const key = `${o.home}\0${kernelSourceOf(o.pin)}\0${activeTag(o.pin)}\0${o.platform}-${o.arch}`;
    if (inflight.has(key)) return await inflight.get(key);
    const p = install(o).catch((e) => fail('extract-failed', e && e.message));
    inflight.set(key, p);
    try { return await p; } finally { inflight.delete(key); }
  } catch (e) {
    return fail('unsupported-platform', e && e.message);
  }
}

function entryOf(platform, dir, assetName, source) {
  if (source === 'sm') return dir;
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
    tag = activeTag(pin);
    const source = kernelSourceOf(pin);
    const asset = assetFor(pin, platform, arch);
    if (!asset) return { installed: false, tag };
    const dir = installDir(home, pin);
    const marker = path.join(dir, '.verified');
    if (fsImpl.readFileSync(marker, 'utf8').trim() !== asset.sha256) return { installed: false, tag };
    return { installed: true, tag, dir, entry: entryOf(platform, dir, asset.name, source), ...(source === 'sm' ? { kernelSource: 'sm' } : {}) };
  } catch {
    return { installed: false, tag };
  }
}

module.exports = { ensureInstalled, isInstalled, smBinaries, DOWNLOAD_TIMEOUT_MS, walkSafeLinks, escapes, outside };
