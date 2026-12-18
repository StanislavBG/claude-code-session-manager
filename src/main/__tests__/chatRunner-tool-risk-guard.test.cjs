/**
 * chatRunner-tool-risk-guard.test.cjs — every Claude chat turn loads the guard-tool-risk
 * PreToolUse hook via --settings (merged into develop-loop-off inline settings when present).
 *
 * Run: timeout 200 npx vitest run src/main/__tests__/chatRunner-tool-risk-guard.test.cjs
 */
'use strict';

import { test, expect, beforeAll, afterAll, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let tmpHome;
let originalHome;
let cr;
let amr;
let gss;
let origFind;

beforeAll(() => {
  originalHome = process.env.HOME;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-chatrunner-toolrisk-home-'));
  process.env.HOME = tmpHome;
  amr = require('../lib/claude/agentModelResolve.cjs');
  gss = require('../lib/epic/guardSpawnSettings.cjs');
  origFind = amr.findEpicByClaudeSessionId;
  cr = require('../chatRunner.cjs');
});

afterAll(() => {
  process.env.HOME = originalHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

afterEach(() => {
  amr.findEpicByClaudeSessionId = origFind;
  delete process.env.SM_CLAUDE_BIN;
  cr.__resetQueueForTests();
  cr.attachWindow(null);
});

function guardFile() {
  const f = path.join(tmpHome, `guard-${Math.floor(Math.random() * 1e9)}.json`);
  fs.writeFileSync(f, JSON.stringify(gss.buildToolRiskGuardSettings({ homeDir: tmpHome })));
  return f;
}

test('no path -> args unchanged', () => {
  const a = ['-p', '--model', 'm'];
  expect(cr.withChatToolRiskGuard(a, null)).toBe(a);
  expect(cr.withChatToolRiskGuard(a, '')).toBe(a);
});

test('plain args -> --settings right after -p', () => {
  const f = guardFile();
  expect(cr.withChatToolRiskGuard(['-p', '--model', 'm'], f)).toEqual(['-p', '--settings', f, '--model', 'm']);
});

test('develop-loop-off inline settings -> one merged --settings', () => {
  const f = guardFile();
  const inline = JSON.stringify({ enabledPlugins: { 'session-manager-dev@session-manager': false } });
  const out = cr.withChatToolRiskGuard(['-p', '--settings', inline, '--verbose'], f);
  expect(out.filter((x) => x === '--settings')).toHaveLength(1);
  const s = JSON.parse(out[out.indexOf('--settings') + 1]);
  expect(s.enabledPlugins['session-manager-dev@session-manager']).toBe(false);
  expect(s.hooks.PreToolUse.map((h) => h.matcher)).toContain(gss.TOOL_RISK_MATCHER);
});

test('spawned chat turn argv carries --settings <tool-risk-*.json>', async () => {
  amr.findEpicByClaudeSessionId = () => null;
  const logFile = path.join(os.tmpdir(), `sm-toolrisk-log-${process.pid}-${Math.floor(Math.random() * 1e9)}.log`);
  const stub = path.join(os.tmpdir(), `sm-toolrisk-stub-${process.pid}-${Math.floor(Math.random() * 1e9)}.cjs`);
  fs.writeFileSync(stub, `#!${process.execPath}
    const fs = require('fs');
    fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');
    process.stdin.resume();
    process.stdin.on('end', () => {
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'ok' }) + '\\n');
      process.exit(0);
    });
  `, { mode: 0o755 });
  process.env.SM_CLAUDE_BIN = stub;
  const sent = [];
  cr.attachWindow({
    isDestroyed: () => false,
    webContents: { isDestroyed: () => false, send: (channel, payload) => sent.push({ channel, payload }) },
  });
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-toolrisk-cwd-'));
  cr.run({ tabId: 'sess-toolrisk-1', sessionId: 'sess-toolrisk-1', cwd, prompt: 'hello' });
  const start = Date.now();
  while (Date.now() - start < 8000 && !sent.some((e) => e.channel === 'chat:run:complete' || e.channel === 'chat:run:error')) {
    await new Promise((r) => setTimeout(r, 25));
  }
  const argv = JSON.parse(fs.readFileSync(logFile, 'utf8').split('\n').find((l) => l.startsWith('[')));
  const i = argv.indexOf('--settings');
  expect(i).toBeGreaterThan(-1);
  expect(path.basename(argv[i + 1])).toMatch(/^tool-risk-.*\.json$/);
});

test('cancel while guard settings path resolves -> no spawn, cancelled terminal, cancel resolves', async () => {
  const { vi } = await import('vitest');
  amr.findEpicByClaudeSessionId = () => null;
  const logFile = path.join(os.tmpdir(), `sm-toolrisk-cancel-log-${process.pid}-${Math.floor(Math.random() * 1e9)}.log`);
  const stub = path.join(os.tmpdir(), `sm-toolrisk-cancel-stub-${process.pid}-${Math.floor(Math.random() * 1e9)}.cjs`);
  fs.writeFileSync(stub, `#!${process.execPath}
    require('fs').appendFileSync(${JSON.stringify(logFile)}, 'spawned\\n');
    process.exit(0);
  `, { mode: 0o755 });
  process.env.SM_CLAUDE_BIN = stub;
  let release;
  const spy = vi.spyOn(gss, 'writeToolRiskGuardSettingsFile').mockImplementation(() => new Promise((r) => { release = r; }));
  try {
    const sent = [];
    cr.attachWindow({
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send: (channel, payload) => sent.push({ channel, payload }) },
    });
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-toolrisk-cwd-'));
    cr.run({ tabId: 'sess-toolrisk-cancel', sessionId: 'sess-toolrisk-cancel', cwd, prompt: 'hello' });
    const start = Date.now();
    while (!release && Date.now() - start < 5000) await new Promise((r) => setTimeout(r, 10));
    expect(release).toBeTypeOf('function');
    const cancelled = cr.cancel('sess-toolrisk-cancel');
    release(guardFile());
    await cancelled;
    const t0 = Date.now();
    while (Date.now() - t0 < 3000 && !sent.some((e) => e.channel === 'chat:run:error')) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 200));
    expect(fs.existsSync(logFile)).toBe(false);
    const err = sent.find((e) => e.channel === 'chat:run:error');
    expect(err?.payload?.message).toBe('run cancelled');
  } finally {
    spy.mockRestore();
  }
});
