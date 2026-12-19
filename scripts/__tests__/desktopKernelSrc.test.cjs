'use strict';

import { describe, it, expect } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { exportTag } = require('../desktop-kernel/kernel-src.cjs');

function g(cwd, ...args) {
  execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore' });
}

describe('exportTag', () => {
  it('extracts with a relative archive name and cwd (no absolute path, no -C)', () => {
    const src = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'kernel-src-test-'));
    g(src, 'init', '-q');
    fs.writeFileSync(path.join(src, 'hello.txt'), 'hi\n');
    g(src, 'add', 'hello.txt');
    g(src, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init');
    g(src, 'tag', 'v0.0.1');

    const calls = [];
    const spy = (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return execFileSync(cmd, args, opts);
    };
    const dir = exportTag(src, 'v0.0.1', 'kernel-src-out-', spy);
    try {
      const tarCalls = calls.filter((c) => c.cmd === 'tar');
      expect(tarCalls).toHaveLength(1);
      expect(tarCalls[0].args).toEqual(['-xf', '.export.tar']);
      expect(tarCalls[0].opts.cwd).toBe(dir);
      expect(fs.readFileSync(path.join(dir, 'hello.txt'), 'utf8')).toBe('hi\n');
      expect(fs.existsSync(path.join(dir, '.export.tar'))).toBe(false);
      expect(fs.existsSync(path.join(dir, '.git'))).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(src, { recursive: true, force: true });
    }
  });
});
