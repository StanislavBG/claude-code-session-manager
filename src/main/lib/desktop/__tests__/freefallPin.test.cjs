/**
 * freefallPin.test.cjs — lock reader + per-OS asset pick for the pinned
 * FreeFall release. Run: timeout 120 npx vitest run src/main/lib/desktop/__tests__/freefallPin.test.cjs
 */
'use strict';

import { test, expect, describe, beforeAll, afterAll } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readPin, assetFor, validatePin, smUinputInputOf, macRefusal } = require('../freefallPin.cjs');

const TOOLS = ['freefall_observe', 'freefall_run_task', 'freefall_task_status', 'freefall_tasks',
  'freefall_act', 'freefall_point', 'freefall_decide', 'freefall_stop', 'freefall_set_mode'];
const FIXTURE = {
  repo: 'acme/tool',
  tag: 'v9.9.9',
  publishedAt: '2030-01-01T00:00:00Z',
  protocol: 'v1',
  mcpTools: TOOLS,
  assets: {
    'linux-x64': { name: 'T-linux.AppImage', sha256: 'a'.repeat(64) },
    'darwin-arm64': { name: 'T-mac.dmg', sha256: 'b'.repeat(64) },
    'win32-x64': { name: 'T-win.msi', sha256: 'c'.repeat(64) },
  },
};

let dir;
beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffpin-')); });
afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });
function write(name, content) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content));
  return p;
}
const clone = () => JSON.parse(JSON.stringify(FIXTURE));

describe('readPin', () => {
  test('reads a valid fixture', () => {
    expect(readPin(write('ok.json', FIXTURE))).toEqual(FIXTURE);
  });
  test('shipped lock has the right shape, tools and URL', () => {
    const pin = readPin();
    expect(Object.keys(pin).sort()).toEqual(['assets', 'kernelSource', 'mcpTools', 'protocol', 'publishedAt', 'repo', 'smAssets', 'smReleaseTag', 'smRepo', 'smSupervisedDrive', 'smUinputInput', 'tag']);
    expect(pin.mcpTools).toEqual(TOOLS);
    expect(Object.keys(pin.assets).sort()).toEqual(['darwin-arm64', 'linux-x64', 'win32-x64']);
    expect(Object.keys(pin.smAssets).sort()).toEqual(['darwin-arm64', 'linux-x64', 'win32-x64']);
    expect(pin).toMatchObject({ kernelSource: 'sm', smRepo: 'StanislavBG/claude-code-session-manager', smReleaseTag: 'desktop-kernel-v0.3.0-sd4', smSupervisedDrive: true, smUinputInput: true });
    expect(assetFor(pin, 'linux', 'x64').url).toBe('https://github.com/StanislavBG/claude-code-session-manager/releases/download/desktop-kernel-v0.3.0-sd4/sm-desktop-linux-x64.tar.gz');
    // upstream path, on an explicit upstream fixture pin built from the shipped upstream fields
    const { kernelSource, smRepo, smReleaseTag, smAssets, smSupervisedDrive, smUinputInput, ...up } = pin;
    const a = assetFor(up, 'linux', 'x64');
    expect(a.url).toBe(`https://github.com/${up.repo}/releases/download/${up.tag}/${up.assets['linux-x64'].name}`);
  });
  test('63-char sha256 throws naming the field', () => {
    const b = clone(); b.assets['linux-x64'].sha256 = 'a'.repeat(63);
    expect(() => readPin(write('sha.json', b))).toThrow(/sha256/);
  });
  test('extra key throws', () => {
    const b = clone(); b.extra = 1;
    expect(() => readPin(write('extra.json', b))).toThrow(/extra/);
  });
  test("asset name '../evil' throws", () => {
    const b = clone(); b.assets['linux-x64'].name = '../evil';
    expect(() => readPin(write('evil.json', b))).toThrow(/name/);
  });
  test('bad tag throws', () => {
    const b = clone(); b.tag = 'latest';
    expect(() => readPin(write('tag.json', b))).toThrow(/tag/);
  });
  test('missing file throws naming the path', () => {
    const p = path.join(dir, 'nope.json');
    expect(() => readPin(p)).toThrow(p);
  });
  test('invalid JSON throws naming the path', () => {
    const p = write('bad.json', '{not json');
    expect(() => readPin(p)).toThrow(p);
  });
});

describe('assetFor', () => {
  test('computes url from the fixture', () => {
    const a = assetFor(FIXTURE, 'darwin', 'arm64');
    expect(a).toEqual({
      name: FIXTURE.assets['darwin-arm64'].name,
      sha256: FIXTURE.assets['darwin-arm64'].sha256,
      url: `https://github.com/${FIXTURE.repo}/releases/download/${FIXTURE.tag}/${FIXTURE.assets['darwin-arm64'].name}`,
    });
  });
  test('returns null for unsupported or non-string inputs', () => {
    expect(assetFor(FIXTURE, 'darwin', 'x64')).toBeNull();
    expect(assetFor(FIXTURE, 'freebsd', 'x64')).toBeNull();
    expect(assetFor(FIXTURE, null, 'x64')).toBeNull();
    expect(assetFor(FIXTURE, 'linux', 64)).toBeNull();
    expect(assetFor(FIXTURE, {}, [])).toBeNull();
    expect(assetFor(FIXTURE, 'toString', '')).toBeNull();
    expect(assetFor({ ...FIXTURE, assets: undefined }, 'linux', 'x64')).toBeNull();
    expect(assetFor(null, 'linux', 'x64')).toBeNull();
  });
});

describe('validatePin', () => {
  const good = readPin();
  test('accepts the shipped lock', () => {
    expect(validatePin(good).ok).toBe(true);
  });
  test('rejects an sm lock without the Mac asset', () => {
    const { 'darwin-arm64': _mac, ...smAssets } = good.smAssets;
    const r = validatePin({ ...good, smAssets });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/smAssets\.darwin-arm64/);
  });
  test('rejects empty publishedAt with a field message', () => {
    const r = validatePin({ ...good, publishedAt: '' });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/publishedAt/);
  });
});

test('smSupervisedDrive: optional boolean, true only with an sm kernel', () => {
  const { smSupervisedDriveOf } = require('../freefallPin.cjs');
  expect(smSupervisedDriveOf({ kernelSource: 'sm', smSupervisedDrive: true })).toBe(true);
  expect(smSupervisedDriveOf({ kernelSource: 'sm' })).toBe(false);
  expect(smSupervisedDriveOf({ smSupervisedDrive: true })).toBe(false);
  expect(smSupervisedDriveOf(null)).toBe(false);
  const { readPin, validatePin } = require('../freefallPin.cjs');
  const base = readPin();
  expect(validatePin({ ...base, smSupervisedDrive: true }).ok).toBe(true);
  expect(validatePin({ ...base, smSupervisedDrive: 'yes' }).ok).toBe(false);
});

describe('smUinputInputOf', () => {
  test('true only for sm pins with smUinputInput === true', () => {
    expect(smUinputInputOf({ kernelSource: 'sm', smUinputInput: true })).toBe(true);
    expect(smUinputInputOf({ kernelSource: 'sm' })).toBe(false);
    expect(smUinputInputOf({ kernelSource: 'upstream', smUinputInput: true })).toBe(false);
    expect(smUinputInputOf(null)).toBe(false);
  });
});

describe('macRefusal', () => {
  const PIN = { kernelSource: 'sm', smSupervisedDrive: true, smAssets: { 'darwin-arm64': { name: 'sm-desktop-darwin-arm64.tar.gz', sha256: 'd'.repeat(64) } } };
  const mac = (o) => macRefusal({ platform: 'darwin', arch: 'arm64', osRelease: '23.0.0', pin: PIN, ...o });
  test('null off darwin, whatever the rest says', () => {
    for (const platform of ['linux', 'win32']) expect(macRefusal({ platform, arch: 'x64', osRelease: '5.0.0', pin: null })).toBeNull();
  });
  test('Intel Mac refused, whatever the OS and pin', () => {
    expect(mac({ arch: 'x64' })).toBe('mac-intel-unsupported');
    expect(mac({ arch: 'x64', osRelease: '20.0.0', pin: null })).toBe('mac-intel-unsupported');
  });
  test('Darwin major below 23 (macOS 14) refused; 23 and later allowed', () => {
    expect(mac({ osRelease: '22.6.0' })).toBe('mac-os-too-old');
    expect(mac({ osRelease: '9.8.0' })).toBe('mac-os-too-old');
    expect(mac()).toBeNull();
    expect(mac({ osRelease: '25.1.0' })).toBeNull();
  });
  test('pending unless an sm pin lists darwin-arm64 with supervised drive', () => {
    const pending = 'mac-embedded-kernel-pending';
    expect(mac({ pin: null })).toBe(pending);
    expect(mac({ pin: { ...PIN, kernelSource: 'upstream' } })).toBe(pending);
    expect(mac({ pin: { ...PIN, smAssets: {} } })).toBe(pending);
    expect(mac({ pin: { ...PIN, smAssets: undefined } })).toBe(pending);
    expect(mac({ pin: { ...PIN, smSupervisedDrive: false } })).toBe(pending);
  });
  test('the shipped lock file allows darwin-arm64 on macOS 14 and still refuses Intel', () => {
    expect(mac({ pin: readPin() })).toBeNull();
    expect(mac({ pin: readPin(), arch: 'x64' })).toBe('mac-intel-unsupported');
  });
});
