// PRD pn-01: procName primitive. HOME is redirected to a temp dir for the whole file
// (procnamesRoot() resolves lazily from HOME) — never the real ~/.claude.
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'procname-'));
const realHome = process.env.HOME;
process.env.HOME = tmpHome; // stays redirected: procnamesRoot() resolves lazily
const { aliasBinFor, smArgv0, procnamesRoot, pruneStaleAliases } = require('../procName.cjs');

afterAll(() => {
  process.env.HOME = realHome;
  try { fs.chmodSync(procnamesRoot(), 0o700); } catch { /* absent */ }
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function fakeBin(name) {
  const p = path.join(tmpHome, name);
  fs.writeFileSync(p, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return p;
}

describe('procName', () => {
  it('procnamesRoot() lives under the temp HOME machine-state root', () => {
    expect(procnamesRoot()).toBe(path.join(tmpHome, '.claude', 'session-manager', 'procnames'));
  });

  it('creates a symlink and returns the alias path', () => {
    const bin = fakeBin('bin-a');
    const out = aliasBinFor(bin, 'sm-claude-job');
    const h = require('node:crypto').createHash('sha256').update(bin).digest('hex').slice(0, 12);
    expect(out).toBe(path.join(procnamesRoot(), h, 'sm-claude-job'));
    expect(path.basename(out)).toBe('sm-claude-job');
    expect(fs.readlinkSync(out)).toBe(bin);
  });

  it('self-repairs a drifted link', () => {
    const a = fakeBin('bin-b1');
    const b = fakeBin('bin-b2');
    aliasBinFor(a, 'sm-claude-chat');
    const out = aliasBinFor(b, 'sm-claude-chat');
    expect(fs.readlinkSync(out)).toBe(b);
  });

  it('different realBins under the same alias get separate links', () => {
    const a = fakeBin('bin-p1');
    const b = fakeBin('bin-p2');
    const outA = aliasBinFor(a, 'sm-claude-par');
    const outB = aliasBinFor(b, 'sm-claude-par');
    expect(outA).not.toBe(outB);
    expect(path.basename(outA)).toBe('sm-claude-par');
    expect(path.basename(outB)).toBe('sm-claude-par');
    expect(fs.readlinkSync(outA)).toBe(a);
    expect(fs.readlinkSync(outB)).toBe(b);
  });

  it('repeated calls with the same realBin return the same path without rewriting', () => {
    const a = fakeBin('bin-s1');
    const out1 = aliasBinFor(a, 'sm-claude-st');
    const ino = fs.lstatSync(out1).ino;
    const out2 = aliasBinFor(a, 'sm-claude-st');
    expect(out2).toBe(out1);
    expect(fs.lstatSync(out2).ino).toBe(ino);
  });

  it('throws on an alias longer than 15 chars', () => {
    expect(() => aliasBinFor(fakeBin('bin-c'), 'sm-claude-toolong-x')).toThrow(/TASK_COMM_LEN/);
    expect(() => aliasBinFor(fakeBin('bin-c'), 'session-manager')).not.toThrow();
  });

  it('returns the original bin for an unresolvable bare name', () => {
    expect(aliasBinFor('definitely-not-a-real-cmd-xyz', 'sm-claude-aux')).toBe('definitely-not-a-real-cmd-xyz');
  });

  it.skipIf(process.getuid && process.getuid() === 0)('fails open when procnamesRoot() is read-only', () => {
    const bin = fakeBin('bin-d');
    fs.mkdirSync(procnamesRoot(), { recursive: true });
    fs.chmodSync(procnamesRoot(), 0o500);
    try {
      expect(aliasBinFor(bin, 'sm-shell')).toBe(bin);
    } finally {
      fs.chmodSync(procnamesRoot(), 0o700);
    }
  });

  it('smArgv0 shape, sanitisation, and length bound', () => {
    expect(smArgv0('job', 'prd 12/x!')).toBe('sm-claude-job:prd12x');
    expect(smArgv0('job', 'a'.repeat(500)).length).toBeLessThanOrEqual(120);
  });

  it('smArgv0 always matches the live /\\bclaude\\b/ gates for every role', () => {
    // Replicated verbatim from scheduler.cjs killOrphanClaudePid & reaperHelpers.cjs claudePidAlive.
    const gate = /\bclaude\b/;
    for (const role of ['job', 'chat', 'aux', 'helper', '', undefined, '!!!', 'x'.repeat(300)]) {
      for (const detail of ['abc', '', undefined, null, '///', 'y'.repeat(300)]) {
        const label = smArgv0(role, detail);
        expect(gate.test(label)).toBe(true);
        expect(label.length).toBeLessThanOrEqual(120);
      }
    }
  });

  it('pruneStaleAliases removes dead links and keeps live ones', () => {
    const live = fakeBin('bin-live');
    const dead = fakeBin('bin-dead');
    const liveAlias = aliasBinFor(live, 'sm-live');
    const deadAlias = aliasBinFor(dead, 'sm-dead');
    fs.rmSync(dead);
    expect(() => pruneStaleAliases()).not.toThrow();
    expect(fs.existsSync(liveAlias)).toBe(true);
    expect(fs.lstatSync(deadAlias, { throwIfNoEntry: false })).toBeUndefined();
  });

  it('pruneStaleAliases removes a hash dir left empty and keeps one with a live link', () => {
    const live = fakeBin('bin-live2');
    const dead = fakeBin('bin-dead2');
    const liveDir = path.dirname(aliasBinFor(live, 'sm-live2'));
    const deadDir = path.dirname(aliasBinFor(dead, 'sm-dead2'));
    fs.rmSync(dead);
    pruneStaleAliases();
    expect(fs.existsSync(deadDir)).toBe(false);
    expect(fs.existsSync(liveDir)).toBe(true);
  });

  it('pruneStaleAliases does not throw when rmdir hits a non-empty dir (concurrent re-create)', () => {
    const dead = fakeBin('bin-dead3');
    const deadDir = path.dirname(aliasBinFor(dead, 'sm-dead3'));
    fs.rmSync(dead);
    const realRmdir = fs.rmdirSync;
    fs.rmdirSync = (p, ...rest) => {
      if (p === deadDir) fs.writeFileSync(path.join(deadDir, 'racer'), '#!/bin/sh\n', { mode: 0o755 });
      return realRmdir(p, ...rest);
    };
    try {
      expect(() => pruneStaleAliases()).not.toThrow();
    } finally {
      fs.rmdirSync = realRmdir;
    }
    expect(fs.existsSync(path.join(deadDir, 'racer'))).toBe(true);
  });
});
