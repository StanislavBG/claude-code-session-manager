/**
 * taskAdminRoutes.test.cjs — POST /admin/tasks (lib/tasks/taskAdminRoutes.cjs)
 * with every collaborator injected: no spawn, no real slots, no real ledger.
 *
 * Run: timeout 300 npx vitest run src/main/lib/tasks/__tests__/taskAdminRoutes.test.cjs
 */
'use strict';

import { test, expect, describe, beforeEach, afterEach, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { registerAdminRoute } = require('../taskAdminRoutes.cjs');

const PROJ = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-taskroute-'));
fs.writeFileSync(path.join(PROJ, 'mcp.json'), '{}');
const SID = '11111111-2222-4333-8444-555555555555';
const SID2 = '66666666-7777-4888-9999-aaaaaaaaaaaa';

function fakeReq(body) {
  const req = new EventEmitter();
  req.setTimeout = () => {};
  req.destroy = () => {};
  setImmediate(() => {
    req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
    req.emit('end');
  });
  return req;
}

function fakeRes() {
  const res = new EventEmitter();
  res.status = null;
  res.body = null;
  res.writableEnded = false;
  res.destroyed = false;
  res.setTimeout = () => {};
  res.headers = null;
  res.writableLength = 0;
  res.chunks = [];
  res.writeHead = (s, h) => { res.status = s; res.headers = h || null; };
  res.write = (chunk) => { res.chunks.push(String(chunk)); return true; };
  res.end = (b) => { if (b !== undefined) res.body = JSON.parse(b); res.writableEnded = true; };
  /** Every NDJSON line written with write(), parsed. */
  res.lines = () => res.chunks.join('').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return res;
}

/** Wait for a state the route reaches on its own time; never a fixed sleep. */
const until = (check) => vi.waitFor(check, { timeout: 4000, interval: 5 });

function okRun(over = {}) {
  return {
    status: 'ok', exitCode: 0, signal: null, stdout: '{"result":"hi"}', stderrTail: '',
    envelope: { result: 'hi', session_id: 'env-sid' },
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    modelUsage: null, cliCostUsd: 0.01, numTurns: 1, sessionId: 'env-sid', durationMs: 42,
    quota: { rateLimited: false, resetsAt: null }, ...over,
  };
}

function setup(over = {}) {
  const calls = { order: [], starts: [], ends: [], waits: [], runs: [], args: [], released: [], stamped: [], audits: [], notes: [] };
  const deps = {
    resolveProjectRoot: (c) => c,
    syncInteractiveReserve: () => { calls.order.push('sync'); return false; },
    taskSwitch: { isTaskSwitchOn: () => { calls.order.push('switch'); return true; } },
    resolveInfo: async () => ({ personaFound: true, resolvedModelId: 'claude-haiku-4-5', personaEffort: 'low' }),
    sessionSlots: {
      waitForSlot: async (owner, opts) => { calls.waits.push({ owner, ...opts }); return 'tok'; },
      stampPid: (t, p) => calls.stamped.push([t, p]),
      release: (t) => calls.released.push(t),
    },
    runTask: async (o) => { calls.runs.push(o); if (o.onSpawn) o.onSpawn(1234); return okRun(); },
    buildTaskArgs: (o) => { calls.args.push(o); return ['-p']; },
    buildTaskEnv: () => ({}),
    ledger: {
      appendTaskStart: async (cwd, row) => { calls.starts.push(row); },
      appendTaskEnd: async (cwd, row) => { calls.ends.push(row); },
    },
    costOfUsage: () => ({ costUsd: 0.5 }),
    randomUUID: () => 'task-1',
    usageHold: () => null,
    noteHeld: (a) => { calls.notes.push(a); },
    appendAuditEvent: (kind, fields) => { calls.audits.push({ kind, ...fields }); },
    cliCaps: { ensureCliCapsProbed: async () => {}, excludeDynamicSectionsArgs: () => [] },
    ...over,
  };
  const handlers = new Map();
  registerAdminRoute({ registerRoute: (m, u, h) => { handlers.set(`${m} ${u}`, h); } }, deps);
  const handler = handlers.get('POST /admin/tasks');
  const call = async (body, { res = fakeRes(), req = fakeReq(body) } = {}) => {
    await handler(req, res);
    return res;
  };
  const callImport = async (body, { res = fakeRes(), req = fakeReq(body) } = {}) => {
    await handlers.get('POST /admin/tasks/import')(req, res);
    return res;
  };
  return { calls, call, callImport, deps };
}

const base = (over = {}) => ({ cwd: PROJ, agent: 'dev-lead', missionId: 'm-1', prompt: 'hello', ...over });

describe('POST /admin/tasks', () => {
  let s;
  beforeEach(() => { s = setup(); });

  test('403 when the human switch is off — no spawn, no ledger line', async () => {
    s = setup({ taskSwitch: { isTaskSwitchOn: () => false } });
    const res = await s.call(base());
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ ok: false, error: 'tasks_disabled' });
    expect(res.body.hint).toMatch(/Scheduler/);
    expect(res.body.hint).toMatch(/Tasks/);
    expect(s.calls.runs).toHaveLength(0);
    expect(s.calls.starts).toHaveLength(0);
  });

  test('400 invalid_request on schema failures', async () => {
    for (const body of [
      base({ prompt: '' }),
      base({ extra: 1 }),
      base({ timeoutSec: 0 }),
      base({ runtime: { maxTurns: 500 } }),
      base({ runtime: { sessionId: 'not-a-uuid' } }),
      base({ runtime: { cwd: 'relative' } }),
      base({ runtime: { systemPrompt: 'x'.repeat(100 * 1024 + 1) } }),
      base({ missionId: 'x'.repeat(201) }),
      base({ runtime: { disallowedTools: ['WebFetch(domain:localhost'] } }),
      base({ runtime: { disallowedTools: [''] } }),
      base({ runtime: { disallowedTools: ['   '] } }),
      base({ runtime: { disallowedTools: ['a\nb'] } }),
      base({ runtime: { disallowedTools: ['WebFetch)x('] } }),
      base({ runtime: { disallowedTools: ['(domain:x)'] } }),
      base({ runtime: { disallowedTools: ['WebFetch(a)b'] } }),
      base({ runtime: { disallowedTools: ['x'.repeat(501)] } }),
      base({ runtime: { disallowedTools: Array.from({ length: 51 }, (_, i) => `Tool${i}`) } }),
      base({ runtime: { disallowedTools: 'Bash' } }),
      base({ runtime: { disallowedTools: ['--mcp-config', '/x.json'] } }),
      base({ runtime: { disallowedTools: ['WebFetch(domain:localhost)', '--settings'] } }),
      base({ runtime: { disallowedTools: [' -x'] } }),
      base({ runtime: { disallowedTools: ['-p'] } }),
      base({ runtime: { appendSystemPrompt: 'x'.repeat(100 * 1024 + 1) } }),
      base({ runtime: { jsonSchema: [] } }),
      base({ runtime: { jsonSchema: 'object' } }),
      base({ runtime: { jsonSchema: null } }),
      base({ runtime: { jsonSchema: { description: 'x'.repeat(100 * 1024) } } }),
    ]) {
      const res = await s.call(body);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_request');
      expect(res.body.details).toBeTruthy();
    }
    expect((await s.call('{nope')).status).toBe(400);
    expect(s.calls.starts).toHaveLength(0);
  });

  test('400 for sessionId+resume and resume+persistSession:false', async () => {
    let res = await s.call(base({ runtime: { sessionId: SID, resume: SID2 } }));
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_request');
    res = await s.call(base({ runtime: { resume: SID, persistSession: false } }));
    expect(res.status).toBe(400);
  });

  test('400 mcp_config_missing for a relative path that does not resolve', async () => {
    let res = await s.call(base({ runtime: { mcpConfig: ['missing.json'] } }));
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('mcp_config_missing');
    res = await s.call(base({ runtime: { mcpConfig: ['mcp.json'] } }));
    expect(res.status).toBe(200);
  });

  test('404 unknown_agent', async () => {
    s = setup({ resolveInfo: async () => ({ personaFound: false }) });
    const res = await s.call(base());
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('unknown_agent');
  });

  test('422 model_unresolved and effort_unresolved', async () => {
    s = setup({ resolveInfo: async () => ({ personaFound: true, resolvedModelId: null, personaEffort: 'low' }) });
    let res = await s.call(base());
    expect(res.status).toBe(422);
    expect(res.body.error).toBe('model_unresolved');
    s = setup({ resolveInfo: async () => ({ personaFound: true, resolvedModelId: 'inherit', personaEffort: 'low' }) });
    expect((await s.call(base())).body.error).toBe('model_unresolved');
    s = setup({ resolveInfo: async () => ({ personaFound: true, resolvedModelId: 'claude-x', personaEffort: null }) });
    res = await s.call(base());
    expect(res.status).toBe(422);
    expect(res.body.error).toBe('effort_unresolved');
    expect(s.calls.starts).toHaveLength(0);
  });

  test('local model persona without effort runs with effort null, provider ollama; claude still 422', async () => {
    s = setup({ resolveInfo: async () => ({ personaFound: true, resolvedModelId: 'ollama:gemma3:4b', personaEffort: null }) });
    const res = await s.call(base());
    expect(res.status).toBe(200);
    expect(s.calls.args[0].effort).toBeNull();
    expect(s.calls.starts[0].effort).toBeNull();
    expect(s.calls.starts[0].provider).toBe('ollama');
    expect(s.calls.runs).toHaveLength(1);
    s = setup({ resolveInfo: async () => ({ personaFound: true, resolvedModelId: 'claude-x', personaEffort: null }) });
    const r2 = await s.call(base());
    expect(r2.status).toBe(422);
    expect(r2.body.error).toBe('effort_unresolved');
    expect(s.calls.starts).toHaveLength(0);
  });

  test('409 session_busy for a resume of a session a running Task holds', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    let n = 0;
    let started = false;
    s = setup({
      randomUUID: () => `task-${++n}`,
      runTask: async () => { started = true; await gate; return okRun(); },
    });
    const first = s.call(base({ runtime: { sessionId: SID, persistSession: true } }));
    await until(() => expect(started).toBe(true));
    const second = await s.call(base({ runtime: { resume: SID } }));
    expect(second.status).toBe(409);
    expect(second.body.error).toBe('session_busy');
    release();
    expect((await first).status).toBe(200);
    // Released after the first finished.
    expect((await s.call(base({ runtime: { resume: SID } }))).status).toBe(200);
  });

  test('slot_timeout: no spawn, end line with status slot_timeout', async () => {
    s = setup({ sessionSlots: { waitForSlot: async () => null, release: () => {}, stampPid: () => {} } });
    const res = await s.call(base());
    expect(res.body).toMatchObject({ ok: false, error: 'slot_timeout', taskId: 'task-1' });
    expect(s.calls.runs).toHaveLength(0);
    expect(s.calls.starts).toHaveLength(1);
    expect(s.calls.ends[0].status).toBe('slot_timeout');
  });

  test('429 too_many_waiting', async () => {
    const err = Object.assign(new Error('full'), { code: 'too_many_waiting' });
    s = setup({ sessionSlots: { waitForSlot: async () => { throw err; }, release: () => {}, stampPid: () => {} } });
    const res = await s.call(base());
    expect(res.status).toBe(429);
    expect(res.body.error).toBe('too_many_waiting');
    expect(s.calls.runs).toHaveLength(0);
    expect(s.calls.ends[0].status).toBe('too_many_waiting');
  });

  test('empty tool arrays reach buildTaskArgs unchanged; skipPermissions maps to the argv flag name', async () => {
    const res = await s.call(base({ runtime: { allowedTools: [], tools: [], skipPermissions: true } }));
    expect(res.status).toBe(200);
    const a = s.calls.args[0];
    expect(a.runtime.allowedTools).toEqual([]);
    expect(a.runtime.tools).toEqual([]);
    expect(a.runtime.dangerouslySkipPermissions).toBe(true);
    expect(a).toMatchObject({ model: 'claude-haiku-4-5', effort: 'low', projectCwd: PROJ });
  });

  test('disallowedTools + appendSystemPrompt reach buildTaskArgs unchanged', async () => {
    const disallowedTools = ['WebFetch(domain:localhost)', 'WebFetch(domain:127.0.0.1)', 'Bash(git push:*)', 'Write'];
    const appendSystemPrompt = 'Never fetch localhost.\nBe brief.';
    const res = await s.call(base({ runtime: { disallowedTools, appendSystemPrompt, systemPrompt: 'SYS' } }));
    expect(res.status).toBe(200);
    const a = s.calls.args[0];
    expect(a.runtime.disallowedTools).toEqual(disallowedTools);
    expect(a.runtime.appendSystemPrompt).toBe(appendSystemPrompt);
    expect(a.runtime.systemPrompt).toBe('SYS');
  });

  test('jsonSchema reaches buildTaskArgs unchanged; the envelope (structured_output) is returned as is', async () => {
    const jsonSchema = { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'], additionalProperties: false };
    const envelope = { type: 'result', result: '{"n":7}', structured_output: { n: 7 }, usage: { input_tokens: 1, output_tokens: 1 } };
    s = setup({ runTask: async (o) => { s.calls.runs.push(o); return okRun({ envelope }); } });
    const res = await s.call(base({ runtime: { jsonSchema, outputFormat: 'text' } }));
    expect(res.status).toBe(200);
    expect(s.calls.args[0].runtime.jsonSchema).toEqual(jsonSchema);
    expect(res.body.envelope.structured_output).toEqual({ n: 7 });
    expect(res.body.stdout).toBe('{"n":7}\n');
  });

  test('jsonSchema with the real buildTaskArgs emits --json-schema', async () => {
    const jsonSchema = { type: 'object', properties: { ok: { type: 'boolean' } } };
    s = setup({ buildTaskArgs: require('../taskRun.cjs').buildTaskArgs });
    const res = await s.call(base({ runtime: { jsonSchema } }));
    expect(res.status).toBe(200);
    const argv = s.calls.runs[0].args;
    expect(argv[argv.indexOf('--json-schema') + 1]).toBe(JSON.stringify(jsonSchema));
  });

  test('an unbalanced deny rule answers 400 with no ledger start line', async () => {
    const res = await s.call(base({ runtime: { disallowedTools: ['Bash', 'WebFetch(domain:localhost'] } }));
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_request');
    expect(s.calls.starts).toHaveLength(0);
    expect(s.calls.args).toHaveLength(0);
    expect(s.calls.runs).toHaveLength(0);
  });

  test("a deny rule not starting with a letter answers 400 with no ledger start line (flag injection)", async () => {
    for (const disallowedTools of [['--mcp-config', '/x.json'], ['WebFetch(domain:localhost)', '--settings'], [' -x'], ['-p']]) {
      const res = await s.call(base({ runtime: { disallowedTools } }));
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_request');
    }
    expect(s.calls.starts).toHaveLength(0);
    expect(s.calls.args).toHaveLength(0);
    expect(s.calls.runs).toHaveLength(0);
  });

  test("Kiln's localhost deny rules still reach buildTaskArgs unchanged", async () => {
    const disallowedTools = ['WebFetch(domain:localhost)', 'WebFetch(domain:127.0.0.1)'];
    const res = await s.call(base({ runtime: { disallowedTools } }));
    expect(res.status).toBe(200);
    expect(s.calls.args[0].runtime.disallowedTools).toEqual(disallowedTools);
  });

  test('persistSession without a sessionId records persisted true with sessionId = taskId', async () => {
    const res = await s.call(base({ runtime: { persistSession: true } }));
    expect(res.status).toBe(200);
    expect(s.calls.starts[0]).toMatchObject({ persisted: true, sessionId: 'task-1' });
    expect(s.calls.args[0].runtime.sessionId).toBe('task-1');
    expect(res.body.sessionId).toBe('task-1');
  });

  test('ok path: start before wait, end with usage + cost, 200 shape, batch lane by default', async () => {
    const order = [];
    s = setup({
      ledger: {
        appendTaskStart: async (c, row) => { order.push('start'); s.calls.starts.push(row); },
        appendTaskEnd: async (c, row) => { order.push('end'); s.calls.ends.push(row); },
      },
      sessionSlots: {
        waitForSlot: async (owner, o) => { order.push('wait'); s.calls.waits.push({ owner, ...o }); return 'tok'; },
        stampPid: (t, p) => s.calls.stamped.push([t, p]),
        release: (t) => s.calls.released.push(t),
      },
    });
    const res = await s.call(base({ caller: { pipeline: 'burrow', runId: 'r1', step: 'distill', attempt: 1 } }));
    expect(order).toEqual(['start', 'wait', 'end']);
    expect(s.calls.waits[0]).toMatchObject({ owner: 'task:task-1', lane: 'task-batch', timeoutMs: 120000 });
    expect(s.calls.waits[0].signal).toBeTruthy();
    expect(s.calls.stamped).toEqual([['tok', 1234]]);
    expect(s.calls.released).toEqual(['tok']);
    expect(s.calls.starts[0]).toMatchObject({ taskId: 'task-1', agent: 'dev-lead', missionId: 'm-1', prompt: 'hello', persisted: false, sessionId: null, caller: { pipeline: 'burrow' } });
    expect(s.calls.ends[0]).toMatchObject({ taskId: 'task-1', status: 'ok', costUsd: 0.5, usage: { input_tokens: 10 }, output: '{"result":"hi"}' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true, taskId: 'task-1', status: 'ok', stdout: '{"result":"hi"}', costUsd: 0.5, cliCostUsd: 0.01,
      durationMs: 42, exitCode: 0, model: 'claude-haiku-4-5', effort: 'low', usage: { output_tokens: 5 },
      quota: { rateLimited: false, resetsAt: null },
    });
    expect(typeof res.body.slotWaitMs).toBe('number');
    expect(s.calls.runs[0].timeoutMs).toBe(600000);
    expect(s.calls.runs[0].cwd).toBe(PROJ);
  });

  test('interactive priority uses lane task-interactive; text callers get textStdoutFor', async () => {
    const res = await s.call(base({ priority: 'interactive', runtime: { outputFormat: 'text' } }));
    expect(s.calls.waits[0].lane).toBe('task-interactive');
    expect(res.body.stdout).toBe('hi\n');
  });

  test('caller disconnect aborts the run (caller_gone)', async () => {
    let started = false;
    s = setup({
      runTask: (o) => new Promise((resolve) => {
        started = true;
        o.signal.addEventListener('abort', () => resolve(okRun({ status: 'caller_gone', usage: null, envelope: null, stdout: '' })));
      }),
    });
    const req = fakeReq(base());
    const res = fakeRes();
    const p = s.call(null, { req, res });
    await until(() => expect(started).toBe(true));
    res.destroyed = true;
    req.emit('close');
    await p;
    expect(s.calls.ends[0].status).toBe('caller_gone');
    expect(res.status).toBe(null);
  });

  test('caller disconnect during the slot wait ends caller_gone with no spawn', async () => {
    let started = false;
    s = setup({
      sessionSlots: {
        waitForSlot: (owner, o) => new Promise((resolve) => { started = true; o.signal.addEventListener('abort', () => resolve(null)); }),
        release: () => {}, stampPid: () => {},
      },
    });
    const req = fakeReq(base());
    const res = fakeRes();
    const p = s.call(null, { req, res });
    await until(() => expect(started).toBe(true));
    res.emit('close');
    await p;
    expect(s.calls.runs).toHaveLength(0);
    expect(s.calls.ends[0].status).toBe('caller_gone');
  });
});

describe('POST /admin/tasks stream:true', () => {
  const sbase = (over = {}) => base({ stream: true, ...over });

  test('without stream (or stream:false) the reply is plain JSON', async () => {
    const s = setup();
    const res = await s.call(base({ stream: false }));
    expect(res.status).toBe(200);
    expect(res.chunks).toHaveLength(0);
    expect(res.body).toMatchObject({ ok: true, taskId: 'task-1' });
    expect(res.body).not.toHaveProperty('droppedLines');
  });

  test('400 when stream is not a boolean', async () => {
    const s = setup();
    const res = await s.call(base({ stream: 'yes' }));
    expect(res.status).toBe(400);
  });

  test('refusals before the start line keep their status and JSON body (403, 404)', async () => {
    let s = setup({ taskSwitch: { isTaskSwitchOn: () => false } });
    let res = await s.call(sbase());
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ ok: false, error: 'tasks_disabled' });
    expect(res.chunks).toHaveLength(0);
    s = setup({ resolveInfo: async () => ({ personaFound: false }) });
    res = await s.call(sbase());
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ ok: false, error: 'unknown_agent' });
    expect(res.chunks).toHaveLength(0);
  });

  test('started line is written before the slot is granted; then running, stdout lines in order, result', async () => {
    let grant;
    const s = setup({
      sessionSlots: {
        waitForSlot: () => new Promise((r) => { grant = r; }),
        stampPid: () => {}, release: () => {},
      },
      runTask: async (o) => {
        o.onStdoutLine('{"type":"system","subtype":"init"}');
        o.onStdoutLine('plain text');
        o.onStdoutLine('[1,2]');
        o.onStdoutLine('{"type":"assistant","message":{}}');
        return okRun();
      },
    });
    const res = fakeRes();
    const p = s.call(null, { req: fakeReq(sbase()), res });
    await until(() => expect(grant).toBeTypeOf('function'));
    expect(res.status).toBe(200);
    expect(res.headers['Content-Type']).toBe('application/x-ndjson');
    expect(res.writableEnded).toBe(false);
    const first = res.lines();
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ type: 'sm_task_started', taskId: 'task-1', model: 'claude-haiku-4-5', effort: 'low', sessionId: null });
    expect(typeof first[0].startedAt).toBe('string');
    expect(Object.keys(first[0]).sort()).toEqual(['effort', 'model', 'sessionId', 'startedAt', 'taskId', 'type']);
    grant('tok');
    await p;
    const lines = res.lines();
    expect(lines.map((l) => l.type)).toEqual(['sm_task_started', 'sm_task_running', 'system', 'sm_task_stdout', 'sm_task_stdout', 'assistant', 'sm_task_result']);
    expect(typeof lines[1].slotWaitMs).toBe('number');
    expect(lines[2]).toEqual({ type: 'system', subtype: 'init' });
    expect(lines[3]).toEqual({ type: 'sm_task_stdout', text: 'plain text' });
    expect(lines[4]).toEqual({ type: 'sm_task_stdout', text: '[1,2]' });
    expect(res.writableEnded).toBe(true);
    expect(res.body).toBe(null);

    // The result line = the non-stream 200 reply's keys + droppedLines.
    const plain = await setup().call(base());
    const result = lines[6];
    const { type, droppedLines, ...rest } = result;
    expect(droppedLines).toBe(0);
    expect(Object.keys(rest).sort()).toEqual(Object.keys(plain.body).sort());
    expect(rest).toMatchObject({ ok: true, taskId: 'task-1', status: 'ok', costUsd: 0.5 });
    expect(s.calls.ends).toHaveLength(1);
    const raw = res.chunks.join('');
    expect(raw).not.toMatch(/stderrTail/);
  });

  test('onStdoutLine is passed in every mode (live registry); a non-stream run writes no NDJSON', async () => {
    let seen;
    const s = setup({
      runTask: async (o) => { seen = o; o.onStdoutLine('{"n":1}'); o.onStdoutLine('text'); return okRun(); },
    });
    const res = await s.call(base());
    expect(typeof seen.onStdoutLine).toBe('function');
    expect(res.chunks).toEqual([]);
    expect(res.body).toMatchObject({ ok: true, status: 'ok' });
  });

  test('slot_timeout after the start line ends with an error result line and a ledger end line', async () => {
    const s = setup({ sessionSlots: { waitForSlot: async () => null, stampPid: () => {}, release: () => {} } });
    const res = await s.call(sbase());
    expect(res.status).toBe(200);
    const lines = res.lines();
    expect(lines.map((l) => l.type)).toEqual(['sm_task_started', 'sm_task_result']);
    expect(lines[1]).toMatchObject({ type: 'sm_task_result', ok: false, error: 'slot_timeout', taskId: 'task-1' });
    expect(typeof lines[1].slotWaitMs).toBe('number');
    expect(s.calls.ends[0].status).toBe('slot_timeout');
    expect(s.calls.runs).toHaveLength(0);
    expect(res.writableEnded).toBe(true);
  });

  test('a close during the run aborts it (caller_gone) even after the 200 head was written', async () => {
    let started = false;
    const s = setup({
      runTask: (o) => new Promise((resolve) => {
        started = true;
        o.signal.addEventListener('abort', () => resolve(okRun({ status: 'caller_gone', usage: null, envelope: null, stdout: '' })));
      }),
    });
    const req = fakeReq(sbase());
    const res = fakeRes();
    const p = s.call(null, { req, res });
    await until(() => expect(started).toBe(true));
    expect(res.status).toBe(200);
    res.destroyed = true;
    res.emit('close');
    await p;
    expect(s.calls.ends[0].status).toBe('caller_gone');
    expect(res.lines().map((l) => l.type)).toEqual(['sm_task_started', 'sm_task_running']);
  });

  test('a close during the slot wait aborts it (caller_gone)', async () => {
    let started = false;
    const s = setup({
      sessionSlots: {
        waitForSlot: (owner, o) => new Promise((resolve) => { started = true; o.signal.addEventListener('abort', () => resolve(null)); }),
        release: () => {}, stampPid: () => {},
      },
    });
    const req = fakeReq(sbase());
    const res = fakeRes();
    const p = s.call(null, { req, res });
    await until(() => expect(started).toBe(true));
    req.emit('close');
    await p;
    expect(s.calls.runs).toHaveLength(0);
    expect(s.calls.ends[0].status).toBe('caller_gone');
  });

  test('lines are skipped and counted while writableLength exceeds 8 MiB', async () => {
    let res;
    const s = setup({
      runTask: async (o) => {
        o.onStdoutLine('{"n":1}');
        res.writableLength = 8 * 1024 * 1024 + 1;
        o.onStdoutLine('{"n":2}');
        o.onStdoutLine('text 3');
        res.writableLength = 0;
        o.onStdoutLine('{"n":4}');
        return okRun();
      },
    });
    res = fakeRes();
    await s.call(null, { req: fakeReq(sbase()), res });
    const lines = res.lines();
    expect(lines.filter((l) => 'n' in l).map((l) => l.n)).toEqual([1, 4]);
    expect(lines[lines.length - 1]).toMatchObject({ type: 'sm_task_result', droppedLines: 2 });
  });
});

describe('held interactive slot re-sync from the switch file', () => {
  test('POST /admin/tasks syncs once, before the switch check', async () => {
    const s = setup();
    const res = await s.call(base());
    expect(res.status).toBe(200);
    expect(s.calls.order).toEqual(['sync', 'switch']);
  });

  test('syncs before a 403 tasks_disabled too', async () => {
    const order = [];
    const s = setup({
      syncInteractiveReserve: () => { order.push('sync'); return false; },
      taskSwitch: { isTaskSwitchOn: () => { order.push('switch'); return false; } },
    });
    const res = await s.call(base());
    expect(res.status).toBe(403);
    expect(order).toEqual(['sync', 'switch']);
  });

  test('a 400 body never reaches the sync', async () => {
    const s = setup();
    const res = await s.call(base({ prompt: '' }));
    expect(res.status).toBe(400);
    expect(s.calls.order).toEqual([]);
  });

  test('a throwing sync still yields the normal response', async () => {
    const s = setup({ syncInteractiveReserve: () => { throw new Error('boom'); } });
    const res = await s.call(base());
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    const s2 = setup({
      syncInteractiveReserve: () => { throw new Error('boom'); },
      taskSwitch: { isTaskSwitchOn: () => false },
    });
    const res2 = await s2.call(base());
    expect(res2.status).toBe(403);
    expect(res2.body.error).toBe('tasks_disabled');
  });

  test('POST /admin/tasks/import syncs once before the switch check, also before a 403', async () => {
    const order = [];
    const s = setup({
      syncInteractiveReserve: () => { order.push('sync'); return false; },
      taskSwitch: { isTaskSwitchOn: () => { order.push('switch'); return false; } },
    });
    const res = await s.callImport({ cwd: PROJ, records: [] });
    // records: [] fails the schema (1-100) → never reaches the sync
    expect(res.status).toBe(400);
    expect(order).toEqual([]);
    const res2 = await s.callImport({ cwd: PROJ, records: [{}] });
    if (res2.status === 400) throw new Error('import body unexpectedly invalid: ' + JSON.stringify(res2.body));
    expect(res2.status).toBe(403);
    expect(order).toEqual(['sync', 'switch']);
  });

  test('import: a throwing sync still yields the normal 403', async () => {
    const s = setup({
      syncInteractiveReserve: () => { throw new Error('boom'); },
      taskSwitch: { isTaskSwitchOn: () => false },
    });
    const res = await s.callImport({ cwd: PROJ, records: [{}] });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('tasks_disabled');
  });

  test('real sync: switch file on → reserve on after one POST; file off → reserve off even on a 403', async () => {
    const slots = require('../../scheduler/sessionSlots.cjs');
    slots.__resetForTests();
    let fileOn = true;
    const fakeSwitch = { isTaskSwitchOn: () => fileOn, anyTaskSwitchOn: () => fileOn };
    // Same body as taskSwitch.syncInteractiveReserve, over a fake switch store.
    const sync = () => slots.setInteractiveReserve(fakeSwitch.anyTaskSwitchOn()) === true;
    const s = setup({ taskSwitch: fakeSwitch, syncInteractiveReserve: sync });
    expect(slots.snapshot().reserve).toBe(0);
    expect((await s.call(base())).status).toBe(200);
    expect(slots.snapshot().reserve).toBe(1);
    fileOn = false;
    const res = await s.call(base());
    expect(res.status).toBe(403);
    expect(slots.snapshot().reserve).toBe(0);
    slots.__resetForTests();
  });
});

describe('usage hold', () => {
  const HOLD = {
    reason: 'utilization-held', window: 'seven_day', percent: 93, threshold: 90,
    resetsAt: '2026-11-27T10:00:00.000Z', detail: 'seven_day window at 93% ≥ 90%, resets 2026-11-27T10:00:00.000Z',
  };
  const holdShape = { reason: HOLD.reason, window: HOLD.window, percent: HOLD.percent, threshold: HOLD.threshold, resetsAt: HOLD.resetsAt };

  test('a hold gives 429 usage_held, with no start line, wait or run (JSON)', async () => {
    const s = setup({ usageHold: () => HOLD });
    const res = await s.call(base());
    expect(res.status).toBe(429);
    expect(res.body).toMatchObject({ ok: false, error: 'usage_held', hold: holdShape, detail: HOLD.detail });
    expect(res.body.hint).toMatch(/resetsAt/);
    expect(res.body.hint).toMatch(/GET \/admin\/usage-hold/);
    expect(s.calls.starts).toHaveLength(0);
    expect(s.calls.waits).toHaveLength(0);
    expect(s.calls.runs).toHaveLength(0);
    expect(s.calls.ends).toHaveLength(0);
  });

  test('a script-lane hold notes one refusal named by caller.pipeline, else agent', async () => {
    const holdKey = require('../../../scheduler/utilizationHold.cjs').holdIdentityKey(HOLD);
    const s = setup({ usageHold: () => HOLD });
    expect((await s.call(base({ caller: { pipeline: 'daily-digest' } }))).status).toBe(429);
    expect(s.calls.notes).toEqual([{ cwd: PROJ, kind: 'task', name: 'daily-digest', holdKey }]);
    const t = setup({ usageHold: () => HOLD });
    await t.call(base());
    expect(t.calls.notes).toEqual([{ cwd: PROJ, kind: 'task', name: 'dev-lead', holdKey }]);
  });

  test('a throwing noteHeld still answers 429', async () => {
    const s = setup({ usageHold: () => HOLD, noteHeld: () => { throw new Error('note broke'); } });
    const res = await s.call(base());
    expect(res.status).toBe(429);
    expect(res.body.error).toBe('usage_held');
  });

  test('a 503 usage_hold_error notes nothing', async () => {
    const s = setup({ usageHold: () => { throw new Error('x'); } });
    expect((await s.call(base())).status).toBe(503);
    expect(s.calls.notes).toEqual([]);
  });

  test('the default hold is scheduler.currentScriptJobHold for both reads, never currentUsageHold', async () => {
    const scheduler = require('../../../scheduler.cjs');
    const script = vi.spyOn(scheduler, 'currentScriptJobHold').mockReturnValue(null);
    const queue = vi.spyOn(scheduler, 'currentUsageHold').mockReturnValue(null);
    try {
      const s = setup({ usageHold: undefined });
      const res = await s.call(base());
      expect(res.status).toBe(200);
      expect(script).toHaveBeenCalledTimes(2);
      expect(queue).not.toHaveBeenCalled();
    } finally {
      script.mockRestore();
      queue.mockRestore();
    }
  });

  test('a hold gives the same 429 JSON in stream mode, with no NDJSON head', async () => {
    const s = setup({ usageHold: () => HOLD });
    const res = await s.call(base({ stream: true }));
    expect(res.status).toBe(429);
    expect(res.headers && res.headers['Content-Type']).not.toBe('application/x-ndjson');
    expect(res.chunks).toHaveLength(0);
    expect(res.body).toMatchObject({ ok: false, error: 'usage_held', hold: holdShape });
    expect(s.calls.starts).toHaveLength(0);
    expect(s.calls.waits).toHaveLength(0);
    expect(s.calls.runs).toHaveLength(0);
  });

  test("usageHold: () => null leaves the ok path unchanged", async () => {
    const a = await setup().call(base());
    const b = await setup({ usageHold: () => null }).call(base());
    expect(b.status).toBe(200);
    // slotWaitMs is measured wall-clock; every other field must match exactly.
    const { slotWaitMs: wa, ...restA } = a.body;
    const { slotWaitMs: wb, ...restB } = b.body;
    expect(restB).toEqual(restA);
    expect(typeof wb).toBe(typeof wa);
  });

  test("priority: 'interactive' is refused the same way", async () => {
    const s = setup({ usageHold: () => HOLD });
    const res = await s.call(base({ priority: 'interactive' }));
    expect(res.status).toBe(429);
    expect(res.body.error).toBe('usage_held');
    expect(s.calls.starts).toHaveLength(0);
    expect(s.calls.runs).toHaveLength(0);
  });

  test('a throwing usageHold gives 503 usage_hold_error before any ledger line', async () => {
    const s = setup({ usageHold: () => { throw new Error('reading broke'); } });
    const res = await s.call(base());
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ ok: false, error: 'usage_hold_error' });
    expect(res.body.details).toMatch(/reading broke/);
    expect(s.calls.starts).toHaveLength(0);
    expect(s.calls.waits).toHaveLength(0);
    expect(s.calls.runs).toHaveLength(0);
  });

  const heldAfterWait = (over = {}) => {
    let reads = 0;
    return setup({ usageHold: () => (++reads >= 2 ? HOLD : null), ...over });
  };

  test('a hold that appears after the slot wait ends usage_held, releases the token, never runs (JSON)', async () => {
    const s = heldAfterWait();
    const res = await s.call(base());
    expect(res.status).toBe(429);
    expect(res.body).toMatchObject({ ok: false, error: 'usage_held', hold: holdShape, taskId: 'task-1' });
    expect(typeof res.body.slotWaitMs).toBe('number');
    expect(s.calls.starts).toHaveLength(1);
    expect(s.calls.waits).toHaveLength(1);
    expect(s.calls.released).toEqual(['tok']);
    expect(s.calls.runs).toHaveLength(0);
    expect(s.calls.ends).toHaveLength(1);
    expect(s.calls.ends[0]).toMatchObject({ taskId: 'task-1', status: 'usage_held' });
    expect(typeof s.calls.ends[0].slotWaitMs).toBe('number');
    expect(s.calls.notes).toHaveLength(1);
    expect(s.calls.notes[0]).toMatchObject({ kind: 'task', name: 'dev-lead' });
  });

  test('a hold that appears after the slot wait ends with an sm_task_result line (stream)', async () => {
    const s = heldAfterWait();
    const res = await s.call(base({ stream: true }));
    expect(res.status).toBe(200);
    const lines = res.lines();
    expect(lines[0].type).toBe('sm_task_started');
    expect(lines.some((l) => l.type === 'sm_task_running')).toBe(false);
    const last = lines[lines.length - 1];
    expect(last).toMatchObject({ type: 'sm_task_result', ok: false, error: 'usage_held', taskId: 'task-1', hold: holdShape, detail: HOLD.detail });
    expect(typeof last.slotWaitMs).toBe('number');
    expect(s.calls.released).toEqual(['tok']);
    expect(s.calls.runs).toHaveLength(0);
    expect(s.calls.ends[0].status).toBe('usage_held');
  });

  const throwsAfterWait = () => {
    let reads = 0;
    return setup({ usageHold: () => { if (++reads >= 2) throw new Error('late'); return null; } });
  };

  test('a throw on the slot-grant re-read answers 503 usage_hold_error, ends usage_held, nothing spawned (JSON)', async () => {
    const s = throwsAfterWait();
    const res = await s.call(base());
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ ok: false, error: 'usage_hold_error', taskId: 'task-1', details: 'late' });
    expect(typeof res.body.slotWaitMs).toBe('number');
    expect(res.body.hold).toBeUndefined();
    expect(s.calls.released).toEqual(['tok']);
    expect(s.calls.runs).toHaveLength(0);
    expect(s.calls.ends).toHaveLength(1);
    expect(s.calls.ends[0]).toMatchObject({ taskId: 'task-1', status: 'usage_held' });
    expect(typeof s.calls.ends[0].slotWaitMs).toBe('number');
  });

  test('a throw on the slot-grant re-read ends with an sm_task_result usage_hold_error line (stream)', async () => {
    const s = throwsAfterWait();
    const res = await s.call(base({ stream: true }));
    expect(res.status).toBe(200);
    const lines = res.lines();
    expect(lines[0].type).toBe('sm_task_started');
    expect(lines.some((l) => l.type === 'sm_task_running')).toBe(false);
    const last = lines[lines.length - 1];
    expect(last).toMatchObject({ type: 'sm_task_result', ok: false, error: 'usage_hold_error', taskId: 'task-1', details: 'late' });
    expect(typeof last.slotWaitMs).toBe('number');
    expect(last.hold).toBeUndefined();
    expect(s.calls.released).toEqual(['tok']);
    expect(s.calls.runs).toHaveLength(0);
    expect(s.calls.ends[0].status).toBe('usage_held');
  });

  test('two refusals under one hold append one audit event; a clear re-arms it', async () => {
    let hold = HOLD;
    const s = setup({ usageHold: () => hold });
    await s.call(base());
    await s.call(base());
    expect(s.calls.audits).toEqual([{ kind: 'task_usage_held', cwd: PROJ, ...holdShape }]);
    hold = null;
    expect((await s.call(base())).status).toBe(200);
    hold = HOLD;
    await s.call(base());
    expect(s.calls.audits).toHaveLength(2);
  });
});

describe('POST /admin/tasks/import provider (real ledger)', () => {
  const realLedger = require('../taskLedger.cjs');
  let cwd; let home; let h; let priced; let n;
  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-taskprov-'));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-taskprov-home-'));
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    realLedger._resetForTests();
    priced = [];
    n = 0;
    h = new Map();
    registerAdminRoute({ registerRoute: (m, u, fn) => { h.set(`${m} ${u}`, fn); } }, {
      resolveProjectRoot: (c) => c,
      syncInteractiveReserve: () => false,
      taskSwitch: { isTaskSwitchOn: () => true },
      costOfUsage: (model) => { priced.push(model); return { costUsd: 0.5 }; },
      randomUUID: () => `p-${++n}`,
      usageHold: () => null,
      appendAuditEvent: () => {},
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });
  const imp = async (records) => { const res = fakeRes(); await h.get('POST /admin/tasks/import')(fakeReq({ cwd, records }), res); return res; };
  const get = async (route, params) => { const res = fakeRes(); await h.get(`GET ${route}`)({}, res, new URLSearchParams({ cwd, ...params })); return res; };
  const rec = (importId, over = {}) => ({
    importId, model: 'claude-haiku-4-5', missionId: 'burrow-image', startedAt: '2026-11-20T10:00:00.000Z',
    durationMs: 1000, status: 'ok', ...over,
  });

  test('a google import keeps the caller cost, never reprices, and round-trips', async () => {
    const res = await imp([rec('g', {
      provider: 'google', model: 'gemini-2.5-flash-image', usage: { input_tokens: 1290, output_tokens: 1290 },
      costUsd: 0.039, caller: { pipeline: 'burrow-images' }, prompt: 'draw a fox', output: 'file:///tmp/x.png',
    })]);
    expect(res.body).toMatchObject({ ok: true, imported: 1, rejected: [] });
    expect(priced).toEqual([]);
    const list = await get('/admin/tasks', {});
    const t = list.body.tasks[0];
    expect(t).toMatchObject({ provider: 'google', model: 'gemini-2.5-flash-image', caller: { pipeline: 'burrow-images' }, costUsd: 0.039, cliCostUsd: 0.039 });
    const detail = await get('/admin/task', { id: t.taskId });
    expect(detail.body.task).toMatchObject({ provider: 'google', prompt: 'draw a fox', output: 'file:///tmp/x.png' });
  });

  test('a non-anthropic import without costUsd stores null; anthropic still reprices', async () => {
    await imp([rec('g', { provider: 'google', usage: { input_tokens: 5 } }), rec('a', { provider: 'anthropic', usage: { input_tokens: 5 }, costUsd: 9 })]);
    expect(priced).toEqual(['claude-haiku-4-5']);
    const { tasks } = (await get('/admin/tasks', {})).body;
    expect(tasks.find((t) => t.importId === 'g')).toMatchObject({ costUsd: null, cliCostUsd: null });
    expect(tasks.find((t) => t.importId === 'a')).toMatchObject({ provider: 'anthropic', costUsd: 0.5, cliCostUsd: 9 });
  });

  test('a bad provider rejects only that record', async () => {
    const res = await imp([rec('x', { provider: 'Google AI' }), rec('y', { provider: '' }), rec('z')]);
    expect(res.body.imported).toBe(1);
    expect(res.body.rejected.map((r) => r.index)).toEqual([0, 1]);
    for (const r of res.body.rejected) expect(r.error).toMatch(/provider:/);
  });

  test('groupBy=step answers groups; filters apply; bad groupBy is 400', async () => {
    expect((await get('/admin/tasks', { groupBy: 'step' })).body).toEqual({ ok: true, groups: [] });
    await imp([rec('g', { provider: 'google', costUsd: 1, caller: { pipeline: 'p', step: 's' } }), rec('a', { caller: { pipeline: 'p', step: 's' } })]);
    const all = (await get('/admin/tasks', { groupBy: 'step', limit: '1' })).body;
    expect(all.ok).toBe(true);
    expect(all.groups).toEqual([{ pipeline: 'p', step: 's', source: 'direct', tasks: 2, costUsd: 1, uncostedTasks: 1 }]);
    const g = (await get('/admin/tasks', { groupBy: 'step', provider: 'google' })).body;
    expect(g.groups[0]).toMatchObject({ tasks: 1, costUsd: 1 });
    const bad = await get('/admin/tasks', { groupBy: 'agent' });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('invalid_request');
  });

  test('provider filter; an unset provider reads anthropic', async () => {
    await imp([rec('g', { provider: 'google' }), rec('a')]);
    const g = (await get('/admin/tasks', { provider: 'google' })).body;
    expect(g.total).toBe(1);
    expect(g.tasks[0].importId).toBe('g');
    const a = (await get('/admin/tasks', { provider: 'anthropic' })).body;
    expect(a.total).toBe(1);
    expect(a.tasks[0]).toMatchObject({ importId: 'a', provider: 'anthropic' });
  });
});

describe('Task route unions the project MCP pool', () => {
  const { buildTaskArgs } = require('../taskRun.cjs');
  async function run(approved, runtime) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-poolhome-'));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-poolcwd-'));
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({
      mcpServers: { A: { command: 'node', args: ['a.js'] } },
      projects: { [cwd]: approved ? { enabledMcpjsonServers: ['B'] } : {} },
    }));
    fs.writeFileSync(path.join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { B: { command: 'node', args: ['b.js'] } } }));
    try {
      const { calls, call } = setup({
        mcpHome: home,
        resolveProjectRoot: (c) => c,
        resolveInfo: async () => ({ personaFound: true, resolvedModelId: 'sonnet', personaEffort: 'low', declaredMcpServers: ['A'] }),
        buildTaskArgs: (o) => { calls.args.push(o); return buildTaskArgs(o); },
      });
      const res = await call(base(runtime ? { cwd, runtime } : { cwd }));
      expect(res.status).not.toBe(400);
      const argv = buildTaskArgs(calls.args[0]);
      const i = argv.indexOf('--mcp-config');
      return argv.slice(i + 1).join(' ');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  }
  test('persona A + approved project B → --mcp-config has A and B', async () => {
    const s = await run(true);
    expect(s).toContain('"A"');
    expect(s).toContain('"B"');
  });
  test('unapproved project B → argv omits B', async () => {
    const s = await run(false);
    expect(s).toContain('"A"');
    expect(s).not.toContain('"B"');
  });
  test('runtime.strictMcpConfig: true → approved project B never loads (Kiln isolation)', async () => {
    const own = path.join(os.tmpdir(), `sm-strict-${process.pid}-${Date.now()}.json`);
    fs.writeFileSync(own, JSON.stringify({ mcpServers: { kiln: { command: 'node', args: ['k.js'] } } }));
    try {
      const s = await run(true, { strictMcpConfig: true, mcpConfig: [own] });
      expect(s).toContain(own);
      expect(s).not.toContain('"B"');
    } finally {
      fs.rmSync(own, { force: true });
    }
  });
});

describe('POST /admin/tasks ledger: session-manager (RULE-17)', () => {
  const OWN = process.env.SM_OWN_LEDGER_CWD || fs.mkdtempSync(path.join(os.tmpdir(), 'sm-ownledger-'));
  const mk = (over = {}) => {
    const rows = { starts: [], ends: [] };
    const s = setup({
      smOwnLedgerCwd: () => OWN,
      servedRunId: (c) => c,
      ledger: {
        appendTaskStart: async (cwd, row) => { rows.starts.push({ cwd, row }); },
        appendTaskEnd: async (cwd, row) => { rows.ends.push({ cwd, row }); },
      },
      ...over,
    });
    return { s, rows };
  };

  test('rows land under the own root, runId forced, ledgerCwd in body; spawn keeps served root', async () => {
    const { s, rows } = mk();
    let liveDuring = null;
    s.deps.runTask = async (o) => {
      const { liveTaskIdsFor } = require('../taskAdminRoutes.cjs');
      liveDuring = { own: liveTaskIdsFor(OWN), served: liveTaskIdsFor(PROJ) };
      return okRun();
    };
    const res = await s.call(base({ ledger: 'session-manager', caller: { pipeline: 'p', runId: 'theirs' } }));
    expect(res.status).toBe(200);
    expect(res.body.ledgerCwd).toBe(OWN);
    expect(rows.starts.map((r) => r.cwd)).toEqual([OWN]);
    expect(rows.ends.every((r) => r.cwd === OWN)).toBe(true);
    expect(rows.starts.concat(rows.ends).some((r) => r.cwd === PROJ)).toBe(false);
    expect(rows.starts[0].row.caller).toEqual({ pipeline: 'p', runId: PROJ });
    expect(s.calls.args[0].projectCwd).toBe(PROJ);
    expect(liveDuring).not.toBeNull();
    expect(liveDuring.own).toContain('task-1');
    expect(liveDuring.served).not.toContain('task-1');
  });

  test('without the field: served root, caller untouched, no ledgerCwd', async () => {
    const { s, rows } = mk();
    const res = await s.call(base({ caller: { runId: 'theirs' } }));
    expect(res.status).toBe(200);
    expect(res.body.ledgerCwd).toBeUndefined();
    expect(rows.starts[0].cwd).toBe(PROJ);
    expect(rows.starts[0].row.caller).toEqual({ runId: 'theirs' });
  });

  test('503 own_ledger_unavailable before any spawn or ledger write', async () => {
    const { s, rows } = mk({ smOwnLedgerCwd: () => null });
    const res = await s.call(base({ ledger: 'session-manager' }));
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ ok: false, error: 'own_ledger_unavailable' });
    expect(rows.starts).toHaveLength(0);
    expect(s.calls.runs).toHaveLength(0);
  });

  test('invalid ledger value is 400', async () => {
    const { s } = mk();
    const res = await s.call(base({ ledger: 'self' }));
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_request');
  });
});

describe('Task route prompt cache', () => {
  let home;
  beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'task-pc-')); });
  afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

  test('decided-loadout persona: agentDeny + settingsFragment (plugins off) reach buildArgs', async () => {
    fs.mkdirSync(path.join(home, '.claude', 'agents'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'p@m': true } }));
    for (const n of ['alpha', 'beta']) fs.writeFileSync(path.join(home, '.claude', 'agents', `${n}.md`), '---\n---\n');
    const s = setup({
      promptCacheHome: home,
      cliCaps: { ensureCliCapsProbed: async () => {}, excludeDynamicSectionsArgs: () => ['--exclude-dynamic-system-prompt-sections'] },
      resolveInfo: async () => ({ personaFound: true, resolvedModelId: 'claude-haiku-4-5', personaEffort: 'low', loadout: 'decided', tools: ['Read', 'Agent(beta)'] }),
    });
    const res = await s.call(base({ runtime: { tools: ['Agent'] } }));
    expect(res.status).toBe(200);
    const pc = s.calls.args[0].promptCache;
    expect(pc.agentDeny).toEqual(['--disallowedTools=Agent(alpha)']);
    expect(pc.settingsFragment.skillListingBudgetFraction).toBe(0.003);
    expect(pc.settingsFragment.enabledPlugins).toEqual({ 'p@m': false });
    expect(pc.excludeDynamicArgs).toEqual(['--exclude-dynamic-system-prompt-sections']);
  });

  test('unreadable settings.json: empty parts, no throw, the Task still starts', async () => {
    const s = setup({
      promptCacheHome: path.join(home, 'missing'),
      cliCaps: { ensureCliCapsProbed: async () => { throw new Error('probe'); }, excludeDynamicSectionsArgs: () => { throw new Error('x'); } },
      resolveInfo: async () => ({ personaFound: true, resolvedModelId: 'claude-haiku-4-5', personaEffort: 'low', loadout: 'decided', tools: ['Read'] }),
    });
    const res = await s.call(base());
    expect(res.status).toBe(200);
    expect(s.calls.runs).toHaveLength(1);
    const pc = s.calls.args[0].promptCache;
    expect(pc.agentDeny).toEqual([]);
    expect(pc.excludeDynamicArgs).toEqual([]);
    expect(pc.settingsFragment.enabledPlugins).toBeUndefined();
  });
});

describe('POST /admin/tasks without agent (body model + effort)', () => {
  const NEVER = async () => { throw new Error('must not be called'); };
  const nb = (over = {}) => ({ cwd: PROJ, missionId: 'm-1', prompt: 'hello', model: 'claude-sonnet-4-5', effort: 'high', ...over });

  test('buildTaskArgs gets exactly that model + effort; pool-only MCP (empty); skillDeny []', async () => {
    const s = setup({ resolveInfo: NEVER, knownMcpServers: () => ({}) });
    const res = await s.call(nb({ model: '  claude-sonnet-4-5  ' }));
    expect(res.status).toBe(200);
    expect(s.calls.args[0]).toMatchObject({ model: 'claude-sonnet-4-5', effort: 'high', declaredMcpServers: [], skillDeny: [] });
    expect(s.calls.starts[0].agent).toBe('task');
    expect(res.body).toMatchObject({ model: 'claude-sonnet-4-5', effort: 'high' });
  });

  test('declaredMcpServers is the approved project pool', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-nbhome-'));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-nbcwd-'));
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({
      mcpServers: { A: { command: 'node', args: ['a.js'] } },
      projects: { [cwd]: { enabledMcpjsonServers: ['B'] } },
    }));
    fs.writeFileSync(path.join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { B: { command: 'node', args: ['b.js'] } } }));
    try {
      const s = setup({ resolveInfo: NEVER, mcpHome: home });
      const res = await s.call(nb({ cwd }));
      expect(res.status).toBe(200);
      expect(s.calls.args[0].declaredMcpServers).toEqual(['B']);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('400 invalid_request: missing effort, missing model, neither, agent+model, agent+effort, bad efforts', async () => {
    const s = setup({ resolveInfo: NEVER });
    for (const body of [
      nb({ effort: undefined }),
      nb({ model: undefined }),
      { cwd: PROJ, missionId: 'm-1', prompt: 'hello' },
      nb({ agent: 'dev-lead', effort: undefined }),
      nb({ agent: 'dev-lead', model: undefined }),
      nb({ agent: 'dev-lead' }),
      nb({ effort: 'inherit' }),
      nb({ effort: 'auto' }),
      nb({ effort: 'bogus' }),
      nb({ model: 'x'.repeat(201) }),
    ]) {
      const res = await s.call(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error).toBe('invalid_request');
    }
    expect(s.calls.starts).toHaveLength(0);
  });

  test('400 comes before the switch check', async () => {
    const s = setup({ resolveInfo: NEVER, taskSwitch: { isTaskSwitchOn: () => { throw new Error('switch read'); } } });
    const res = await s.call(nb({ effort: 'inherit' }));
    expect(res.status).toBe(400);
  });

  test("model 'inherit' → 422 model_unresolved, agent 'task'", async () => {
    const s = setup({ resolveInfo: NEVER });
    const res = await s.call(nb({ model: 'inherit' }));
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ ok: false, error: 'model_unresolved', agent: 'task' });
    expect(s.calls.runs).toHaveLength(0);
  });

  test("agent: 'task' still resolves a persona of that name", async () => {
    const seen = [];
    const s = setup({ resolveInfo: async (a) => { seen.push(a.agent); return { personaFound: false }; } });
    const res = await s.call(base({ agent: 'task' }));
    expect(seen).toEqual(['task']);
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: 'unknown_agent', agent: 'task' });
  });

  test("a usage-held no-agent request notes the hold under name 'task'", async () => {
    const HOLD = { reason: 'utilization', window: 'five_hour', percent: 95, threshold: 90, resetsAt: '2026-12-20T00:00:00.000Z' };
    const s = setup({ resolveInfo: NEVER, usageHold: () => HOLD });
    const res = await s.call(nb());
    expect(res.status).toBe(429);
    expect(s.calls.notes).toHaveLength(1);
    expect(s.calls.notes[0]).toMatchObject({ kind: 'task', name: 'task' });
  });

  test('full 200 path writes a ledger start line with agent task (real ledger)', async () => {
    const realLedger = require('../taskLedger.cjs');
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-nbledger-'));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-nbledger-home-'));
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    realLedger._resetForTests();
    try {
      const s = setup({ resolveInfo: NEVER, knownMcpServers: () => ({}), ledger: realLedger });
      const res = await s.call(nb({ cwd }));
      expect(res.status).toBe(200);
      const { tasks } = await realLedger.listTasks(cwd, {});
      expect(tasks).toHaveLength(1);
      expect(tasks[0]).toMatchObject({ taskId: 'task-1', agent: 'task', model: 'claude-sonnet-4-5', effort: 'high' });
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
