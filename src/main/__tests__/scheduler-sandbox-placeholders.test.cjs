'use strict';

// Run: timeout 120 npx vitest run src/main/__tests__/scheduler-sandbox-placeholders.test.cjs

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { prepareJobSandboxDirs, sweepJobPlaceholders } = require('../scheduler.cjs');

const OS = { level: 'os-sandbox' };
const TOOL = { level: 'tool-rules' };

describe('prepareJobSandboxDirs', () => {
  it('turns a 0-byte .claude/environments file into a directory for os-sandbox', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-prep-'));
    const env = path.join(root, '.claude', 'environments');
    fs.mkdirSync(path.dirname(env), { recursive: true });
    fs.writeFileSync(env, '');
    prepareJobSandboxDirs({ policy: OS, cwd: root, spawnCwd: root, homeDir: '' });
    assert.ok(fs.statSync(env).isDirectory());
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('does nothing for a tool-rules policy', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-prep-'));
    const env = path.join(root, '.claude', 'environments');
    fs.mkdirSync(path.dirname(env), { recursive: true });
    fs.writeFileSync(env, '');
    let called = 0;
    prepareJobSandboxDirs({ policy: TOOL, cwd: root, spawnCwd: root, homeDir: '', prepare: () => { called++; } });
    prepareJobSandboxDirs({ policy: TOOL, cwd: root, spawnCwd: root, homeDir: '' });
    assert.equal(called, 0);
    assert.ok(fs.statSync(env).isFile());
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe('sweepJobPlaceholders', () => {
  const rec = () => {
    const calls = [];
    return { calls, sweep: (root, opts) => { calls.push({ root, opts }); return Promise.resolve([]); } };
  };

  it('sweeps once when cwd === spawnCwd', () => {
    const r = rec();
    sweepJobPlaceholders({ policy: OS, cwd: '/p', spawnCwd: '/p', sweep: r.sweep });
    assert.deepEqual(r.calls.map((c) => c.root), ['/p']);
  });

  it('sweeps twice when they differ', () => {
    const r = rec();
    sweepJobPlaceholders({ policy: OS, cwd: '/p', spawnCwd: '/w', sweep: r.sweep });
    assert.deepEqual(r.calls.map((c) => c.root), ['/p', '/w']);
  });

  it('never sweeps for a non-os-sandbox policy', () => {
    const r = rec();
    sweepJobPlaceholders({ policy: TOOL, cwd: '/p', spawnCwd: '/w', sweep: r.sweep });
    sweepJobPlaceholders({ policy: { level: 'refused' }, cwd: '/p', spawnCwd: '/w', sweep: r.sweep });
    assert.equal(r.calls.length, 0);
  });

  it('passes isBusy through so a busy root is not swept', async () => {
    const removed = [];
    const sweep = async (root, opts) => { if (opts.isBusy()) return []; removed.push(root); return [root]; };
    sweepJobPlaceholders({ policy: OS, cwd: '/p', spawnCwd: '/p', isBusy: () => true, sweep });
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(removed, []);
    sweepJobPlaceholders({ policy: OS, cwd: '/p', spawnCwd: '/p', isBusy: () => false, sweep });
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(removed, ['/p']);
  });

  it('does not throw when sweep rejects or throws', async () => {
    assert.doesNotThrow(() => sweepJobPlaceholders({ policy: OS, cwd: '/p', spawnCwd: '/w', sweep: () => Promise.reject(new Error('x')) }));
    assert.doesNotThrow(() => sweepJobPlaceholders({ policy: OS, cwd: '/p', spawnCwd: '/w', sweep: () => { throw new Error('y'); } }));
    await new Promise((r) => setTimeout(r, 0));
  });
});
