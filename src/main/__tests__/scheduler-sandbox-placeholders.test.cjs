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

  it('prepares the launch folder too, and the hooks folder only when the policy protects it', () => {
    const dirs = [];
    const args = { cwd: '/r/app', spawnCwd: '/w', launchCwd: '/w/app', homeDir: '/h', gitCommonDir: '/r/.git', prepare: (d) => dirs.push(d) };
    const env = ['/r/app/.claude/environments', '/w/.claude/environments', '/w/app/.claude/environments', '/h/.claude/session-manager/environments'];
    prepareJobSandboxDirs({ ...args, policy: { level: 'os-sandbox', settings: { sandbox: { filesystem: { denyWrite: ['/r/.git/hooks'] } } } } });
    prepareJobSandboxDirs({ ...args, policy: OS });
    assert.deepEqual(dirs, [[...env, '/r/.git/hooks'], env]);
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

  it('also sweeps a distinct launch folder, once', () => {
    const r = rec();
    sweepJobPlaceholders({ policy: OS, cwd: '/p', spawnCwd: '/w', launchCwd: '/w/app', sweep: r.sweep });
    sweepJobPlaceholders({ policy: OS, cwd: '/p', spawnCwd: '/p', launchCwd: '/p', sweep: r.sweep });
    assert.deepEqual(r.calls.map((c) => c.root), ['/p', '/w', '/w/app', '/p']);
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

describe('cleanupJobSandbox', () => {
  const { cleanupJobSandbox } = require('../scheduler.cjs');
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const base = (over) => ({ cwd: '/p', spawnCwd: '/w', slug: 'me', defaultProjectCwd: '/def', log: () => {}, rm: () => {}, ...over });

  it('null tmpDir + os-sandbox still sweeps', async () => {
    const calls = [];
    cleanupJobSandbox(base({ tmpDir: null, policy: OS, readQueue: async () => ({ jobs: [] }), sweep: (a) => calls.push(a) }));
    await flush();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].policy, OS);
    assert.equal(calls[0].isBusy(), false);
  });

  it('passes the launch folder on to the sweep', async () => {
    const calls = [];
    cleanupJobSandbox(base({ tmpDir: null, launchCwd: '/w/app', policy: OS, readQueue: async () => ({ jobs: [] }), sweep: (a) => calls.push(a) }));
    await flush();
    assert.equal(calls[0].launchCwd, '/w/app');
  });

  it('null policy never sweeps but removes tmpDir', async () => {
    const removed = []; let swept = 0;
    cleanupJobSandbox(base({ tmpDir: '/t', policy: null, rm: (p) => removed.push(p), readQueue: async () => ({ jobs: [] }), sweep: () => { swept++; } }));
    await flush();
    assert.deepEqual(removed, ['/t']);
    assert.equal(swept, 0);
  });

  it('returns before a never-resolving readQueue settles', () => {
    let swept = 0;
    const r = cleanupJobSandbox(base({ tmpDir: null, policy: OS, readQueue: () => new Promise(() => {}), sweep: () => { swept++; } }));
    assert.equal(r, undefined);
    assert.equal(swept, 0);
  });

  it('a running sibling in the same cwd makes isBusy true', async () => {
    let busy;
    cleanupJobSandbox(base({ tmpDir: null, policy: OS,
      readQueue: async () => ({ config: { defaultCwd: '/p' }, jobs: [{ slug: 'me', status: 'running', cwd: '/p' }, { slug: 'other', status: 'running' }] }),
      sweep: (a) => { busy = a.isBusy(); } }));
    await flush();
    assert.equal(busy, true);
  });

  it('the job own running row in the same cwd does not make isBusy true', async () => {
    let busy;
    cleanupJobSandbox(base({ tmpDir: null, policy: OS,
      readQueue: async () => ({ config: { defaultCwd: '/p' }, jobs: [{ slug: 'me', status: 'running', cwd: '/p' }] }),
      sweep: (a) => { busy = a.isBusy(); } }));
    await flush();
    assert.equal(busy, false);
  });

  it('rejecting readQueue or throwing sweep/rm does not throw', async () => {
    assert.doesNotThrow(() => cleanupJobSandbox(base({ tmpDir: '/t', rm: () => { throw new Error('x'); }, policy: OS, readQueue: () => Promise.reject(new Error('q')) })));
    assert.doesNotThrow(() => cleanupJobSandbox(base({ tmpDir: null, policy: OS, readQueue: async () => ({ jobs: [] }), sweep: () => { throw new Error('s'); } })));
    await flush();
  });
});
