/**
 * scheduler-project-mcp-pool.test.cjs — a scheduled job's strict MCP set is the
 * persona's servers plus the project's approved pool (resolveProjectMcpPool),
 * granted whole; a credentialed pool server is skipped and logged, never a park.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/scheduler-project-mcp-pool.test.cjs
 */
'use strict';

import { test, expect, beforeAll, afterAll, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const claudeStub = require('../../../tests/helpers/claudeStub.cjs');

let tmpHome;
let originalHome;
let executeJob;

beforeAll(() => {
  originalHome = process.env.HOME;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-project-mcp-pool-'));
  process.env.HOME = tmpHome;
  ({ executeJob } = require('../scheduler.cjs'));
});
afterAll(() => {
  process.env.HOME = originalHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});
afterEach(() => { delete process.env.SM_CLAUDE_BIN; });

function setup({ personaLines, projectServers }) {
  fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(tmpHome, '.claude.json'), JSON.stringify({ mcpServers: { 'srv-a': { command: 'node', args: ['a.js'] } } }));
  const mainCwd = fs.mkdtempSync(path.join(tmpHome, 'sm-pool-main-'));
  fs.writeFileSync(path.join(mainCwd, '.mcp.json'), JSON.stringify({ mcpServers: projectServers }));
  fs.mkdirSync(path.join(mainCwd, '.claude', 'agents'), { recursive: true });
  fs.writeFileSync(path.join(mainCwd, '.claude', 'settings.local.json'), JSON.stringify({ enableAllProjectMcpServers: true }));
  fs.writeFileSync(path.join(mainCwd, '.claude', 'agents', 'pool-persona.md'), ['---', 'name: pool-persona', 'model: sonnet', ...personaLines, '---', 'body'].join('\n'));
  const slug = `5272-pool-${process.pid}-${Math.floor(Math.random() * 1e6)}`;
  const prdsDir = path.join(mainCwd, 'session-manager-operations', 'scheduler', 'prds');
  fs.mkdirSync(prdsDir, { recursive: true });
  fs.writeFileSync(path.join(prdsDir, `${slug}.md`), 'Do the thing.', 'utf8');
  process.env.SM_CLAUDE_BIN = claudeStub.writeClaudeStub({ body: `
    const fs = require('fs'); const path = require('path');
    fs.writeFileSync(path.join(process.cwd(), 'argv.marker'), JSON.stringify(process.argv.slice(2)), 'utf8');
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'ok' }) + '\\n');
    process.exit(0);
  ` });
  return { mainCwd, slug };
}

async function dispatch({ mainCwd, slug }) {
  const runDir = fs.mkdtempSync(path.join(tmpHome, '.claude', 'sm-pool-run-'));
  const marker = path.join(mainCwd, 'argv.marker');
  const result = await executeJob({ slug, cwd: mainCwd, agentType: 'pool-persona' }, runDir, mainCwd, () => Promise.resolve());
  const argv = fs.existsSync(marker) ? JSON.parse(fs.readFileSync(marker, 'utf8')) : null;
  const logFile = path.join(runDir, `${slug}.log`);
  const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
  return { result, argv, log };
}

const mcpConfig = (argv) => {
  const i = argv.indexOf('--mcp-config');
  return i < 0 ? {} : JSON.parse(argv[i + 1]).mcpServers;
};
const agentTools = (argv) => {
  const agents = JSON.parse(argv[argv.indexOf('--agents') + 1]);
  return Object.values(agents)[0].tools;
};

test('equipped persona declaring A + approved project server B: both in --mcp-config, mcp__B granted', async () => {
  const ctx = setup({ personaLines: ['tools: Read, mcp__srv-a__ping', 'mcpServers: srv-a'], projectServers: { 'srv-b': { command: 'node', args: ['b.js'] } } });
  const { result, argv, log } = await dispatch(ctx);
  expect(result.exitCode).toBe(0);
  expect(Object.keys(mcpConfig(argv)).sort()).toEqual(['srv-a', 'srv-b']);
  expect(agentTools(argv)).toContain('mcp__srv-b');
  expect(log).toMatch(/project MCP pool added for .*: srv-b/);
});

test('a bare (tools: []) persona also gets the project server', async () => {
  const ctx = setup({ personaLines: ['tools: []'], projectServers: { 'srv-b': { command: 'node', args: ['b.js'] } } });
  const { result, argv } = await dispatch(ctx);
  expect(result.exitCode).toBe(0);
  expect(Object.keys(mcpConfig(argv))).toEqual(['srv-b']);
  expect(agentTools(argv)).toContain('mcp__srv-b');
});

test('a credentialed project server: job spawns, --mcp-config omits it, log names it once', async () => {
  const ctx = setup({ personaLines: ['tools: Read'], projectServers: { 'srv-cred': { command: 'node', env: { API_TOKEN: 'x' } } } });
  const { result, argv, log } = await dispatch(ctx);
  expect(result.exitCode).toBe(0);
  expect(result.personaRefusal).toBeUndefined();
  expect(argv).not.toBeNull();
  expect(Object.keys(mcpConfig(argv))).not.toContain('srv-cred');
  const lines = log.split('\n').filter((l) => l.includes('srv-cred'));
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain('project MCP pool skipped');
});
