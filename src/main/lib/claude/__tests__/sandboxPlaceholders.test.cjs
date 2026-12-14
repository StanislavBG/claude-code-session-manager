/**
 * sandboxPlaceholders.test.cjs — bwrap placeholder repair + sweep.
 *
 * Run: timeout 300 npx vitest run src/main/lib/claude/__tests__/sandboxPlaceholders.test.cjs
 */
'use strict';

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const sp = require('../sandboxPlaceholders.cjs');

let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-ph-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe('prepareDenyWriteDirs', () => {
  it('replaces a 0-byte file with a dir, creates missing, keeps others', () => {
    fs.mkdirSync(path.join(root, '.claude'));
    const envDir = path.join(root, '.claude', 'environments');
    fs.writeFileSync(envDir, '');
    const missing = path.join(root, 'a', 'b');
    const full = path.join(root, 'full');
    fs.writeFileSync(full, 'x');
    const dir = path.join(root, 'dir');
    fs.mkdirSync(dir);
    const logs = [];
    const r = sp.prepareDenyWriteDirs([envDir, missing, full, dir], { log: (m) => logs.push(m) });
    expect(fs.statSync(envDir).isDirectory()).toBe(true);
    expect(fs.statSync(missing).isDirectory()).toBe(true);
    expect(fs.readFileSync(full, 'utf8')).toBe('x');
    expect(fs.statSync(dir).isDirectory()).toBe(true);
    expect(r.replaced).toEqual([envDir]);
    expect(r.created).toEqual([envDir, missing]);
    expect(r.failed).toEqual([]);
    expect(logs.some((l) => l.startsWith('[sandbox]'))).toBe(true);
  });
});

describe('sweepSandboxPlaceholders', () => {
  function setup() {
    const g = (...a) => execFileSync('git', a, { cwd: root, stdio: 'pipe' });
    g('init', '-q');
    fs.writeFileSync(path.join(root, '.gitmodules'), '');
    g('add', '-f', '.gitmodules');
    g('-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init');
    fs.writeFileSync(path.join(root, '.bashrc'), '');
    fs.mkdirSync(path.join(root, '.claude'));
    fs.writeFileSync(path.join(root, '.claude', 'environments'), '');
    fs.writeFileSync(path.join(root, '.zshrc'), 'x');
    fs.mkdirSync(path.join(root, '.vscode'));
    fs.writeFileSync(path.join(root, 'empty-target'), '');
    fs.symlinkSync(path.join(root, 'empty-target'), path.join(root, '.mcp.json'));
  }

  it('removes only untracked 0-byte regular files', async () => {
    setup();
    const removed = await sp.sweepSandboxPlaceholders(root, {});
    expect(removed.sort()).toEqual(['.bashrc', '.claude/environments']);
    expect(fs.existsSync(path.join(root, '.gitmodules'))).toBe(true);
    expect(fs.existsSync(path.join(root, '.zshrc'))).toBe(true);
    expect(fs.statSync(path.join(root, '.vscode')).isDirectory()).toBe(true);
    expect(fs.lstatSync(path.join(root, '.mcp.json')).isSymbolicLink()).toBe(true);
  });

  it('removes 0-byte untracked settings files, keeps a non-empty one', async () => {
    setup();
    fs.writeFileSync(path.join(root, '.claude', 'settings.local.json'), '');
    fs.writeFileSync(path.join(root, '.claude', 'settings.json'), '');
    let removed = await sp.sweepSandboxPlaceholders(root, {});
    expect(removed).toContain('.claude/settings.json');
    expect(removed).toContain('.claude/settings.local.json');
    expect(fs.existsSync(path.join(root, '.claude', 'settings.json'))).toBe(false);
    expect(fs.existsSync(path.join(root, '.claude', 'settings.local.json'))).toBe(false);
    fs.writeFileSync(path.join(root, '.claude', 'settings.json'), '{}');
    removed = await sp.sweepSandboxPlaceholders(root, {});
    expect(removed).not.toContain('.claude/settings.json');
    expect(fs.readFileSync(path.join(root, '.claude', 'settings.json'), 'utf8')).toBe('{}');
  });

  it('removes nothing when git fails', async () => {
    setup();
    const removed = await sp.sweepSandboxPlaceholders(root, { git: async () => { throw new Error('boom'); } });
    expect(removed).toEqual([]);
    expect(fs.existsSync(path.join(root, '.bashrc'))).toBe(true);
  });

  it('removes nothing when busy', async () => {
    setup();
    const removed = await sp.sweepSandboxPlaceholders(root, { isBusy: () => true });
    expect(removed).toEqual([]);
    expect(fs.existsSync(path.join(root, '.bashrc'))).toBe(true);
  });
});
