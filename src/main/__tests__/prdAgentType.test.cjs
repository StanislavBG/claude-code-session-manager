/**
 * prdAgentType.test.cjs — the PRD `agentType` FK (lib/prd/prdAgentType.cjs):
 * throw on write, report on read, mirroring agentModelResolve.cjs's/
 * epicMint.cjs's established convention for the Epic-level agentType FK.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/prdAgentType.test.cjs
 */

'use strict';

import { describe, test, expect } from 'vitest';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  DEFAULT_PRD_AGENT_TYPE,
  assertAgentTypeWritable,
  reportDanglingAgentTypeOnce,
  resolvePersonaDefaultEstimate,
} = require('../lib/prd/prdAgentType.cjs');
const { todayFile } = require('../lib/telemetry/opsErrorLog.cjs');

async function mkTmpDir(prefix) {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix));
}

test('DEFAULT_PRD_AGENT_TYPE is dev-lead', () => {
  expect(DEFAULT_PRD_AGENT_TYPE).toBe('dev-lead');
});

test('assertAgentTypeWritable is a no-op when agentType is omitted', async () => {
  await expect(assertAgentTypeWritable('/some/cwd', null)).resolves.toBeUndefined();
  await expect(assertAgentTypeWritable('/some/cwd', undefined)).resolves.toBeUndefined();
  await expect(assertAgentTypeWritable('/some/cwd', '')).resolves.toBeUndefined();
});

test('assertAgentTypeWritable resolves without throwing when a project-only agent file exists', async () => {
  const cwd = await mkTmpDir('sm-prd-agenttype-');
  try {
    const agentsDir = path.join(cwd, '.claude', 'agents');
    await fsp.mkdir(agentsDir, { recursive: true });
    await fsp.writeFile(path.join(agentsDir, 'my-persona.md'), '---\nname: my-persona\n---\nbody\n', 'utf8');
    await expect(assertAgentTypeWritable(cwd, 'my-persona')).resolves.toBeUndefined();
  } finally {
    await fsp.rm(cwd, { recursive: true, force: true });
  }
});

test('assertAgentTypeWritable rejects an unknown persona name, naming available personas in the error', async () => {
  const cwd = await mkTmpDir('sm-prd-agenttype-');
  try {
    await expect(
      assertAgentTypeWritable(cwd, 'zzz-definitely-not-a-real-persona-12345'),
    ).rejects.toThrow(/does not resolve to a readable persona file \(persona_missing\) — checked/);
    await expect(
      assertAgentTypeWritable(cwd, 'zzz-definitely-not-a-real-persona-12345'),
    ).rejects.toThrow(/Available personas/);
  } finally {
    await fsp.rm(cwd, { recursive: true, force: true });
  }
});

test('assertAgentTypeWritable accepts a shipped mission and lists the missions next to the agents when it refuses', async () => {
  const root = await mkTmpDir('sm-prd-agenttype-mission-');
  try {
    const missionsDir = path.join(root, 'missions');
    await fsp.mkdir(missionsDir);
    for (const id of ['paint', 'build']) {
      await fsp.writeFile(path.join(missionsDir, `${id}.md`), `---\nname: ${id}\ntools: Read\n---\nbody\n`);
    }
    const deps = { missionsDir, globalDir: path.join(root, 'agents'), listPersonas: async () => [{ name: 'sm' }] };
    await expect(assertAgentTypeWritable(root, 'paint', deps)).resolves.toBeUndefined();
    await expect(assertAgentTypeWritable(root, 'nope', deps))
      .rejects.toThrow('Available personas: sm. Shipped missions: build, paint');
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

// READ side of the FK, mirroring agentModelResolve.test.cjs's sibling test
// for the Epic-level FK: verify against the REAL opsErrorLog write path
// (todayFile), not a mock — a plain mkdtemp() cwd is not "ephemeral"
// (ephemeralCwd.cjs only refuses os.tmpdir() itself / managed worktree
// roots), so appendError writes a real line here.
test('reportDanglingAgentTypeOnce logs once via opsErrorLog when the persona does not resolve, and never throws', async () => {
  const cwd = await mkTmpDir('sm-prd-agenttype-log-');
  try {
    expect(() => {
      reportDanglingAgentTypeOnce(cwd, 'ghost-persona-xyz', { personaExists: () => false });
      reportDanglingAgentTypeOnce(cwd, 'ghost-persona-xyz', { personaExists: () => false });
    }).not.toThrow();

    const lines = fs.readFileSync(todayFile(cwd), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const matches = lines.filter((l) => l.message.includes('ghost-persona-xyz'));
    // Logged once despite two calls above — dedup key is agentType (per process).
    expect(matches).toHaveLength(1);
    expect(matches[0].level).toBe('warn');
    expect(matches[0].scope).toBe('prdAgentType');
  } finally {
    await fsp.rm(cwd, { recursive: true, force: true });
  }
});

test('reportDanglingAgentTypeOnce is a no-op when the persona resolves', async () => {
  const cwd = await mkTmpDir('sm-prd-agenttype-log-');
  try {
    reportDanglingAgentTypeOnce(cwd, 'real-persona', { personaExists: () => true });
    expect(fs.existsSync(todayFile(cwd))).toBe(false);
  } finally {
    await fsp.rm(cwd, { recursive: true, force: true });
  }
});

test('reportDanglingAgentTypeOnce is a no-op when cwd or agentType is missing', () => {
  expect(() => {
    reportDanglingAgentTypeOnce(null, 'x', { personaExists: () => false });
    reportDanglingAgentTypeOnce('/some/cwd-missing-agenttype', null, { personaExists: () => false });
  }).not.toThrow();
});

function readMatches(cwd, agentType) {
  if (!fs.existsSync(todayFile(cwd))) return [];
  return fs.readFileSync(todayFile(cwd), 'utf8').split('\n').filter(Boolean)
    .map((l) => JSON.parse(l)).filter((l) => l.message.includes(`'${agentType}'`));
}

test('reportDanglingAgentTypeOnce warns once per agentType per process, even across cwds', async () => {
  const cwdA = await mkTmpDir('sm-prd-agenttype-a-');
  const cwdB = await mkTmpDir('sm-prd-agenttype-b-');
  try {
    const deps = { personaExists: () => false };
    for (let i = 0; i < 5; i += 1) {
      reportDanglingAgentTypeOnce(cwdA, 'retired-persona-repeat', deps);
      reportDanglingAgentTypeOnce(cwdB, 'retired-persona-repeat', deps);
    }
    expect(readMatches(cwdA, 'retired-persona-repeat').length + readMatches(cwdB, 'retired-persona-repeat').length).toBe(1);
  } finally {
    await fsp.rm(cwdA, { recursive: true, force: true });
    await fsp.rm(cwdB, { recursive: true, force: true });
  }
});

test('reportDanglingAgentTypeOnce never warns for an archived PRD (flag or prds-archived/ path)', async () => {
  const cwd = await mkTmpDir('sm-prd-agenttype-arch-');
  try {
    const personaExists = () => false;
    reportDanglingAgentTypeOnce(cwd, 'retired-persona-archived', { personaExists, archived: true });
    reportDanglingAgentTypeOnce(cwd, 'retired-persona-archived', {
      personaExists,
      filePath: path.join(cwd, 'session-manager-operations', 'scheduler', 'epics', 'e1', 'prds-archived', '1-x.md'),
    });
    expect(readMatches(cwd, 'retired-persona-archived')).toHaveLength(0);
    // Archived reads must not consume the once-slot: a later live PRD still warns.
    reportDanglingAgentTypeOnce(cwd, 'retired-persona-archived', {
      personaExists,
      filePath: path.join(cwd, 'session-manager-operations', 'scheduler', 'epics', 'e1', 'prds', '2-y.md'),
    });
    expect(readMatches(cwd, 'retired-persona-archived')).toHaveLength(1);
  } finally {
    await fsp.rm(cwd, { recursive: true, force: true });
  }
});

test('reportDanglingAgentTypeOnce warns exactly once for a live unresolvable PRD', async () => {
  const cwd = await mkTmpDir('sm-prd-agenttype-live-');
  try {
    reportDanglingAgentTypeOnce(cwd, 'retired-persona-live', {
      personaExists: () => false,
      filePath: path.join(cwd, 'session-manager-operations', 'scheduler', 'epics', 'e1', 'prds', '3-z.md'),
    });
    const m = readMatches(cwd, 'retired-persona-live');
    expect(m).toHaveLength(1);
    expect(m[0].level).toBe('warn');
    expect(m[0].message).toMatch(/has no resolvable persona file/);
  } finally {
    await fsp.rm(cwd, { recursive: true, force: true });
  }
});

describe('resolvePersonaDefaultEstimate global-first', () => {
  function dirs() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-est-'));
    const projectDir = path.join(root, 'p'); const globalDir = path.join(root, 'g');
    fs.mkdirSync(projectDir); fs.mkdirSync(globalDir);
    return { root, projectDir, globalDir };
  }
  test.each([['---\nname: x\n---\n'], ['---\nname: x\ndefaultEstimateMinutes: abc\n---\n']])(
    'readable global without a valid estimate returns null even if project sets one', (globalText) => {
      const d = dirs();
      fs.writeFileSync(path.join(d.globalDir, 'x.md'), globalText);
      fs.writeFileSync(path.join(d.projectDir, 'x.md'), '---\nname: x\ndefaultEstimateMinutes: 12\n---\n');
      expect(resolvePersonaDefaultEstimate(d.root, 'x', d)).toBeNull();
      fs.rmSync(d.root, { recursive: true, force: true });
    });
  test('global estimate wins over project', () => {
    const d = dirs();
    fs.writeFileSync(path.join(d.globalDir, 'x.md'), '---\nname: x\ndefaultEstimateMinutes: 7\n---\n');
    fs.writeFileSync(path.join(d.projectDir, 'x.md'), '---\nname: x\ndefaultEstimateMinutes: 12\n---\n');
    expect(resolvePersonaDefaultEstimate(d.root, 'x', d)).toBe(7);
    fs.rmSync(d.root, { recursive: true, force: true });
  });
  test('project file is read when no global exists', () => {
    const d = dirs();
    fs.writeFileSync(path.join(d.projectDir, 'x.md'), '---\nname: x\ndefaultEstimateMinutes: 12\n---\n');
    expect(resolvePersonaDefaultEstimate(d.root, 'x', d)).toBe(12);
    fs.rmSync(d.root, { recursive: true, force: true });
  });
  test.each([['directory'], ['ELOOP symlink']])('unusable global (%s) returns null even with a valid project file', (kind) => {
    const d = dirs();
    const g = path.join(d.globalDir, 'x.md');
    if (kind === 'directory') fs.mkdirSync(g); else fs.symlinkSync(g, g);
    fs.writeFileSync(path.join(d.projectDir, 'x.md'), '---\nname: x\ndefaultEstimateMinutes: 12\n---\n');
    expect(resolvePersonaDefaultEstimate(d.root, 'x', d)).toBeNull();
    fs.rmSync(d.root, { recursive: true, force: true });
  });
});

// ── First-use install of bundled opt-in personas (real ensureBundledPersona, temp HOME) ──
describe('assertAgentTypeWritable first-use bundled install', () => {
  async function withTempHome(fn) {
    const home = await mkTmpDir('sm-prd-agenttype-home-');
    const realHome = process.env.HOME;
    const mods = ['../lib/prd/prdAgentType.cjs', '../agentLibrary.cjs', '../seedAgentPersonas.cjs', '../config.cjs'];
    const purge = () => { for (const m of mods) { try { delete require.cache[require.resolve(m)]; } catch { /* */ } } };
    process.env.HOME = home;
    delete process.env.SM_SEED_AGENT_PERSONAS_DISABLE;
    purge();
    try {
      return await fn(home, require('../lib/prd/prdAgentType.cjs'));
    } finally {
      process.env.HOME = realHome;
      purge();
      await fsp.rm(home, { recursive: true, force: true });
    }
  }

  test('accepts competitive-researcher on a home without it and installs the file', async () => {
    await withTempHome(async (home, mod) => {
      const cwd = await mkTmpDir('sm-prd-agenttype-cwd-');
      try {
        await expect(mod.assertAgentTypeWritable(cwd, 'competitive-researcher')).resolves.toBeUndefined();
        expect(fs.existsSync(path.join(home, '.claude', 'agents', 'competitive-researcher.md'))).toBe(true);
      } finally { await fsp.rm(cwd, { recursive: true, force: true }); }
    });
  });

  test('still refuses an unknown non-bundled name', async () => {
    await withTempHome(async (home, mod) => {
      const cwd = await mkTmpDir('sm-prd-agenttype-cwd-');
      try {
        await expect(mod.assertAgentTypeWritable(cwd, 'nope', { listPersonas: async () => [] })).rejects.toThrow(/nope/);
        expect(fs.existsSync(path.join(home, '.claude', 'agents', 'nope.md'))).toBe(false);
      } finally { await fsp.rm(cwd, { recursive: true, force: true }); }
    });
  });
});
