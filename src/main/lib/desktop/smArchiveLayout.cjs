// @ts-check
/**
 * smArchiveLayout.cjs — THE archive contract for SM's own desktop kernel
 * (sm-desktop-<os>-<arch>). desktop-kernel.yml packs it, freefallPin names
 * the asset, freefallInstall checks the entries, freefallRuntime spawns from
 * it. Nobody keeps their own copy. Pure data, no I/O.
 * Design: session-manager-operations/architecture/desktop-control-embedded.md
 */
'use strict';

/**
 * @typedef {{ key:string, os:string, arch:string, asset:string, format:'tar.gz'|'zip',
 *   client:string, brain:string, python:string, entries:string[] }} SmArchiveLayout
 */

/** Entries every archive carries besides client, brain and python (POSIX separators). */
const COMMON_ENTRIES = Object.freeze([
  'brain/site-packages/freefall',
  'protocol/freefall-protocol.v1.json',
  'THIRD_PARTY_NOTICES/freefall-LICENSE',
]);

/** Per-OS root names. win32's launcher is a .cmd; the runtime spawns python.exe directly. */
const OS_PARTS = Object.freeze({
  linux: { name: 'linux', format: /** @type {'tar.gz'} */ ('tar.gz'), client: 'sm-desktop-linux', brain: 'sm-desktop-brain', python: 'python/bin/python3' },
  darwin: { name: 'darwin', format: /** @type {'tar.gz'} */ ('tar.gz'), client: 'sm-desktop-mac', brain: 'sm-desktop-brain', python: 'python/bin/python3' },
  win32: { name: 'windows', format: /** @type {'zip'} */ ('zip'), client: 'sm-desktop-windows.exe', brain: 'sm-desktop-brain.cmd', python: 'python/python.exe' },
});

/** Every os-arch the workflow builds. darwin-x64 dropped: no cryptography 51 wheel for Intel Macs. */
const LAYOUT_KEYS = Object.freeze(['linux-x64', 'linux-arm64', 'win32-x64', 'darwin-arm64']);

/**
 * @param {string} key '<platform>-<arch>'
 * @returns {SmArchiveLayout | null}
 */
function layoutFor(key) {
  if (!LAYOUT_KEYS.includes(key)) return null;
  const [os, arch] = key.split('-');
  const p = OS_PARTS[/** @type {'linux'|'darwin'|'win32'} */ (os)];
  return {
    key, os, arch,
    asset: `sm-desktop-${p.name}-${arch}.${p.format}`,
    format: p.format,
    client: p.client,
    brain: p.brain,
    python: p.python,
    entries: [p.client, p.brain, p.python, ...COMMON_ENTRIES],
  };
}

/** Root names for a platform (any arch). @param {string} platform */
function binsFor(platform) {
  const p = OS_PARTS[platform === 'win32' ? 'win32' : platform === 'darwin' ? 'darwin' : 'linux'];
  return { client: p.client, brain: p.brain, python: p.python };
}

/** Asset name for a key; throws on an unknown key. @param {string} key */
function assetName(key) {
  const l = layoutFor(key);
  if (!l) throw new Error(`no sm archive layout for ${key}`);
  return l.asset;
}

module.exports = { LAYOUT_KEYS, COMMON_ENTRIES, layoutFor, binsFor, assetName };
