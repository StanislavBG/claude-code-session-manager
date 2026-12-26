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

describe('dropSandboxPlaceholders', () => {
  const g = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' });
  const put = (rel, text = '') => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  const has = (rel) => fs.existsSync(path.join(root, rel));
  const commit = () => g('-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'c');
  const dirty = () => g('status', '--porcelain', '--no-renames').split('\n').filter(Boolean).map((l) => l.slice(3));
  const drop = async (opts) => (await sp.dropSandboxPlaceholders(root, dirty(), opts)).sort();

  beforeEach(() => {
    g('init', '-q');
    put('a.txt', 'a');
    put('.gitmodules');
    put('.vscode', 'x');
    g('add', '-f', 'a.txt', '.gitmodules', '.vscode');
    commit();
  });

  it('drops and removes placeholders at the top, in a subfolder and in an untracked folder', async () => {
    for (const rel of ['.bashrc', '.idea', '.claude/commands', 'sub/.gitconfig']) put(rel);
    expect(await drop()).toEqual([]);
    expect(has('.bashrc')).toBe(true);
    expect(await drop({ remove: true })).toEqual([]);
    for (const rel of ['.bashrc', '.idea', '.claude/commands', 'sub/.gitconfig']) expect(has(rel)).toBe(false);
  });

  it('keeps every real path beside them', async () => {
    put('a.txt', 'changed');
    put('.bashrc');
    put('.zshrc', 'mine');
    put('empty.txt');
    put('new/.profile');
    put('new/work.txt', 'x');
    expect(await drop({ remove: true })).toEqual(['.zshrc', 'a.txt', 'empty.txt', 'new/']);
    expect(has('.bashrc')).toBe(false);
    expect(has('new/.profile')).toBe(false);
    for (const rel of ['.zshrc', 'empty.txt', 'new/work.txt', '.gitmodules']) expect(has(rel)).toBe(true);
  });

  it('never drops or removes a tracked, emptied, staged or deleted file of that name', async () => {
    put('.vscode'); // tracked, emptied by the job
    put('.mcp.json');
    g('add', '-f', '.mcp.json');
    g('rm', '-q', '--cached', '.gitmodules'); // out of the index, still in HEAD
    expect([...new Set(await drop({ remove: true }))]).toEqual(['.gitmodules', '.mcp.json', '.vscode']);
    for (const rel of ['.vscode', '.mcp.json', '.gitmodules']) expect(has(rel)).toBe(true);
  });

  it('drops a placeholder that another sweep removed after the status call', async () => {
    expect(await sp.dropSandboxPlaceholders(root, ['.bashrc', 'a.txt'])).toEqual(['a.txt']);
  });

  it('keeps every path when git fails', async () => {
    put('.bashrc');
    const git = async () => { throw new Error('boom'); };
    expect(await sp.dropSandboxPlaceholders(root, ['.bashrc'], { remove: true, git })).toEqual(['.bashrc']);
    expect(has('.bashrc')).toBe(true);
  });
});
