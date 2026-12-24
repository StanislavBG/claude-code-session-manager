'use strict';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTurnLedger, TURN_TEXT_MAX } = require('../turnLedger.cjs');

let dir;
let auditPath;
let t;
const clock = () => t;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnledger-'));
  auditPath = path.join(dir, 'sub', 'ambient-audit.jsonl');
  t = 1_000_000;
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const mk = (o = {}) => createTurnLedger({ now: clock, auditPath, ...o });

describe('turnLedger', () => {
  it('records and evicts oldest past maxTurns', () => {
    const l = mk({ maxTurns: 2 });
    const a = l.recordTurn({ source: 'voice', text: ' a ' });
    const b = l.recordTurn({ source: 'typed', text: 'b' });
    const c = l.recordTurn({ source: 'voice', text: 'c' });
    expect(a).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Set([a, b, c]).size).toBe(3);
    expect(l.getTurn(a)).toBeNull();
    expect(l.getTurn(b).text).toBe('b');
    expect(l.recentTurns().map((x) => x.turnId)).toEqual([b, c]);
  });

  it('rejects invalid input and records nothing', () => {
    const l = mk();
    expect(l.recordTurn({ source: 'mcp', text: 'x' })).toBeNull();
    expect(l.recordTurn({ source: 'voice', text: '   ' })).toBeNull();
    expect(l.recordTurn({ source: 'voice', text: 'x'.repeat(2001) })).toBeNull();
    expect(l.recordTurn(null)).toBeNull();
    expect(l.recentTurns()).toEqual([]);
    expect(fs.existsSync(auditPath)).toBe(false);
  });

  it('exports the turn text limit it enforces', () => {
    const l = mk();
    expect(TURN_TEXT_MAX).toBe(2000);
    expect(l.recordTurn({ source: 'voice', text: 'x'.repeat(TURN_TEXT_MAX) })).toBeTruthy();
    expect(l.recordTurn({ source: 'voice', text: 'x'.repeat(TURN_TEXT_MAX + 1) })).toBeNull();
  });

  it('caps the audited say at 500 chars', () => {
    mk().audit({ kind: 'action', action: 'echo-dropped', say: 'x'.repeat(2000) });
    expect(JSON.parse(fs.readFileSync(auditPath, 'utf8')).say).toHaveLength(500);
  });

  it('claims once per op, release re-enables', () => {
    const l = mk();
    const id = l.recordTurn({ source: 'voice', text: 'do it' });
    expect(l.claimTurn(id, 'op.a')).toBe(true);
    expect(l.claimTurn(id, 'op.a')).toBe(false);
    expect(l.claimTurn(id, 'op.b')).toBe(true);
    expect(l.releaseTurn(id, 'op.a')).toBe(true);
    expect(l.claimTurn(id, 'op.a')).toBe(true);
    expect(l.claimTurn('nope', 'op.a')).toBe(false);
  });

  it('expired turns are never claimable', () => {
    const l = mk({ ttlMs: 1000 });
    const id = l.recordTurn({ source: 'typed', text: 'x' });
    t += 1000;
    expect(l.claimTurn(id, 'op')).toBe(true);
    const id2 = l.recordTurn({ source: 'typed', text: 'y' });
    t += 1001;
    expect(l.claimTurn(id2, 'op')).toBe(false);
  });

  it('getTurn returns null and recentTurns omits expired turns', () => {
    const l = mk({ ttlMs: 1000 });
    const a = l.recordTurn({ source: 'typed', text: 'a' });
    t += 600;
    const b = l.recordTurn({ source: 'typed', text: 'b' });
    t += 400;
    expect(l.getTurn(a).text).toBe('a');
    t += 1;
    expect(l.getTurn(a)).toBeNull();
    expect(l.getTurn(b).text).toBe('b');
    expect(l.recentTurns().map((x) => x.turnId)).toEqual([b]);
  });

  it('non-string ids never throw', () => {
    const l = mk();
    for (const bad of [undefined, null, 1, {}, []]) {
      expect(l.getTurn(bad)).toBeNull();
      expect(l.claimTurn(bad, 'op')).toBe(false);
      expect(l.releaseTurn(bad, 'op')).toBe(false);
    }
    const id = l.recordTurn({ source: 'voice', text: 'x' });
    expect(l.claimTurn(id, 5)).toBe(false);
    expect(l.releaseTurn(id, null)).toBe(false);
  });

  it('audits turns with truncated text and private modes', () => {
    const l = mk();
    const id = l.recordTurn({ source: 'voice', text: 'z'.repeat(1500) });
    const line = JSON.parse(fs.readFileSync(auditPath, 'utf8').trim());
    expect(line).toMatchObject({ kind: 'turn', turnId: id, source: 'voice' });
    expect(line.text.length).toBe(500);
    expect(typeof line.at).toBe('string');
    if (process.platform !== 'win32') {
      expect(fs.statSync(path.dirname(auditPath)).mode & 0o777).toBe(0o700);
      expect(fs.statSync(auditPath).mode & 0o777).toBe(0o600);
    }
  });

  it('rolls over past 1 MB, replacing the old roll', () => {
    const l = mk();
    l.audit({ kind: 'x' });
    const rolled = path.join(path.dirname(auditPath), 'ambient-audit.1.jsonl');
    fs.writeFileSync(rolled, 'old\n');
    fs.appendFileSync(auditPath, 'y'.repeat(1024 * 1024 + 1));
    l.audit({ kind: 'after' });
    expect(fs.statSync(rolled).size).toBeGreaterThan(1024 * 1024);
    const cur = fs.readFileSync(auditPath, 'utf8').trim().split('\n');
    expect(cur).toHaveLength(1);
    expect(JSON.parse(cur[0]).kind).toBe('after');
  });

  it('audit never throws, warns once', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const blocker = path.join(dir, 'file');
    fs.writeFileSync(blocker, '');
    const l = createTurnLedger({ now: clock, auditPath: path.join(blocker, 'a.jsonl') });
    expect(() => { l.audit({ kind: 'a' }); l.audit({ kind: 'b' }); }).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
