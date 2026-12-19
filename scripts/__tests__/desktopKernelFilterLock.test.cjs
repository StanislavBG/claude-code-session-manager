/**
 * desktopKernelFilterLock.test.cjs — scripts/desktop-kernel/filter-lock.cjs (PRD 5964 ac-1).
 */
'use strict';
import { test, expect, describe } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { filterLock } = require('../desktop-kernel/filter-lock.cjs');

const SCRIPT = path.join(__dirname, '..', 'desktop-kernel', 'filter-lock.cjs');
const A = 'anyio==4.6.0 \\\n    --hash=sha256:aaaa \\\n    --hash=sha256:bbbb\n';
const P1 = 'pyobjc-core==13.1 \\\n    --hash=sha256:cccc \\\n    --hash=sha256:dddd\n';
const B = '# via freefall\nzeta==1.0 \\\n    --hash=sha256:eeee\n';
const P2 = 'pyobjc-framework-Quartz==13.1 \\\n    --hash=sha256:ffff';
const LOCK = '# header\n' + A + P1 + B + P2;

describe('filter-lock', () => {
  for (const kos of ['linux', 'win32']) {
    test(`drops pyobjc blocks for ${kos}, others byte-identical`, () => {
      const out = filterLock(LOCK, kos);
      expect(out).not.toMatch(/pyobjc|cccc|dddd|ffff/);
      expect(out).toBe('# header\n' + A + B);
    });
  }
  test('darwin copies unchanged', () => {
    expect(filterLock(LOCK, 'darwin')).toBe(LOCK);
  });
  test('last-block pyobjc with trailing newline', () => {
    expect(filterLock(A + P1, 'linux')).toBe(A);
  });
  test('CLI writes the filtered file; unreadable input exits 1', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fl-'));
    const inp = path.join(dir, 'in.txt'), out = path.join(dir, 'out.txt');
    fs.writeFileSync(inp, LOCK);
    expect(spawnSync(process.execPath, [SCRIPT, inp, out, 'linux']).status).toBe(0);
    expect(fs.readFileSync(out, 'utf8')).toBe('# header\n' + A + B);
    const bad = spawnSync(process.execPath, [SCRIPT, path.join(dir, 'nope'), out, 'linux'], { encoding: 'utf8' });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/cannot read/);
  });
});
