/**
 * desktopKernelMove.test.cjs — moveTree() in scripts/desktop-kernel/apply-patches.cjs:
 * rename first, cross-device (EXDEV) fallback to copy + remove.
 *
 * Run: timeout 120 npx vitest run scripts/__tests__/desktopKernelMove
 */

'use strict';

import { test, expect, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { moveTree } = require('../desktop-kernel/apply-patches.cjs');

let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-move-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

function mkTree(dir) {
  fs.mkdirSync(path.join(dir, 'a', 'b'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'top.txt'), 'top');
  fs.writeFileSync(path.join(dir, 'a', 'b', 'deep.txt'), 'deep');
}
function err(code) { const e = new Error(code); e.code = code; return e; }
function fsWith(over) { return { ...fs, ...over }; }

test('EXDEV -> tree copied, source removed, contents equal', () => {
  const src = path.join(root, 'src'); const dest = path.join(root, 'dest');
  mkTree(src);
  moveTree(src, dest, fsWith({ renameSync: () => { throw err('EXDEV'); } }));
  expect(fs.existsSync(src)).toBe(false);
  expect(fs.readFileSync(path.join(dest, 'top.txt'), 'utf8')).toBe('top');
  expect(fs.readFileSync(path.join(dest, 'a', 'b', 'deep.txt'), 'utf8')).toBe('deep');
});

test('EACCES rethrown with no copy', () => {
  const src = path.join(root, 'src'); const dest = path.join(root, 'dest');
  mkTree(src);
  let copied = false;
  const f = fsWith({ renameSync: () => { throw err('EACCES'); }, cpSync: () => { copied = true; } });
  expect(() => moveTree(src, dest, f)).toThrow(/EACCES/);
  expect(copied).toBe(false);
  expect(fs.existsSync(dest)).toBe(false);
  expect(fs.existsSync(src)).toBe(true);
});

test('copy failure midway -> partial dest removed, error rethrown', () => {
  const src = path.join(root, 'src'); const dest = path.join(root, 'dest');
  mkTree(src);
  const boom = err('ENOSPC');
  const f = fsWith({
    renameSync: () => { throw err('EXDEV'); },
    cpSync: (s, d) => { fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'half'), 'x'); throw boom; },
  });
  let caught;
  try { moveTree(src, dest, f); } catch (e) { caught = e; }
  expect(caught).toBe(boom);
  expect(fs.existsSync(dest)).toBe(false);
  expect(fs.existsSync(src)).toBe(true);
});

test('existing dest replaced on EXDEV', () => {
  const src = path.join(root, 'src'); const dest = path.join(root, 'dest');
  mkTree(src);
  fs.mkdirSync(dest); fs.writeFileSync(path.join(dest, 'stale.txt'), 'old');
  moveTree(src, dest, fsWith({ renameSync: () => { throw err('EXDEV'); } }));
  expect(fs.existsSync(path.join(dest, 'stale.txt'))).toBe(false);
  expect(fs.readFileSync(path.join(dest, 'top.txt'), 'utf8')).toBe('top');
  expect(fs.existsSync(src)).toBe(false);
});

test('plain rename path moves the tree', () => {
  const src = path.join(root, 'src'); const dest = path.join(root, 'dest');
  mkTree(src);
  moveTree(src, dest);
  expect(fs.existsSync(src)).toBe(false);
  expect(fs.readFileSync(path.join(dest, 'top.txt'), 'utf8')).toBe('top');
});
