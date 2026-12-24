/**
 * freefallInstall.test.cjs — verified download + per-OS unpack of the pinned
 * FreeFall artifact, with injected fetch/spawn/fs and a fixture pin.
 * Run: timeout 120 npx vitest run src/main/lib/desktop/__tests__/freefallInstall.test.cjs
 */
'use strict';

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { ensureInstalled, isInstalled, walkSafeLinks, escapes, outside } = require('../freefallInstall.cjs');

const BODY = Buffer.from('fake-artifact-bytes');
const SHA = crypto.createHash('sha256').update(BODY).digest('hex');
const PIN = {
  repo: 'acme/tool', tag: 'v9.9.9', protocol: 'v1', publishedAt: 'x', mcpTools: [],
  assets: {
    'linux-x64': { name: 'T.AppImage', sha256: SHA },
    'win32-x64': { name: 'T.msi', sha256: SHA },
    'darwin-arm64': { name: 'T.dmg', sha256: SHA },
  },
};

let home;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'ffinst-'));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); vi.restoreAllMocks(); });

const okFetch = (body = BODY) => vi.fn(async () => ({ ok: true, status: 200, arrayBuffer: async () => body }));
function fakeSpawn(codeFor = () => 0) {
  const calls = [];
  const fn = vi.fn((cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const c = new EventEmitter();
    setImmediate(() => c.emit('close', codeFor(cmd, args)));
    return c;
  });
  fn.calls = calls;
  return fn;
}
const dirOf = () => path.join(home, '.claude/session-manager/freefall', PIN.tag);
const opts = (o) => ({ pin: PIN, home, arch: 'x64', fetchImpl: okFetch(), spawnImpl: fakeSpawn(), ...o });

test('linux happy path: chmod 0755, entry = AppImage, .verified written', async () => {
  const r = await ensureInstalled(opts({ platform: 'linux' }));
  const entry = path.join(dirOf(), 'T.AppImage');
  expect(r).toEqual({ ok: true, tag: 'v9.9.9', dir: dirOf(), entry });
  expect(fs.statSync(entry).mode & 0o777).toBe(0o755);
  expect(fs.readFileSync(path.join(dirOf(), '.verified'), 'utf8')).toBe(SHA);
  expect(fs.existsSync(`${entry}.part`)).toBe(false);
});

test('win32 happy path: msiexec /a admin extract, no shell', async () => {
  const spawnImpl = fakeSpawn();
  const r = await ensureInstalled(opts({ platform: 'win32', spawnImpl }));
  expect(r).toMatchObject({ ok: true, entry: dirOf() });
  expect(spawnImpl.calls).toHaveLength(1);
  const c = spawnImpl.calls[0];
  expect(c.cmd).toBe('msiexec');
  expect(c.args).toEqual(['/a', path.join(dirOf(), 'T.msi'), '/qn', `TARGETDIR=${dirOf()}`]);
  expect(c.opts.shell).toBeFalsy();
});

test('checksum mismatch deletes download, extracts nothing', async () => {
  const spawnImpl = fakeSpawn();
  const r = await ensureInstalled(opts({ platform: 'win32', spawnImpl, fetchImpl: okFetch(Buffer.from('evil')) }));
  expect(r).toEqual({ ok: false, reason: 'checksum-mismatch' });
  expect(spawnImpl).not.toHaveBeenCalled();
  expect(fs.readdirSync(dirOf())).toEqual([]);
});

test('download-failed: network error, non-2xx, throwing fs write', async () => {
  let r = await ensureInstalled(opts({ platform: 'linux', fetchImpl: vi.fn(async () => { throw new Error('net'); }) }));
  expect(r).toEqual({ ok: false, reason: 'download-failed' });
  r = await ensureInstalled(opts({ platform: 'linux', fetchImpl: vi.fn(async () => ({ ok: false, status: 404 })) }));
  expect(r).toEqual({ ok: false, reason: 'download-failed' });
  const fsImpl = { ...fs, writeSync: () => { throw new Error('ENOSPC'); } };
  r = await ensureInstalled(opts({ platform: 'linux', fsImpl }));
  expect(r).toEqual({ ok: false, reason: 'download-failed' });
  expect(fs.existsSync(path.join(dirOf(), 'T.AppImage.part'))).toBe(false);
});

test('extract-failed clears dir and writes no .verified', async () => {
  const r = await ensureInstalled(opts({ platform: 'win32', spawnImpl: fakeSpawn(() => 1603) }));
  expect(r).toEqual({ ok: false, reason: 'extract-failed' });
  expect(fs.readdirSync(dirOf())).toEqual([]);
});

test('reuse: verified install skips download', async () => {
  await ensureInstalled(opts({ platform: 'linux' }));
  const fetchImpl = okFetch();
  const r = await ensureInstalled(opts({ platform: 'linux', fetchImpl }));
  expect(r.ok).toBe(true);
  expect(fetchImpl).not.toHaveBeenCalled();
});

test('unsupported platform', async () => {
  const r = await ensureInstalled(opts({ platform: 'freebsd' }));
  expect(r).toEqual({ ok: false, reason: 'unsupported-platform' });
});

test('stale .part is removed, never resumed', async () => {
  fs.mkdirSync(dirOf(), { recursive: true });
  fs.writeFileSync(path.join(dirOf(), 'T.AppImage.part'), 'STALE-PREFIX');
  const r = await ensureInstalled(opts({ platform: 'linux' }));
  expect(r.ok).toBe(true);
  expect(fs.readFileSync(path.join(dirOf(), 'T.AppImage'))).toEqual(BODY);
});

test('concurrent calls download once', async () => {
  const fetchImpl = okFetch();
  const [a, b] = await Promise.all([
    ensureInstalled(opts({ platform: 'linux', fetchImpl })),
    ensureInstalled(opts({ platform: 'linux', fetchImpl })),
  ]);
  expect(a).toEqual(b);
  expect(a.ok).toBe(true);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

test('isInstalled: marker-only, read-only, never throws', async () => {
  const base = { pin: PIN, home, arch: 'x64', platform: 'linux' };
  expect(isInstalled(base)).toEqual({ installed: false, tag: 'v9.9.9' });
  expect(fs.existsSync(path.join(home, '.claude'))).toBe(false);
  expect(isInstalled({ ...base, platform: 'aix' })).toEqual({ installed: false, tag: 'v9.9.9' });
  await ensureInstalled(opts({ platform: 'linux' }));
  expect(isInstalled(base)).toEqual({ installed: true, tag: 'v9.9.9', dir: dirOf(), entry: path.join(dirOf(), 'T.AppImage') });
  fs.writeFileSync(path.join(dirOf(), '.verified'), 'stale');
  expect(isInstalled(base)).toEqual({ installed: false, tag: 'v9.9.9' });
  expect(isInstalled({ ...base, fsImpl: { readFileSync: () => { throw new Error('EACCES'); } } })).toEqual({ installed: false, tag: 'v9.9.9' });
  fs.mkdirSync(path.join(home, '.claude/session-manager/freefall/v9.9.9'), { recursive: true });
  fs.writeFileSync(path.join(dirOf(), '.verified'), SHA);
  expect(isInstalled({ ...base, platform: 'darwin', arch: 'arm64', osRelease: '23.0.0' })).toEqual({ installed: false, tag: null });
});

test('darwin with a pin that lists no Mac kernel: ensureInstalled never downloads, mounts or copies; mac-embedded-kernel-pending', async () => {
  const fetchImpl = okFetch();
  const spawnImpl = fakeSpawn();
  const r = await ensureInstalled(opts({ platform: 'darwin', arch: 'arm64', osRelease: '23.0.0', fetchImpl, spawnImpl }));
  expect(r).toEqual({ ok: false, reason: 'mac-embedded-kernel-pending' });
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(spawnImpl).not.toHaveBeenCalled();
  expect(fs.existsSync(path.join(home, '.claude'))).toBe(false);
});

test('darwin with a pin that lists no Mac kernel: isInstalled is false even with a pre-seeded .verified marker', () => {
  fs.mkdirSync(dirOf(), { recursive: true });
  fs.writeFileSync(path.join(dirOf(), '.verified'), SHA);
  expect(isInstalled({ pin: PIN, home, platform: 'darwin', arch: 'arm64', osRelease: '23.0.0' })).toEqual({ installed: false, tag: null });
});

describe('darwin with a pin that lists the Mac kernel', () => {
  const { layoutFor } = require('../smArchiveLayout.cjs');
  const MAC = layoutFor('darwin-arm64');
  const MAC_PIN = {
    ...PIN, kernelSource: 'sm', smRepo: 'acme/sm', smReleaseTag: 'sm-mac', smSupervisedDrive: true,
    smAssets: { 'darwin-arm64': { name: MAC.asset, sha256: SHA } },
  };
  const macDir = () => path.join(home, '.claude/session-manager/desktop/sm-mac');
  const macOpts = (o) => opts({ pin: MAC_PIN, platform: 'darwin', arch: 'arm64', osRelease: '23.0.0', ...o });
  /** Fake tar: -xf writes every contract entry under the -C dir. */
  const macTar = () => fakeSpawn((_cmd, args) => {
    if (args[0] === '-xf') {
      for (const e of MAC.entries) {
        const f = path.join(args[3], e);
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, 'bin');
      }
    }
    return 0;
  });

  test('downloads, verifies, extracts with tar, then reports installed with kernelSource sm', async () => {
    const fetchImpl = okFetch();
    const spawnImpl = macTar();
    expect(isInstalled(macOpts())).toEqual({ installed: false, tag: 'sm-mac' });
    const r = await ensureInstalled(macOpts({ fetchImpl, spawnImpl }));
    expect(r).toEqual({ ok: true, tag: 'sm-mac', dir: macDir(), entry: macDir(), kernelSource: 'sm' });
    expect(fetchImpl.mock.calls.map((c) => c[0])).toEqual(['https://github.com/acme/sm/releases/download/sm-mac/sm-desktop-darwin-arm64.tar.gz']);
    const art = path.join(macDir(), 'sm-desktop-darwin-arm64.tar.gz');
    expect(spawnImpl.calls.map((c) => [c.cmd, c.args])).toEqual([['tar', ['-tf', art]], ['tar', ['-xf', art, '-C', macDir()]]]);
    expect(isInstalled(macOpts())).toEqual({ installed: true, tag: 'sm-mac', dir: macDir(), entry: macDir(), kernelSource: 'sm' });
  });

  test('checksum mismatch: nothing extracted, not installed', async () => {
    const spawnImpl = macTar();
    expect(await ensureInstalled(macOpts({ spawnImpl, fetchImpl: okFetch(Buffer.from('evil')) }))).toEqual({ ok: false, reason: 'checksum-mismatch' });
    expect(spawnImpl).not.toHaveBeenCalled();
    expect(fs.readdirSync(macDir())).toEqual([]);
    expect(isInstalled(macOpts()).installed).toBe(false);
  });

  test.each([
    ['mac-intel-unsupported', { arch: 'x64' }],
    ['mac-os-too-old', { osRelease: '22.6.0' }],
    ['mac-embedded-kernel-pending', { pin: { ...MAC_PIN, smSupervisedDrive: false } }],
  ])('refused Mac never downloads: %s', async (reason, over) => {
    fs.mkdirSync(macDir(), { recursive: true });
    fs.writeFileSync(path.join(macDir(), '.verified'), SHA);
    const fetchImpl = okFetch();
    expect(await ensureInstalled(macOpts({ fetchImpl, ...over }))).toEqual({ ok: false, reason });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(isInstalled(macOpts(over))).toEqual({ installed: false, tag: null });
  });

  test('the shipped lock file downloads the Mac asset on darwin-arm64 and refuses bytes that miss its digest', async () => {
    const fetchImpl = okFetch();
    expect(await ensureInstalled(macOpts({ pin: undefined, fetchImpl }))).toEqual({ ok: false, reason: 'checksum-mismatch' });
    expect(fetchImpl.mock.calls.map((c) => c[0])).toEqual(['https://github.com/StanislavBG/claude-code-session-manager/releases/download/desktop-kernel-v0.3.0-sd4/sm-desktop-darwin-arm64.tar.gz']);
  });
});

describe('walkSafeLinks', () => {
  const tree = () => {
    const d = path.join(home, 'x');
    fs.mkdirSync(path.join(d, 'python/bin'), { recursive: true });
    fs.mkdirSync(path.join(d, 'share/a'), { recursive: true });
    fs.writeFileSync(path.join(d, 'python/bin/python3.13'), '');
    fs.writeFileSync(path.join(d, 'share/a/y'), '');
    return d;
  };
  test('in-tree relative file link accepted', () => {
    const d = tree();
    fs.symlinkSync('python3.13', path.join(d, 'python/bin/python3'));
    expect(() => walkSafeLinks(fs, d)).not.toThrow();
  });
  test('in-tree link via ../ accepted', () => {
    const d = tree();
    fs.symlinkSync('../../share/a/y', path.join(d, 'python/bin/t'));
    expect(() => walkSafeLinks(fs, d)).not.toThrow();
  });
  test('absolute-target link rejected', () => {
    const d = tree();
    fs.symlinkSync(path.join(d, 'share/a/y'), path.join(d, 'python/bin/abs'));
    expect(() => walkSafeLinks(fs, d)).toThrow('unsafe symlink in archive: python/bin/abs');
  });
  test('../../ escaping link rejected', () => {
    const d = tree();
    fs.symlinkSync('../../../etc', path.join(d, 'python/bin/esc'));
    expect(() => walkSafeLinks(fs, d)).toThrow('unsafe symlink in archive: python/bin/esc');
  });
  test('link to dir accepted and not descended', () => {
    const d = tree();
    fs.symlinkSync('../share', path.join(d, 'python/sh'));
    const spy = { ...fs, readdirSync: vi.fn((p) => fs.readdirSync(p)), lstatSync: fs.lstatSync, readlinkSync: fs.readlinkSync };
    expect(() => walkSafeLinks(spy, d)).not.toThrow();
    expect(spy.readdirSync.mock.calls.map((c) => c[0])).not.toContain(path.join(d, 'python/sh'));
  });
  test('unreadable link rejected', () => {
    const d = tree();
    fs.symlinkSync('python3.13', path.join(d, 'python/bin/python3'));
    const f = { ...fs, readdirSync: fs.readdirSync, lstatSync: fs.lstatSync, readlinkSync: () => { throw new Error('EIO'); } };
    expect(() => walkSafeLinks(f, d)).toThrow('unsafe symlink in archive: python/bin/python3');
  });
  test('chained links lexically in-tree but escaping on disk rejected', () => {
    const d = tree();
    fs.mkdirSync(path.join(home, 'etc'));
    fs.symlinkSync('../share', path.join(d, 'python/sh'));
    fs.symlinkSync('sh/../../etc', path.join(d, 'python/q'));
    expect(() => walkSafeLinks(fs, d)).toThrow('unsafe symlink in archive: python/q');
  });
  test('dangling in-tree link rejected', () => {
    const d = tree();
    fs.symlinkSync('missing', path.join(d, 'python/bin/gone'));
    expect(() => walkSafeLinks(fs, d)).toThrow('unsafe symlink in archive: python/bin/gone');
  });
  test('real nested in-tree chain accepted', () => {
    const d = tree();
    fs.symlinkSync('../share', path.join(d, 'python/sh'));
    fs.symlinkSync('../sh/a/y', path.join(d, 'python/bin/via'));
    fs.symlinkSync('via', path.join(d, 'python/bin/via2'));
    expect(() => walkSafeLinks(fs, d)).not.toThrow();
  });
});

test('sm install end to end: real tar with an escaping chained link -> extract-failed', async () => {
  const { spawn, execFileSync } = require('node:child_process');
  const { layoutFor } = require('../smArchiveLayout.cjs');
  const src = path.join(home, 'src');
  fs.mkdirSync(path.join(src, 'python/bin'), { recursive: true });
  fs.mkdirSync(path.join(src, 'share'));
  fs.symlinkSync('../share', path.join(src, 'python/sh'));
  fs.symlinkSync('sh/../../etc', path.join(src, 'python/q'));
  const tarPath = path.join(home, 'a.tar');
  execFileSync('tar', ['-cf', tarPath, '-C', src, 'python', 'share']);
  const body = fs.readFileSync(tarPath);
  const sha = crypto.createHash('sha256').update(body).digest('hex');
  const name = layoutFor('linux-x64').asset;
  const pin = { ...PIN, kernelSource: 'sm', smRepo: 'acme/sm', smReleaseTag: 'sm1', smAssets: { 'linux-x64': { name, sha256: sha } } };
  const r = await ensureInstalled({ pin, home, platform: 'linux', arch: 'x64', fetchImpl: okFetch(body), spawnImpl: spawn });
  expect(r).toEqual({ ok: false, reason: 'extract-failed' });
  expect(console.warn).toHaveBeenCalledWith('[freefallInstall] extract-failed: unsafe symlink in archive: python/q');
  expect(fs.existsSync(path.join(home, '.claude/session-manager/desktop/sm1/.verified'))).toBe(false);
});

test('outside(): only real .. segments or absolute rels leave the base', () => {
  for (const r of ['..', '../x', `..${path.sep}x`, '/abs']) expect(outside(r)).toBe(true);
  for (const r of ['..foo', 'a/..b', '..foo/x', '']) expect(outside(r)).toBe(false);
});

test('escapes(): archive entry ..foo/x accepted, ../x and ..\\x rejected', () => {
  const d = path.join(os.tmpdir(), 'ff-esc');
  expect(escapes(d, '..foo/x')).toBe(false);
  expect(escapes(d, '../x')).toBe(true);
  expect(escapes(d, '..\\x')).toBe(true);
});

test('walkSafeLinks: link to in-tree ..foo dir accepted, ../x escaping link rejected', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-dd-'));
  fs.mkdirSync(path.join(d, '..foo'));
  fs.symlinkSync('..foo', path.join(d, 'ok'));
  expect(() => walkSafeLinks(fs, d)).not.toThrow();
  fs.symlinkSync('../x', path.join(d, 'bad'));
  expect(() => walkSafeLinks(fs, d)).toThrow('unsafe symlink in archive: bad');
  fs.rmSync(d, { recursive: true, force: true });
});
