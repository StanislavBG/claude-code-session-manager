/**
 * chatRunner-gear.test.cjs — a Chat turn of an Epic whose pinned AgentSnapshot carries
 * gearBindsChat gets the job tool scope (persona tools, strict MCP, packs, skill deny-list);
 * unstamped (old) and Unbound snapshots add nothing. argv is captured from a stub claude bin.
 *
 * Run: timeout 200 npx vitest run src/main/__tests__/chatRunner-gear.test.cjs
 */
'use strict';

import { test, expect, beforeAll, afterAll, afterEach, describe } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let tmpHome; let tmpDir; let originalHome; let originalBin; let cr; let sent; let n = 0;
let snapshotMod; let opsPath; let packId;

beforeAll(() => {
  originalHome = process.env.HOME;
  originalBin = process.env.SM_CLAUDE_BIN;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-chatgear-home-'));
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-chatgear-work-'));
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

function writeStub(logFile) {
  const stubPath = path.join(tmpDir, `stub-${++n}.cjs`);
  const body = `
    const fs = require('fs');
    process.stdin.resume();
    process.stdin.on('data', () => {});
    process.stdin.on('end', () => {
      fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ argv: process.argv.slice(2) }) + '\\n');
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
async function runTurn(snapshotExtra) {
  const sid = `0b7e2f4c-9a1d-4c3e-8f2a-${String(100000000000 + ++n)}`;
  const cwd = fs.mkdtempSync(path.join(tmpDir, 'cwd-'));
  const epic = { id: `epic-${n}`, claudeSessionId: sid, status: 'active', developLoop: false };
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
  process.env.SM_CLAUDE_BIN = writeStub(logFile);
  sent = [];
  cr.attachWindow({
    isDestroyed: () => false,
    webContents: { isDestroyed: () => false, send: (channel, payload) => sent.push({ channel, payload }) },
  });
  cr.run({ tabId: sid, sessionId: sid, cwd, prompt: 'hi' });
  expect(await waitFor(() => fs.existsSync(logFile))).toBe(true);
  return JSON.parse(fs.readFileSync(logFile, 'utf8').split('\n')[0]).argv;
}

const MCP = 'session-manager-scheduler';

test('stamped Bare persona: floor-only scope plus the SM harness server', async () => {
  const argv = await runTurn({ gearBindsChat: true, loadout: 'bare' });
  const agents = JSON.parse(argv[argv.indexOf('--agents') + 1]);
  expect(Object.values(agents)[0].tools).toEqual(['Agent', 'Skill', 'ToolSearch', 'TodoWrite', `mcp__${MCP}`]);
  expect(argv).toContain('--strict-mcp-config');
  expect(Object.keys(JSON.parse(argv[argv.indexOf('--mcp-config') + 1]).mcpServers)).toEqual([MCP]);
  expect(argv.join(' ')).not.toContain('--disallowedTools=Bash');
});

test('stamped Equipped persona: persona tools, declared server and pack', async () => {
  const argv = await runTurn({
    gearBindsChat: true, loadout: 'equipped', tools: ['Read', `mcp__${MCP}__project_matrix_read`],
    mcpServers: [MCP], packs: [packId],
  });
  const agents = JSON.parse(argv[argv.indexOf('--agents') + 1]);
  expect(Object.values(agents)[0].tools).toEqual(expect.arrayContaining(['Read', `mcp__${MCP}__project_matrix_read`, 'Skill']));
  const mcp = JSON.parse(argv[argv.indexOf('--mcp-config') + 1]);
  expect(Object.keys(mcp.mcpServers)).toEqual([MCP]);
  expect(argv).toContain('--strict-mcp-config');
  if (packId !== 'no-such-pack') expect(argv).toContain('--plugin-dir');
  expect(sent.find((e) => e.channel === 'chat:run:error')).toBeUndefined();
});

test('unknown declared server: turn runs without it and a notice is emitted', async () => {
  const argv = await runTurn({ gearBindsChat: true, loadout: 'equipped', tools: ['Read'], mcpServers: ['ghost-server'] });
  expect(argv).toContain('--strict-mcp-config');
  expect(Object.keys(JSON.parse(argv[argv.indexOf('--mcp-config') + 1]).mcpServers)).not.toContain('ghost-server');
  expect(sent.some((e) => e.channel === 'chat:run:notice' && /ghost-server/.test(e.payload.message))).toBe(true);
});

test('unstamped (old) Epic: argv unchanged', async () => {
  const argv = await runTurn({ loadout: 'bare' });
  expect(argv).not.toContain('--agents');
  expect(argv).not.toContain('--strict-mcp-config');
  expect(argv.some((a) => a.startsWith('--disallowedTools'))).toBe(false);
});

test('Unbound snapshot adds no tool-scope args', async () => {
  const argv = await runTurn({ gearBindsChat: true, loadout: 'unbound', tools: ['Read'] });
  expect(argv).not.toContain('--agents');
  expect(argv).not.toContain('--strict-mcp-config');
});

test('Undecided snapshot runs unscoped and logs once', async () => {
  const logs = [];
  const snap = { name: 'undecided-one', gearBindsChat: true, loadout: 'undecided', tools: ['Read'] };
  expect(cr.gearChatArgs({ snapshot: snap, deps: { log: (m) => logs.push(m) } }).args).toEqual([]);
  expect(cr.gearChatArgs({ snapshot: snap, deps: { log: (m) => logs.push(m) } }).args).toEqual([]);
  expect(logs).toHaveLength(1);
});

test('user-scope server declared by the persona reaches --mcp-config; credentialed one is dropped with its reason', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-gear-home-'));
  try {
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: {
      'user-srv': { command: 'node', args: ['x.js'] },
      'secret-srv': { command: 'node', env: { API_TOKEN: 'abc' } },
    } }));
    const snap = { name: 'p', gearBindsChat: true, loadout: 'equipped', tools: ['Read'], mcpServers: ['user-srv', 'secret-srv'] };
    const { args, errors } = cr.gearChatArgs({ snapshot: snap, cwd: home, deps: { home } });
    const mcp = JSON.parse(args[args.indexOf('--mcp-config') + 1]);
    expect(Object.keys(mcp.mcpServers)).toEqual(['user-srv', MCP]);
    expect(errors.some((e) => /secret-srv/.test(e) && /credential key API_TOKEN/.test(e))).toBe(true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('worktree cwd: a server under projects[<main root>] reaches --mcp-config via projectRoot', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-gear-home-'));
  try {
    const main = path.join(home, 'main-proj');
    const wt = path.join(home, 'wt');
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ projects: { [main]: { mcpServers: { 'local-srv': { command: 'node', args: ['x.js'] } } } } }));
    const snap = { name: 'p', gearBindsChat: true, loadout: 'equipped', tools: ['Read'], mcpServers: ['local-srv'] };
    const { args } = cr.gearChatArgs({ snapshot: snap, cwd: wt, projectRoot: main, deps: { home } });
    const mcp = JSON.parse(args[args.indexOf('--mcp-config') + 1]);
    expect(Object.keys(mcp.mcpServers)).toEqual(['local-srv', MCP]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

const SRV = { command: 'node', args: ['x.js'] };
const toolsOf = (args) => Object.values(JSON.parse(args[args.indexOf('--agents') + 1]))[0].tools;
const mcpKeys = (args) => Object.keys(JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers);

test('harness: equipped persona with no mcpServers gets scheduler + bilko-host', () => {
  const snap = { name: 'p', gearBindsChat: true, loadout: 'equipped', tools: ['Read'] };
  const { args, errors } = cr.gearChatArgs({ snapshot: snap, deps: { knownMcpServers: { [MCP]: SRV, 'bilko-host': SRV } } });
  expect(toolsOf(args)).toEqual(expect.arrayContaining([`mcp__${MCP}`, 'mcp__bilko-host']));
  expect(mcpKeys(args).sort()).toEqual(['bilko-host', MCP].sort());
  expect(errors).toEqual([]);
});

test('harness: bare persona gets both too', () => {
  const snap = { name: 'p', gearBindsChat: true, loadout: 'bare' };
  const { args } = cr.gearChatArgs({ snapshot: snap, deps: { knownMcpServers: { [MCP]: SRV, 'bilko-host': SRV } } });
  expect(toolsOf(args)).toEqual(expect.arrayContaining([`mcp__${MCP}`, 'mcp__bilko-host']));
  expect(mcpKeys(args).sort()).toEqual(['bilko-host', MCP].sort());
});

test('harness: missing scheduler yields the Gear error', () => {
  const snap = { name: 'p', gearBindsChat: true, loadout: 'equipped', tools: ['Read'] };
  const { errors } = cr.gearChatArgs({ snapshot: snap, deps: { knownMcpServers: { 'bilko-host': SRV } } });
  expect(errors.some((e) => /Gear: "session-manager-scheduler" is not available/.test(e))).toBe(true);
});

test('harness: missing bilko-host is skipped silently', () => {
  const snap = { name: 'p', gearBindsChat: true, loadout: 'equipped', tools: ['Read'] };
  const { args, errors } = cr.gearChatArgs({ snapshot: snap, deps: { knownMcpServers: { [MCP]: SRV } } });
  expect(errors).toEqual([]);
  expect(mcpKeys(args)).toEqual([MCP]);
  expect(toolsOf(args)).not.toContain('mcp__bilko-host');
});

const AGENT = 'sm-headless-scoped';
const argvOf = (tools, servers) => [
  '--agents', JSON.stringify({ [AGENT]: { tools } }), '--agent', AGENT,
  '--mcp-config', JSON.stringify({ mcpServers: servers }), '--strict-mcp-config',
];

test('ungrantedMcpServers: 0.144.0-shaped argv reports the scheduler', () => {
  expect(cr.ungrantedMcpServers(argvOf(['Read', 'Skill'], { [MCP]: SRV }))).toEqual([MCP]);
  expect(cr.ungrantedMcpServers(argvOf(['Read', `mcp__${MCP}__x`], { [MCP]: SRV }))).toEqual([]);
  expect(cr.ungrantedMcpServers(['--strict-mcp-config'])).toEqual([]);
});

test('ungrantedMcpServers: gearChatArgs output for an equipped persona is clean', () => {
  const snap = { name: 'p', gearBindsChat: true, loadout: 'equipped', tools: ['Read'] };
  const { args } = cr.gearChatArgs({ snapshot: snap, deps: { knownMcpServers: { [MCP]: SRV, 'bilko-host': SRV } } });
  expect(cr.ungrantedMcpServers(args)).toEqual([]);
});

test('gearChatArgs: a scope regression that drops the mcp__ grant yields the Gear error', () => {
  const snap = { name: 'p', gearBindsChat: true, loadout: 'equipped', tools: ['Read'] };
  const scopeArgs = () => ({ args: argvOf(['Read'], { [MCP]: SRV }), refusal: null });
  const { errors } = cr.gearChatArgs({ snapshot: snap, deps: { knownMcpServers: { [MCP]: SRV }, scopeArgs } });
  expect(errors.some((e) => new RegExp(`Gear: "${MCP}" was loaded but not granted to this chat's tools`).test(e))).toBe(true);
});

describe('project MCP pool joins geared chat', () => {
  const MCPN = 'session-manager-scheduler';
  function setup(projServers, userServers = {}) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-gear-pool-'));
    const proj = path.join(home, 'proj');
    fs.mkdirSync(proj);
    fs.writeFileSync(path.join(proj, '.mcp.json'), JSON.stringify({ mcpServers: projServers }));
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({
      mcpServers: userServers,
      projects: { [proj]: { enabledMcpjsonServers: Object.keys(projServers) } },
    }));
    return { home, proj };
  }
  const grants = (args) => JSON.parse(args[args.indexOf('--agents') + 1])[Object.keys(JSON.parse(args[args.indexOf('--agents') + 1]))[0]].tools;
  const servers = (args) => Object.keys(JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers);

  test('equipped snapshot declaring A plus approved project server B', () => {
    const { home, proj } = setup({ 'proj-b': { command: 'node', args: ['b.js'] } }, { 'srv-a': { command: 'node', args: ['a.js'] } });
    try {
      const snap = { gearBindsChat: true, loadout: 'equipped', name: 'p', tools: ['Read', 'mcp__srv-a'], mcpServers: ['srv-a'], packs: [] };
      const { args } = cr.gearChatArgs({ snapshot: snap, cwd: proj, deps: { home } });
      expect(servers(args)).toEqual(expect.arrayContaining(['srv-a', 'proj-b']));
      expect(grants(args).some((t) => t.startsWith('mcp__proj-b'))).toBe(true);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });

  test('bare snapshot also gets approved project server B', () => {
    const { home, proj } = setup({ 'proj-b': { command: 'node', args: ['b.js'] } });
    try {
      const snap = { gearBindsChat: true, loadout: 'bare', name: 'p', tools: [], mcpServers: [], packs: [] };
      const { args } = cr.gearChatArgs({ snapshot: snap, cwd: proj, deps: { home } });
      expect(servers(args)).toContain('proj-b');
      expect(grants(args).some((t) => t.startsWith('mcp__proj-b'))).toBe(true);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });

  test('credentialed project server also declared by the persona yields exactly one notice', () => {
    const { home, proj } = setup({ 'proj-c': { command: 'node', args: ['c.js'], env: { API_KEY: 'secret' } } });
    try {
      const snap = { gearBindsChat: true, loadout: 'equipped', name: 'p', tools: ['mcp__proj-c'], mcpServers: ['proj-c'], packs: [] };
      const { args, errors } = cr.gearChatArgs({ snapshot: snap, cwd: proj, deps: { home } });
      expect(errors.filter((e) => e.includes('"proj-c"'))).toHaveLength(1);
      expect(servers(args)).not.toContain('proj-c');
      expect(servers(args)).toContain(MCPN);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });

  test('project skills are never denied in a geared chat', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-gear-skill-'));
    try {
      fs.mkdirSync(path.join(cwd, '.claude', 'skills', 'proj-skill'), { recursive: true });
      const snap = { gearBindsChat: true, loadout: 'bare', name: 'p', tools: [], mcpServers: [], packs: [] };
      const { args } = cr.gearChatArgs({ snapshot: snap, cwd, deps: { knownMcpServers: { [MCPN]: { command: 'node' } }, projectMcpPool: { names: [], credentialed: {} }, listPacks: () => ({ packs: [] }), listUnpackedSkills: () => ['proj-skill', 'other'] } });
      expect(args).toContain('--disallowedTools=Skill(other)');
      expect(args).not.toContain('--disallowedTools=Skill(proj-skill)');
    } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
  });
});
