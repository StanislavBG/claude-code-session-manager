/**
 * runClaudeP.test.cjs — the prompt travels on stdin, never in argv (E2BIG at 128 KB).
 *
 * Run: timeout 120 npx vitest run src/main/lib/claude/__tests__/runClaudeP.test.cjs
 */

'use strict';

import { test, expect, afterEach, vi } from 'vitest';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeClaudeStub, reapClaudeStubs } = require('../../../../../tests/helpers/claudeStub.cjs');
const { runClaudeP } = require('../runClaudeP.cjs');

const prevBin = process.env.SM_CLAUDE_BIN;
afterEach(() => {
  if (prevBin === undefined) delete process.env.SM_CLAUDE_BIN; else process.env.SM_CLAUDE_BIN = prevBin;
  reapClaudeStubs();
});

test('a 300 KB prompt goes over stdin; no argv element reaches 128 KB', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runclaudep-'));
  const argvFile = path.join(dir, 'argv.json');
  process.env.SM_CLAUDE_BIN = writeClaudeStub({
    body: `
if (process.argv.indexOf('-p') < 0) { process.stdout.write('stub 0.0.0\\n'); process.exit(0); }
require('node:fs').writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write(String(Buffer.byteLength(readPrompt(), 'utf8')));
process.exit(0);
`,
  });
  const prompt = 'x'.repeat(300 * 1024);
  const res = await runClaudeP(prompt, { model: 'sonnet', timeoutMs: 60_000 });
  expect(res.ok).toBe(true);
  expect(res.out.trim()).toBe(String(300 * 1024));
  const argv = JSON.parse(fs.readFileSync(argvFile, 'utf8'));
  expect(argv[0]).toBe('-p');
  expect(argv[1]).toBe('--model');
  for (const a of argv) expect(Buffer.byteLength(a, 'utf8')).toBeLessThan(131072);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('argv carries the tool-rules sandbox: one skip-permissions, one --settings denying ~/.npmrc', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runclaudep-'));
  const argvFile = path.join(dir, 'argv.json');
  process.env.SM_CLAUDE_BIN = writeClaudeStub({
    body: `
if (process.argv.indexOf('-p') < 0) { process.stdout.write('stub 0.0.0\\n'); process.exit(0); }
require('node:fs').writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));
readPrompt();
process.stdout.write('ok');
process.exit(0);
`,
  });
  const res = await runClaudeP('hello', { model: 'sonnet', timeoutMs: 60_000 });
  expect(res.ok).toBe(true);
  const argv = JSON.parse(fs.readFileSync(argvFile, 'utf8'));
  expect(argv.filter((a) => a === '--dangerously-skip-permissions')).toHaveLength(1);
  const settingsIdx = argv.reduce((acc, a, i) => (a === '--settings' ? [...acc, i] : acc), []);
  expect(settingsIdx).toHaveLength(1);
  const settings = JSON.parse(argv[settingsIdx[0] + 1]);
  expect(settings.permissions.deny).toContain(`Read(/${path.join(os.homedir(), '.npmrc')})`);
  expect(['--allowedTools', '--disallowedTools', '--mcp-config']).not.toContain(argv[settingsIdx[0] - 1]);
  fs.rmSync(dir, { recursive: true, force: true });
});

async function captureArgv(opts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runclaudep-'));
  const argvFile = path.join(dir, 'argv.json');
  process.env.SM_CLAUDE_BIN = writeClaudeStub({
    body: `
if (process.argv.indexOf('-p') < 0) { process.stdout.write('stub 0.0.0\\n'); process.exit(0); }
require('node:fs').writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));
readPrompt();
process.stdout.write('ok');
process.exit(0);
`,
  });
  const res = await runClaudeP('hello', { model: 'sonnet', timeoutMs: 60_000, ...opts });
  expect(res.ok).toBe(true);
  const argv = JSON.parse(fs.readFileSync(argvFile, 'utf8'));
  fs.rmSync(dir, { recursive: true, force: true });
  return argv;
}

test("tools: '' puts --tools= right before --strict-mcp-config", async () => {
  const argv = await captureArgv({ tools: '' });
  const i = argv.indexOf('--tools=');
  expect(i).toBeGreaterThan(-1);
  expect(argv[i + 1]).toBe('--strict-mcp-config');
});

test('default (no tools option) puts --tools= right before --strict-mcp-config', async () => {
  const argv = await captureArgv({});
  const i = argv.indexOf('--tools=');
  expect(i).toBeGreaterThan(-1);
  expect(argv[i + 1]).toBe('--strict-mcp-config');
});

test('explicit tools string wins', async () => {
  const argv = await captureArgv({ tools: 'Read' });
  expect(argv).toContain('--tools=Read');
  expect(argv).not.toContain('--tools=');
});

test('tools: null omits the flag', async () => {
  const argv = await captureArgv({ tools: null });
  expect(argv.some((a) => a.startsWith('--tools'))).toBe(false);
  expect(argv).toContain('--strict-mcp-config');
});

const OWN = fs.mkdtempSync(path.join(os.tmpdir(), 'runclaudep-own-'));
process.env.SM_OWN_LEDGER_CWD = OWN; // ac-7: never the real ops tasks/

function opsProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runclaudep-proj-'));
  fs.mkdirSync(path.join(root, 'session-manager-operations'));
  return root;
}
function stubLedger({ startThrows = false, startNull = false } = {}) {
  const calls = { start: [], end: [] };
  return {
    calls,
    appendTaskStart: async (cwd, row) => { calls.start.push({ cwd, row }); if (startThrows) throw new Error('boom'); return startNull ? null : { ok: 1 }; },
    appendTaskEnd: async (cwd, row) => { calls.end.push({ cwd, row }); return { ok: 1 }; },
  };
}
function jsonStub(argvFile) {
  process.env.SM_CLAUDE_BIN = writeClaudeStub({
    body: `
if (process.argv.indexOf('-p') < 0) { process.stdout.write('stub 0.0.0\\n'); process.exit(0); }
${argvFile ? `require('node:fs').writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env }));` : ''}
readPrompt();
const json = process.argv.includes('json');
process.stdout.write(json ? JSON.stringify({ type: 'result', result: 'hi there', total_cost_usd: 0.0123, usage: { input_tokens: 5 } }) : 'plain');
process.exit(0);
`,
  });
}

test('ledger: start + exactly one ok end row, json unwrapped, costUsd recorded', async () => {
  const root = opsProject();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runclaudep-'));
  const argvFile = path.join(dir, 'argv.json');
  jsonStub(argvFile);
  const tl = stubLedger();
  const res = await runClaudeP('prompt!', { model: 'haiku', timeoutMs: 60_000, ledger: { cwd: root, step: 'brief' }, deps: { taskLedger: tl } });
  expect(res.ok).toBe(true);
  expect(res.out).toBe('hi there');
  expect(res.costUsd).toBe(0.0123);
  const { argv } = JSON.parse(fs.readFileSync(argvFile, 'utf8'));
  expect(argv[argv.indexOf('--output-format') + 1]).toBe('json');
  expect(tl.calls.start).toHaveLength(1);
  expect(tl.calls.start[0].cwd).toBe(OWN);
  expect(tl.calls.start[0].cwd).not.toBe(root);
  expect(tl.calls.end[0].cwd).toBe(OWN);
  expect(tl.calls.start[0].row.caller).toEqual({ pipeline: 'session-manager', step: 'brief', runId: root });
  expect(tl.calls.start[0].row.model).toBe('haiku');
  expect(tl.calls.start[0].row.prompt).toBe('prompt!');
  expect(tl.calls.end).toHaveLength(1);
  const end = tl.calls.end[0].row;
  expect(end.status).toBe('ok');
  expect(end.taskId).toBe(tl.calls.start[0].row.taskId);
  expect(end.costUsd).toBe(0.0123);
  expect(end.usage).toEqual({ input_tokens: 5 });
});

test('without ledger output stays text and no ledger call happens', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runclaudep-'));
  const argvFile = path.join(dir, 'argv.json');
  jsonStub(argvFile);
  const res = await runClaudeP('p', { timeoutMs: 60_000 });
  expect(res.out).toBe('plain');
  const { argv } = JSON.parse(fs.readFileSync(argvFile, 'utf8'));
  expect(argv[argv.indexOf('--output-format') + 1]).toBe('text');
});

test('timeout writes a single end row with status timeout', async () => {
  const root = opsProject();
  process.env.SM_CLAUDE_BIN = writeClaudeStub({
    body: `
if (process.argv.indexOf('-p') < 0) { process.stdout.write('stub 0.0.0\\n'); process.exit(0); }
setTimeout(() => process.exit(0), 30000);
`,
  });
  const tl = stubLedger();
  const res = await runClaudeP('p', { timeoutMs: 1500, ledger: { cwd: root, step: 's' }, deps: { taskLedger: tl } });
  expect(res.ok).toBe(false);
  expect(res.error).toBe('timeout');
  await new Promise((r) => setTimeout(r, 300));
  expect(tl.calls.end).toHaveLength(1);
  expect(tl.calls.end[0].row.status).toBe('timeout');
}, 30_000);

test('spawn failure (missing bin) ends spawn_failed', async () => {
  const root = opsProject();
  process.env.SM_CLAUDE_BIN = path.join(os.tmpdir(), 'no-such-claude-bin-xyz');
  const tl = stubLedger();
  const res = await runClaudeP('p', { timeoutMs: 5000, ledger: { cwd: root, step: 's' }, deps: { taskLedger: tl } });
  expect(res.ok).toBe(false);
  if (tl.calls.end.length) expect(tl.calls.end[0].row.status).toBe('spawn_failed');
  expect(tl.calls.end.length).toBeLessThanOrEqual(1);
});

test('rejecting appendTaskStart → no end row, result unchanged', async () => {
  const root = opsProject();
  jsonStub(null);
  const tl = stubLedger({ startThrows: true });
  const res = await runClaudeP('p', { timeoutMs: 60_000, ledger: { cwd: root, step: 's' }, deps: { taskLedger: tl } });
  expect(res.ok).toBe(true);
  expect(tl.calls.start).toHaveLength(1);
  expect(tl.calls.end).toHaveLength(0);
});

test('served cwd without ops dir → row at own ledger, runId = served root; none created', async () => {
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'runclaudep-bare-'));
  jsonStub(null);
  const tl = stubLedger();
  const res = await runClaudeP('p', { timeoutMs: 60_000, ledger: { cwd: bare, step: 's' }, deps: { taskLedger: tl } });
  expect(res.ok).toBe(true);
  expect(res.out).toBe('hi there');
  expect(tl.calls.start).toHaveLength(1);
  expect(tl.calls.start[0].cwd).toBe(OWN);
  expect(tl.calls.start[0].row.caller.runId).toBe(require('../../activeSessions.cjs').projectRootOf(bare));
  expect(fs.existsSync(path.join(bare, 'session-manager-operations'))).toBe(false);
});

test("null / relative served cwd → runId 'global'", async () => {
  jsonStub(null);
  for (const cwd of [null, 'relative/dir']) {
    const tl = stubLedger();
    await runClaudeP('p', { timeoutMs: 60_000, ledger: { cwd, step: 's' }, deps: { taskLedger: tl, smOwnLedgerCwd: () => OWN } });
    expect(tl.calls.start[0].cwd).toBe(OWN);
    expect(tl.calls.start[0].row.caller.runId).toBe('global');
  }
});

test('own ledger unresolved → no row, warn names it, result unchanged', async () => {
  jsonStub(null);
  const tl = stubLedger();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const res = await runClaudeP('p', { timeoutMs: 60_000, ledger: { cwd: opsProject(), step: 's' }, deps: { taskLedger: tl, smOwnLedgerCwd: () => null } });
    expect(res.ok).toBe(true);
    expect(res.out).toBe('plain');
    expect(tl.calls.start).toHaveLength(0);
    expect(tl.calls.end).toHaveLength(0);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('own ledger unresolved'))).toBe(true);
  } finally { warn.mockRestore(); }
});

test("env: 'clean' does not inherit process.env", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runclaudep-'));
  const argvFile = path.join(dir, 'argv.json');
  jsonStub(argvFile);
  process.env.RUNCLAUDEP_PROBE_TOKEN = 'leak';
  try {
    await runClaudeP('p', { timeoutMs: 60_000, env: 'clean' });
    const { env } = JSON.parse(fs.readFileSync(argvFile, 'utf8'));
    expect(env.RUNCLAUDEP_PROBE_TOKEN).toBeUndefined();
    expect(env.SM_KG_INTERNAL).toBe('1');
    expect(env.PATH).toBeTruthy();
  } finally { delete process.env.RUNCLAUDEP_PROBE_TOKEN; }
});

function schemaStub(argvFile, answer) {
  process.env.SM_CLAUDE_BIN = writeClaudeStub({
    body: `
if (process.argv.indexOf('-p') < 0) { process.stdout.write('stub 0.0.0\\n'); process.exit(0); }
require('node:fs').writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));
readPrompt();
process.stdout.write(${JSON.stringify(answer)});
process.exit(0);
`,
  });
}
const SCHEMA = { type: 'object', properties: { a: { type: 'string' } } };

test('no cwd/jsonSchema: full argv is today\'s and no structured key', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runclaudep-'));
  const f = path.join(dir, 'a.json');
  schemaStub(f, 'plain');
  const res = await runClaudeP('p', { model: 'sonnet', timeoutMs: 60_000 });
  expect(res).not.toHaveProperty('structured');
  const { argv, cwd } = JSON.parse(fs.readFileSync(f, 'utf8'));
  expect(argv.slice(0, 2)).toEqual(['-p', '--model']);
  expect(argv.slice(-4)).toEqual(['--tools=', '--strict-mcp-config', '--output-format', 'text']);
  expect(argv).not.toContain('--json-schema');
  expect(fs.realpathSync(cwd)).toBe(fs.realpathSync(process.cwd()));
});

test('jsonSchema: argv flags, structured object, StructuredOutput granted to a tools string', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runclaudep-'));
  const f = path.join(dir, 'a.json');
  schemaStub(f, JSON.stringify({ type: 'result', result: 'r', structured_output: { a: 'x' } }));
  const res = await runClaudeP('p', { timeoutMs: 60_000, jsonSchema: SCHEMA, tools: 'Read' });
  expect(res.structured).toEqual({ a: 'x' });
  expect(res.out).toBe('r');
  const { argv } = JSON.parse(fs.readFileSync(f, 'utf8'));
  expect(argv[argv.indexOf('--json-schema') + 1]).toBe(JSON.stringify(SCHEMA));
  expect(argv[argv.indexOf('--output-format') + 1]).toBe('json');
  expect(argv).toContain('--tools=Read,StructuredOutput');
});

test('jsonSchema: absent / non-object structured_output → null; non-JSON answer keeps ok', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runclaudep-'));
  const f = path.join(dir, 'a.json');
  schemaStub(f, JSON.stringify({ type: 'result', result: 'r', structured_output: 'str' }));
  expect((await runClaudeP('p', { timeoutMs: 60_000, jsonSchema: SCHEMA })).structured).toBeNull();
  schemaStub(f, JSON.stringify({ type: 'result', result: 'r' }));
  expect((await runClaudeP('p', { timeoutMs: 60_000, jsonSchema: SCHEMA })).structured).toBeNull();
  schemaStub(f, 'not json at all');
  const res = await runClaudeP('p', { timeoutMs: 60_000, jsonSchema: SCHEMA });
  expect(res.ok).toBe(true);
  expect(res.structured).toBeNull();
  expect(res.out).toBe('not json at all');
});

test('jsonSchema with ledger records the row and returns structured', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runclaudep-'));
  schemaStub(path.join(dir, 'a.json'), JSON.stringify({ type: 'result', result: 'r', total_cost_usd: 0.5, structured_output: { a: 'y' } }));
  const tl = stubLedger();
  const res = await runClaudeP('p', { timeoutMs: 60_000, jsonSchema: SCHEMA, ledger: { cwd: opsProject(), step: 's' }, deps: { taskLedger: tl } });
  expect(res.structured).toEqual({ a: 'y' });
  expect(res.costUsd).toBe(0.5);
  expect(tl.calls.end).toHaveLength(1);
});

test('jsonSchema + timeout → ok false, structured null', async () => {
  process.env.SM_CLAUDE_BIN = writeClaudeStub({
    body: `
if (process.argv.indexOf('-p') < 0) { process.stdout.write('stub 0.0.0\\n'); process.exit(0); }
setTimeout(() => process.exit(0), 30000);
`,
  });
  const res = await runClaudeP('p', { timeoutMs: 1500, jsonSchema: SCHEMA });
  expect(res.ok).toBe(false);
  expect(res.error).toBe('timeout');
  expect(res.structured).toBeNull();
}, 30_000);

test('cwd: child runs there; relative or missing cwd resolves ok:false and spawns nothing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runclaudep-'));
  const f = path.join(dir, 'a.json');
  schemaStub(f, 'ok');
  const res = await runClaudeP('p', { timeoutMs: 60_000, cwd: dir });
  expect(res.ok).toBe(true);
  expect(fs.realpathSync(JSON.parse(fs.readFileSync(f, 'utf8')).cwd)).toBe(fs.realpathSync(dir));
  fs.rmSync(f);
  for (const bad of ['relative/dir', path.join(dir, 'missing')]) {
    const r = await runClaudeP('p', { timeoutMs: 60_000, cwd: bad });
    expect(r.ok).toBe(false);
    expect(typeof r.error).toBe('string');
    expect(fs.existsSync(f)).toBe(false);
  }
});

test('denyRead: Read, Grep and Glob rules per folder join the credential rules; nothing else changes', async () => {
  const plain = await captureArgv({});
  const argv = await captureArgv({ denyRead: ['/a/proj', '/b/wt/'] });
  const at = argv.indexOf('--settings') + 1;
  const before = JSON.parse(plain[at]).permissions.deny;
  const after = JSON.parse(argv[at]).permissions.deny;
  const rules = ['/a/proj', '/b/wt'].flatMap((d) => ['Read', 'Grep', 'Glob'].flatMap((t) => [`${t}(/${d})`, `${t}(/${d}/**)`]));
  expect(after).toEqual([...before, ...rules]);
  expect(argv.filter((_, i) => i !== at)).toEqual(plain.filter((_, i) => i !== at));
});

test('denyRead absent, null or empty: same argv, no Grep or Glob rule', async () => {
  const plain = await captureArgv({});
  expect(plain[plain.indexOf('--settings') + 1]).not.toMatch(/Grep|Glob/);
  expect(await captureArgv({ denyRead: null })).toEqual(plain);
  expect(await captureArgv({ denyRead: [] })).toEqual(plain);
});

test('denyRead that is not a list of absolute folders is refused, never dropped', async () => {
  for (const denyRead of [['relative/dir'], [null], '/a/proj']) {
    const res = await runClaudeP('p', { timeoutMs: 5000, denyRead });
    expect(res).toMatchObject({ ok: false });
    expect(res.error).toMatch(/denyRead/);
  }
});

/** A stub that reports [own pid, child pid, own process group] and then sleeps. */
function sleeperStub(dir) {
  const file = path.join(dir, 'pids.json');
  process.env.SM_CLAUDE_BIN = writeClaudeStub({
    body: `
if (process.argv.indexOf('-p') < 0) { process.stdout.write('stub 0.0.0\\n'); process.exit(0); }
const fs = require('node:fs');
const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore' });
const pgrp = Number(require('node:child_process').execFileSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' }));
fs.writeFileSync(${JSON.stringify(`${file}.tmp`)}, JSON.stringify([process.pid, child.pid, pgrp]));
fs.renameSync(${JSON.stringify(`${file}.tmp`)}, ${JSON.stringify(file)});
setTimeout(() => {}, 20000);
`,
  });
  return async () => {
    await vi.waitFor(() => expect(fs.existsSync(file)).toBe(true), { timeout: 15_000 });
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  };
}
const running = (pid) => {
  try { process.kill(pid, 0); } catch { return false; }
  try { return !/^\d+ \(.*\) Z/s.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return process.platform !== 'linux'; }
};

test('an abort kills the process group and resolves as cancelled', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runclaudep-'));
  const pids = sleeperStub(dir);
  const stop = new AbortController();
  const run = runClaudeP('hello', { timeoutMs: 60_000, signal: stop.signal });
  const [pid, child, pgrp] = await pids();
  expect(pgrp).toBe(pid);
  stop.abort();
  expect(await run).toMatchObject({ ok: false, error: 'cancelled', cancelled: true });
  await vi.waitFor(() => expect([pid, child].some(running)).toBe(false), { timeout: 5_000 });
  fs.rmSync(dir, { recursive: true, force: true });
}, 30_000);

test('a signal that has aborted already starts nothing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runclaudep-'));
  sleeperStub(dir);
  expect(await runClaudeP('hello', { signal: AbortSignal.abort() })).toMatchObject({ ok: false, cancelled: true });
  expect(fs.existsSync(path.join(dir, 'pids.json'))).toBe(false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('without a signal the child stays in the caller process group', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runclaudep-'));
  const pids = sleeperStub(dir);
  const run = runClaudeP('hello', { timeoutMs: 3_000 });
  const [pid, child, pgrp] = await pids();
  expect(pgrp).not.toBe(pid);
  expect(await run).toMatchObject({ ok: false, error: 'timeout' });
  try { process.kill(child, 'SIGKILL'); } catch { /* already gone */ }
  fs.rmSync(dir, { recursive: true, force: true });
}, 30_000);
