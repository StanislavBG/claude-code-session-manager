/**
 * chatRunner-local-model.test.cjs — an Epic whose model is `ollama:<tag>` launches claude with
 * --model <tag>, no effort flags and the local launch env; sonnet is unchanged; a malformed
 * local id never spawns; an unreachable Ollama yields an actionable error.
 *
 * Run: timeout 200 npx vitest run src/main/__tests__/chatRunner-local-model.test.cjs
 */
'use strict';

import { test, expect, beforeAll, afterAll, afterEach, describe } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let tmpHome; let tmpDir; let originalHome; let originalBin; let cr; let sent; let n = 0;
let snapshotMod; let opsPath; let packId;

beforeAll(() => {
  for (const k of Object.keys(process.env)) if (k.startsWith('ANTHROPIC_')) delete process.env[k];
  originalHome = process.env.HOME;
  originalBin = process.env.SM_CLAUDE_BIN;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-chatlocal-home-'));
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-chatlocal-work-'));
  process.env.HOME = tmpHome;
  cr = require('../chatRunner.cjs');
  snapshotMod = require('../lib/claude/agentSnapshot.cjs');
  opsPath = require('../lib/opsOwnership.cjs').opsPath;
  const packs = require('../lib/packs/packCatalog.cjs').listPacks().packs;
  packId = packs.length ? packs[0].id : 'no-such-pack';
});

afterAll(() => {
  process.env.HOME = originalHome;
  if (originalBin === undefined) delete process.env.SM_CLAUDE_BIN; else process.env.SM_CLAUDE_BIN = originalBin;
  for (const d of [tmpHome, tmpDir]) fs.rmSync(d, { recursive: true, force: true });
});

afterEach(() => {
  cr.__resetQueueForTests();
  cr.attachWindow(null);
});

function writeStub(logFile, fail) {
  const stubPath = path.join(tmpDir, `stub-${++n}.cjs`);
  const body = `
    const fs = require('fs');
    process.stdin.resume();
    process.stdin.on('data', () => {});
    process.stdin.on('end', () => {
      fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ argv: process.argv.slice(2), base: process.env.ANTHROPIC_BASE_URL ?? null, token: process.env.ANTHROPIC_AUTH_TOKEN ?? null }) + '\\n');
      if (${JSON.stringify(!!fail)}) { process.stderr.write(${JSON.stringify(typeof fail === 'string' ? fail : 'Error: connect ECONNREFUSED 127.0.0.1:11434')} + '\\n'); process.exit(1); }
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'OK', is_error: false }) + '\\n');
      process.exit(0);
    });
  `;
  fs.writeFileSync(stubPath, `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
  return stubPath;
}

async function waitFor(pred, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

/** Mint a project with one Epic pinned to `snapshotExtra` (null = no snapshot), run one turn, return argv. */
async function runTurn(snapshotExtra, { fail = false, expectSpawn = true } = {}) {
  const sid = `0b7e2f4c-9a1d-4c3e-8f2a-${String(100000000000 + ++n)}`;
  const cwd = fs.mkdtempSync(path.join(tmpDir, 'cwd-'));
  const epic = { id: `epic-${n}`, claudeSessionId: sid, status: 'active', developLoop: false };
  if (snapshotExtra && snapshotExtra.effort) epic.effort = snapshotExtra.effort;
  if (snapshotExtra) {
    const snap = {
      name: 'gear-tester', bodySha256: 'x', body: 'You are a tester.', model: 'sonnet', effort: null,
      tools: [], mcpServers: [], packs: [], seedVersion: null, environment: { id: 'default', hash: 'h' },
      ...snapshotExtra,
    };
    const id = snapshotMod.snapshotId(snap);
    const file = opsPath(cwd, 'agents', 'snapshots', `${id}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(snap));
    epic.agentSnapshotId = id;
    epic.agentType = 'gear-tester';
  }
  const idx = opsPath(cwd, 'prompt-sessions', 'active-index.json');
  fs.mkdirSync(path.dirname(idx), { recursive: true });
  fs.writeFileSync(idx, JSON.stringify({ sessions: { [epic.id]: epic }, events: {}, tombstones: {} }));

  const logFile = path.join(tmpDir, `log-${n}.jsonl`);
  process.env.SM_CLAUDE_BIN = writeStub(logFile, fail);
  sent = [];
  cr.attachWindow({
    isDestroyed: () => false,
    webContents: { isDestroyed: () => false, send: (channel, payload) => sent.push({ channel, payload }) },
  });
  cr.run({ tabId: sid, sessionId: sid, cwd, prompt: 'hi' });
  if (!expectSpawn) {
    expect(await waitFor(() => sent.some((e) => e.channel === 'chat:run:error'))).toBe(true);
    await new Promise((r) => setTimeout(r, 200));
    expect(fs.existsSync(logFile)).toBe(false);
    return null;
  }
  // The log exists before its line is written: wait for the whole line.
  expect(await waitFor(() => fs.existsSync(logFile) && fs.readFileSync(logFile, 'utf8').includes('\n'))).toBe(true);
  return JSON.parse(fs.readFileSync(logFile, 'utf8').split('\n')[0]);
}


const errOf = () => sent.find((e) => e.channel === 'chat:run:error');

test('local model: --model <tag>, no effort flags, local env', async () => {
  const r = await runTurn({ model: 'ollama:gemma3:4b', effort: 'high' });
  expect(r.argv[r.argv.indexOf('--model') + 1]).toBe('gemma3:4b');
  expect(r.argv).not.toContain('--effort');
  expect(r.argv.join(' ')).not.toContain('effort');
  expect(r.base).toBe('http://127.0.0.1:11434');
  expect(r.token).toBe('sm-local-model');
  expect(await waitFor(() => sent.some((e) => e.channel === 'chat:run:complete'))).toBe(true);
  expect(errOf()).toBeUndefined();
});

test('sonnet: argv and env unchanged', async () => {
  const r = await runTurn({ model: 'sonnet', effort: 'high' });
  expect(r.argv[r.argv.indexOf('--model') + 1]).toBe('sonnet');
  expect(r.argv).toContain('--effort');
  expect(r.base).toBeNull();
  expect(r.token).toBeNull();
});

test('malformed ollama id is refused without spawning', async () => {
  await runTurn({ model: 'ollama:bad tag!' }, { expectSpawn: false });
  expect(errOf().payload.message).toContain('ollama:bad tag!');
});

test('ECONNREFUSED names Ollama, the tag and the fix', async () => {
  await runTurn({ model: 'ollama:gemma3:4b' }, { fail: true });
  expect(await waitFor(() => !!errOf())).toBe(true);
  const m = errOf().payload.message;
  expect(m).toContain('Ollama');
  expect(m).toContain('gemma3:4b');
  expect(m).toContain('ollama pull gemma3:4b');
});

for (const stderr of [
  'model "gemma3:4b" not found',
  "model 'gemma3:4b' not found",
  "There's an issue with the selected model (gemma3:4b). It may not exist",
]) {
  test(`model-not-found naming the tag maps to local_model_unreachable: ${stderr}`, async () => {
    await runTurn({ model: 'ollama:gemma3:4b' }, { fail: stderr });
    expect(await waitFor(() => !!errOf())).toBe(true);
    expect(errOf().payload.code).toBe('local_model_unreachable');
  });
}

test('ECONNREFUSED maps to local_model_unreachable', async () => {
  await runTurn({ model: 'ollama:gemma3:4b' }, { fail: true });
  expect(await waitFor(() => !!errOf())).toBe(true);
  expect(errOf().payload.code).toBe('local_model_unreachable');
});

test('unrelated "plugin not found" falls through to the generic error', async () => {
  await runTurn({ model: 'ollama:gemma3:4b' }, { fail: 'Error: plugin not found' });
  expect(await waitFor(() => !!errOf())).toBe(true);
  expect(errOf().payload.code).not.toBe('local_model_unreachable');
  expect(errOf().payload.message).not.toContain('Ollama');
});
