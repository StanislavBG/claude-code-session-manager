'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { z } = require('zod');
const { defineOp, buildRegistry, runOpForAmbient, setAgentOpsDeps, getAgentOpsDeps } = require('../agentOps.cjs');
const { loadOps } = require('../ops/index.cjs');
const { createTurnLedger } = require('../../ambient/turnLedger.cjs');
const { AMBIENT_ALLOW_SET, AMBIENT_DENY, isAmbientAllowed } = require('../../ambient/ambientOps.cjs');

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amb-'));
  let t = 1000;
  const ledger = createTurnLedger({ now: () => t, auditPath: path.join(dir, 'a.jsonl'), ttlMs: 1000 });
  const audits = [];
  const ctxs = [];
  let runs = 0;
  const ops = [
    defineOp({ name: 'epic.comment', kind: 'set', summary: '', args: z.object({ v: z.string() }), run: (a, ctx) => { runs++; ctxs.push(ctx); return 'done'; } }),
    defineOp({ name: 'epic.approve', kind: 'set', summary: '', args: z.object({}), run: () => { throw new Error('kaput'); } }),
    defineOp({ name: 'app.option_set', kind: 'set', summary: '', args: z.object({}), run: () => ({ ok: false }) }),
    defineOp({ name: 'voice.set_tts', kind: 'set', summary: '', args: z.object({}), run: (_a, ctx) => ctx.deps.need() }),
    defineOp({ name: 'demo.write', kind: 'set', summary: '', args: z.object({}), run: () => 1 }),
    defineOp({ name: 'demo.read', kind: 'get', summary: '', args: z.object({}), run: (_a, ctx) => ({ deps: ctx.deps }) }),
    defineOp({ name: 'demo.secret', kind: 'get', summary: '', sensitive: true, args: z.object({}), run: () => 1 }),
    defineOp({ name: 'demo.purge_all', kind: 'get', summary: '', args: z.object({}), run: () => 1 }),
  ];
  const base = { ledger, ops, appendAuditEvent: (k, f) => audits.push([k, f]) };
  return { ledger, audits, ctxs, base, get runs() { return runs; }, advance: (ms) => { t += ms; } };
}

test('error codes and not_allowed before args parse', async () => {
  const s = setup();
  const turnId = s.ledger.recordTurn({ source: 'voice', text: 'comment please' });
  expect(await runOpForAmbient('nope.x', {}, { ...s.base, turnId })).toEqual({ ok: false, error: 'unknown_op' });
  expect(await runOpForAmbient('demo.write', {}, { ...s.base, turnId })).toEqual({ ok: false, error: 'not_allowed' });
  expect(await runOpForAmbient('demo.secret', 'garbage', { ...s.base, turnId })).toEqual({ ok: false, error: 'not_allowed' });
  expect(await runOpForAmbient('demo.purge_all', {}, { ...s.base, turnId })).toEqual({ ok: false, error: 'not_allowed' });
  expect((await runOpForAmbient('epic.comment', { v: 1 }, { ...s.base, turnId })).error).toBe('invalid_args');
  expect(await runOpForAmbient('epic.comment', { v: 'a' }, { ...s.base, turnId: 'missing' })).toEqual({ ok: false, error: 'turn_unverified' });
  expect(await runOpForAmbient('demo.read', {}, { ...s.base, turnId: 'missing' })).toEqual({ ok: false, error: 'turn_unverified' });
  const r = await runOpForAmbient('epic.approve', {}, { ...s.base, turnId });
  expect(r).toMatchObject({ ok: false, error: 'op_failed', reason: 'kaput' });
  expect(s.ledger.getTurn(turnId).claimedBy).not.toContain('epic.approve');
  s.advance(5000);
  expect(await runOpForAmbient('epic.comment', { v: 'a' }, { ...s.base, turnId })).toEqual({ ok: false, error: 'turn_unverified' });
  expect(s.runs).toBe(0);
});

test('single-use claim, audit fields, ctx', async () => {
  const s = setup();
  const turnId = s.ledger.recordTurn({ source: 'typed', text: 'comment please' });
  const r = await runOpForAmbient('epic.comment', { v: 'a' }, { ...s.base, turnId, cwd: '/p', epicId: 'E1', deps: { x: 1 } });
  expect(r).toEqual({ ok: true, result: 'done' });
  expect(s.ctxs[0]).toMatchObject({ originClaudeSessionId: null, cwd: '/p', epicId: 'E1', deps: { x: 1 }, origin: `ambient:${turnId}` });
  expect(typeof s.ctxs[0].listOps).toBe('function');
  expect(s.audits).toEqual([['agent_op', { op: 'epic.comment', cwd: '/p', epicId: 'E1', claudeSessionId: null, origin: 'ambient', turnId }]]);
  expect(await runOpForAmbient('epic.comment', { v: 'a' }, { ...s.base, turnId })).toEqual({ ok: false, error: 'turn_already_used' });
  expect(s.runs).toBe(1);
});

test('refused set result releases claim, resolves ok:true, no audit', async () => {
  const s = setup();
  const turnId = s.ledger.recordTurn({ source: 'voice', text: 'set option' });
  expect(await runOpForAmbient('app.option_set', {}, { ...s.base, turnId })).toEqual({ ok: true, result: { ok: false } });
  expect(s.ledger.getTurn(turnId).claimedBy).toEqual([]);
  expect(s.audits).toEqual([]);
});

test('deps fall back to setAgentOpsDeps; missing dep -> op_failed', async () => {
  const s = setup();
  const prev = getAgentOpsDeps();
  try {
    setAgentOpsDeps({ marker: 7 });
    const turnId = s.ledger.recordTurn({ source: 'voice', text: 'read' });
    expect(await runOpForAmbient('demo.read', {}, { ...s.base, turnId })).toEqual({ ok: true, result: { deps: { marker: 7 } } });
    const r = await runOpForAmbient('voice.set_tts', {}, { ...s.base, turnId });
    expect(r.error).toBe('op_failed');
    expect(s.ledger.getTurn(turnId).claimedBy).toEqual([]);
  } finally { setAgentOpsDeps(prev); }
});

test('ops.list through runOpForAmbient', async () => {
  const s = setup();
  const turnId = s.ledger.recordTurn({ source: 'voice', text: 'what can you do' });
  const r = await runOpForAmbient('ops.list', {}, { ...s.base, turnId });
  expect(r.ok).toBe(true);
  expect(r.result.map((o) => o.name)).toContain('epic.comment');
});

test('allow-list matches the real registry and deny wins', () => {
  const reg = buildRegistry(loadOps());
  for (const name of AMBIENT_ALLOW_SET) {
    expect(reg.has(name)).toBe(true);
    expect(isAmbientAllowed(name, reg.get(name))).toBe(true);
  }
  expect(AMBIENT_ALLOW_SET.size).toBe(10);
  for (const n of ['feedback.customer_submit', 'ambient.set_enabled']) expect(isAmbientAllowed(n, reg.get(n))).toBe(true);
  for (const d of AMBIENT_DENY) expect(isAmbientAllowed(`x.${d}`, { kind: 'set' })).toBe(false);
  expect(AMBIENT_DENY).toContain('merge');
  expect(isAmbientAllowed('app.delete_set', { kind: 'get' })).toBe(false);
  expect(isAmbientAllowed('x.y', { kind: 'get', sensitive: true })).toBe(false);
});
