/**
 * smKernel.test.cjs — kernelSource 'sm' vs 'upstream' on linux and win32:
 * pin schema, install dir/marker, tar extract safety, runtime spawn + env, refusals.
 * Run: timeout 120 npx vitest run src/main/lib/desktop/__tests__/smKernel.test.cjs
 */
'use strict';

import { test, expect, beforeEach, afterEach, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { validatePin, assetFor, readPin } = require('../freefallPin.cjs');
const { ensureInstalled, isInstalled } = require('../freefallInstall.cjs');
const { createFreefallRuntime, smKernelEnv } = require('../freefallRuntime.cjs');
const { refusalText } = require('../desktopContract.cjs');
const { targetsFor } = require('../desktopCleanup.cjs');

const BODY = Buffer.from('fake-sm-asset');
const SHA = crypto.createHash('sha256').update(BODY).digest('hex');
const FAKE = 'a'.repeat(64);
const UPSTREAM = {
  repo: 'acme/tool', tag: 'v9.9.9', protocol: 'v1', publishedAt: 'x', mcpTools: [],
  assets: { 'linux-x64': { name: 'T.AppImage', sha256: SHA }, 'win32-x64': { name: 'T.msi', sha256: SHA } },
};
const SM = {
  ...UPSTREAM, kernelSource: 'sm', smRepo: 'acme/sm', smReleaseTag: 'desktop-v9.9.9',
  smAssets: {
    'linux-x64': { name: 'sm-desktop-linux-x64.tar.gz', sha256: SHA },
    'win32-x64': { name: 'sm-desktop-windows-x64.zip', sha256: SHA },
    'darwin-arm64': { name: 'sm-desktop-darwin-arm64.tar.gz', sha256: SHA },
  },
};
const { layoutFor } = require('../smArchiveLayout.cjs');
const ENTRIES = { linux: layoutFor('linux-x64').entries, win32: layoutFor('win32-x64').entries };
const BINS = { linux: ['sm-desktop-brain', 'sm-desktop-linux'], win32: ['sm-desktop-brain.cmd', 'sm-desktop-windows.exe'] };

let home;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'smk-')); vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); vi.restoreAllMocks(); });

const okFetch = () => vi.fn(async () => ({ ok: true, status: 200, arrayBuffer: async () => BODY }));
/** Fake tar: -tf prints `list`; -xf writes `files` (and symlinks) under -C dir, exits `xCode`. */
function fakeTar({ list = ['sm-desktop-brain'], files = null, link = null, tCode = 0, xCode = 0, platform = 'linux' } = {}) {
  const calls = [];
  const fn = vi.fn((cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const c = new EventEmitter();
    c.stdout = new EventEmitter();
    setImmediate(() => {
      if (args[0] === '-tf') { c.stdout.emit('data', list.join('\n')); c.emit('close', tCode); return; }
      const dir = args[args.indexOf('-C') + 1];
      for (const f of files || ENTRIES[platform]) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), 'bin'); }
      if (link) fs.symlinkSync('/etc/passwd', path.join(dir, link));
      c.emit('close', xCode);
    });
    return c;
  });
  fn.calls = calls;
  return fn;
}
const smDir = () => path.join(home, '.claude/session-manager/desktop', SM.smReleaseTag);
const upDir = () => path.join(home, '.claude/session-manager/freefall', UPSTREAM.tag);

test('ac-1 schema: upstream default unchanged; sm requires repo, tag, every asset with exact names', () => {
  expect(validatePin(UPSTREAM).ok).toBe(true);
  expect(validatePin(SM).ok).toBe(true);
  expect(validatePin({ ...UPSTREAM, kernelSource: 'upstream' }).ok).toBe(true);
  const { smRepo, ...noRepo } = SM;
  expect(validatePin(noRepo).error).toMatch(/smRepo/);
  const { smReleaseTag, ...noTag } = SM;
  expect(validatePin(noTag).error).toMatch(/smReleaseTag/);
  expect(validatePin({ ...SM, smAssets: { 'linux-x64': SM.smAssets['linux-x64'] } }).error).toMatch(/win32-x64/);
  expect(validatePin({ ...SM, smAssets: { ...SM.smAssets, 'linux-x64': { name: 'x.tar.gz', sha256: FAKE } } }).error).toMatch(/sm-desktop-linux-x64\.tar\.gz/);
  expect(validatePin({ ...SM, extra: 1 }).ok).toBe(false);
  expect(validatePin({ ...SM, kernelSource: 'other' }).ok).toBe(false);
  const shipped = readPin();
  expect(shipped.kernelSource).toBe('sm');
  expect(shipped.smReleaseTag).toBe('desktop-kernel-v0.3.0-sd4');
  expect(shipped.smSupervisedDrive).toBe(true);
});

test('ac-1 assetFor: sm urls on SM release; upstream unchanged', () => {
  expect(assetFor(SM, 'linux', 'x64').url).toBe('https://github.com/acme/sm/releases/download/desktop-v9.9.9/sm-desktop-linux-x64.tar.gz');
  expect(assetFor(SM, 'win32', 'x64').url).toBe('https://github.com/acme/sm/releases/download/desktop-v9.9.9/sm-desktop-windows-x64.zip');
  expect(assetFor(UPSTREAM, 'linux', 'x64').url).toBe('https://github.com/acme/tool/releases/download/v9.9.9/T.AppImage');
});

for (const platform of ['linux', 'win32']) {
  test(`ac-2/3/7 ${platform} sm happy path: tar argv, SM dir, marker per source`, async () => {
    const spawnImpl = fakeTar({ list: BINS[platform], platform });
    const r = await ensureInstalled({ platform, arch: 'x64', pin: SM, home, fetchImpl: okFetch(), spawnImpl });
    expect(r).toEqual({ ok: true, tag: SM.smReleaseTag, dir: smDir(), entry: smDir(), kernelSource: 'sm' });
    const art = path.join(smDir(), SM.smAssets[`${platform}-x64`].name);
    expect(spawnImpl.calls.map((c) => [c.cmd, c.args])).toEqual([['tar', ['-tf', art]], ['tar', ['-xf', art, '-C', smDir()]]]);
    for (const c of spawnImpl.calls) expect(c.opts.shell).toBeUndefined();
    expect(fs.readFileSync(path.join(smDir(), '.verified'), 'utf8')).toBe(SHA);
    expect(isInstalled({ platform, arch: 'x64', pin: SM, home }).installed).toBe(true);
    // Flip the fixture lock: upstream marker is a different one, not installed.
    expect(isInstalled({ platform, arch: 'x64', pin: UPSTREAM, home }).installed).toBe(false);
    // Second call short-circuits on the marker.
    const again = await ensureInstalled({ platform, arch: 'x64', pin: SM, home, fetchImpl: okFetch(), spawnImpl: fakeTar() });
    expect(again.ok).toBe(true);
  });

  test(`ac-2/7 ${platform} upstream marker does not satisfy sm`, () => {
    fs.mkdirSync(upDir(), { recursive: true });
    fs.writeFileSync(path.join(upDir(), '.verified'), SHA);
    expect(isInstalled({ platform, arch: 'x64', pin: UPSTREAM, home }).installed).toBe(true);
    expect(isInstalled({ platform, arch: 'x64', pin: SM, home })).toEqual({ installed: false, tag: SM.smReleaseTag });
  });

  test(`ac-2 ${platform} sm checksum-mismatch, artifact-missing, no .part`, async () => {
    const bad = vi.fn(async () => ({ ok: true, status: 200, arrayBuffer: async () => Buffer.from('other') }));
    expect(await ensureInstalled({ platform, arch: 'x64', pin: SM, home, fetchImpl: bad, spawnImpl: fakeTar() })).toEqual({ ok: false, reason: 'checksum-mismatch' });
    const nf = vi.fn(async () => ({ ok: false, status: 404 }));
    expect(await ensureInstalled({ platform, arch: 'x64', pin: SM, home, fetchImpl: nf, spawnImpl: fakeTar() })).toEqual({ ok: false, reason: 'artifact-missing' });
    expect(fs.readdirSync(smDir()).filter((n) => n.endsWith('.part'))).toEqual([]);
  });

  test(`ac-2 ${platform} sm single-flight`, async () => {
    const fetchImpl = okFetch();
    const o = { platform, arch: 'x64', pin: SM, home, fetchImpl, spawnImpl: fakeTar({ platform }) };
    const [a, b] = await Promise.all([ensureInstalled(o), ensureInstalled(o)]);
    expect(a).toEqual(b);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  const failCases = {
    'escaping entry': { list: ['../evil'] },
    'absolute entry': { list: ['/etc/evil'] },
    symlink: { link: 'ln' },
    'tar list exit': { tCode: 2 },
    'tar extract exit': { xCode: 2 },
    'missing brain': { files: ENTRIES[platform].filter((e) => e !== BINS[platform][0]) },
    'missing client': { files: ENTRIES[platform].filter((e) => e !== BINS[platform][1]) },
    'missing python': { files: ENTRIES[platform].slice(0, 2) },
  };
  for (const [name, cfg] of Object.entries(failCases)) {
    test(`ac-3 ${platform} ${name} → extract-failed, dir cleared`, async () => {
      const r = await ensureInstalled({ platform, arch: 'x64', pin: SM, home, fetchImpl: okFetch(), spawnImpl: fakeTar({ platform, ...cfg }) });
      expect(r).toEqual({ ok: false, reason: 'extract-failed' });
      expect(fs.readdirSync(smDir())).toEqual([]);
    });
  }
}

test('ac-5 arm refusals under sm, verbatim text', async () => {
  expect(await ensureInstalled({ platform: 'win32', arch: 'arm64', pin: SM, home, fetchImpl: okFetch(), spawnImpl: fakeTar() })).toEqual({ ok: false, reason: 'unsupported-windows-arm' });
  expect(await ensureInstalled({ platform: 'linux', arch: 'arm64', pin: SM, home, fetchImpl: okFetch(), spawnImpl: fakeTar() })).toEqual({ ok: false, reason: 'unsupported-linux-arm' });
  expect(refusalText('unsupported-windows-arm')).toBe('Desktop control is not available on Windows on ARM.');
  expect(refusalText('unsupported-linux-arm')).toBe('Desktop control is not available on Linux ARM yet.');
});

test('ac-6 cleanup targets include the SM desktop dir', () => {
  for (const p of ['linux', 'win32', 'darwin']) expect(targetsFor(p, '/h')).toContain(path.join('/h', '.claude', 'session-manager', 'desktop'));
});

const ENV_KEYS = ['SM_DESKTOP_HOME', 'FREEFALL_APP_ID', 'FREEFALL_CONFIG', 'FREEFALL_DATA_DIR', 'FREEFALL_INSTALL_DIR', 'FREEFALL_MODELS_DIR', 'FREEFALL_MCP_TOKEN', 'FREEFALL_KEYCHAIN_SERVICE', 'FREEFALL_PYTHON', 'FREEFALL_CLIENT'];

for (const platform of ['linux', 'win32']) {
  for (const source of ['sm', 'upstream']) {
    test(`ac-4/7 ${platform} ${source} runtime spawns the right binaries and env`, async () => {
      const prev = process.env.FREEFALL_DATA_DIR;
      process.env.FREEFALL_DATA_DIR = '/user/own';
      process.env.FREEFALL_STRAY = 'x';
      try {
        const dir = '/fx/k';
        const inst = source === 'sm' ? { ok: true, tag: 't', dir, entry: dir, kernelSource: 'sm' } : { ok: true, tag: 't', dir, entry: '/fx/k/T.AppImage' };
        const spawns = [];
        let listening = false;
        const rt = createFreefallRuntime({
          platform, home: '/h',
          install: async () => inst,
          isInstalled: () => ({ installed: true, tag: 't' }),
          settings: () => ({ provider: 'ollama:m' }),
          spawnImpl: (cmd, args, opts) => {
            const c = new EventEmitter(); c.pid = 1; c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
            spawns.push({ cmd, args, opts, c });
            if (spawns.length === 1) listening = true; else setImmediate(() => c.emit('exit', 0));
            return c;
          },
          connectProbe: async () => listening,
          isPortFree: async () => true,
          findFile: async (d, n) => `${d}/py/${n}`,
          kill: () => {}, sleep: async () => {}, now: () => 0,
        });
        const r = await rt.runTask({ text: 'hi', mode: 'guide' });
        expect(r.ok).toBe(true);
        const [brain, client] = spawns;
        if (source === 'sm') {
          if (platform === 'win32') {
            expect(brain.cmd).toBe(path.join(dir, 'python', 'python.exe'));
            expect(brain.args.slice(2, 5)).toEqual(['serve', '--host', '127.0.0.1']);
          } else {
            expect(brain.cmd).toBe(path.join(dir, 'sm-desktop-brain'));
            expect(brain.args.slice(0, 3)).toEqual(['serve', '--host', '127.0.0.1']);
          }
          expect(brain.opts.env.PYTHONPATH).toBe(path.join(dir, 'brain', 'site-packages'));
          expect(client.cmd).toBe(path.join(dir, platform === 'win32' ? 'sm-desktop-windows.exe' : 'sm-desktop-linux'));
          expect(client.args[0]).toBe('--brain');
          for (const s of [brain, client]) {
            const keys = Object.keys(s.opts.env).filter((k) => k.startsWith('FREEFALL_')).sort();
            const want = [...ENV_KEYS.filter((k) => k.startsWith('FREEFALL_')), 'FREEFALL_OWNER_TOKEN', ...(s === client ? ['FREEFALL_OWNER_BRAIN'] : [])].sort();
            expect(keys).toEqual(want);
            expect(s.opts.env.FREEFALL_DATA_DIR).toBe(path.join('/h', '.claude', 'session-manager', 'desktop', 'data'));
            expect(s.opts.env.FREEFALL_INSTALL_DIR).toBe(dir);
            expect(s.opts.env.FREEFALL_STRAY).toBeUndefined();
            expect(s.opts.env.SM_DESKTOP_HOME).toBe(path.join('/h', '.claude', 'session-manager', 'desktop'));
          }
          expect(Object.keys(smKernelEnv({ platform, home: '/h', dir, token: 't' })).sort()).toEqual([...ENV_KEYS].sort());
        } else {
          expect(brain.cmd).not.toMatch(/sm-desktop/);
          expect(client.cmd).not.toMatch(/sm-desktop/);
        }
      } finally {
        if (prev === undefined) delete process.env.FREEFALL_DATA_DIR; else process.env.FREEFALL_DATA_DIR = prev;
        delete process.env.FREEFALL_STRAY;
      }
    });
  }
}
