/**
 * weeklyDocChecks.test.cjs — which doc tests a project has, and running them.
 * Real temp git repos and real commands.
 * Run: timeout 300 npx vitest run src/main/lib/tasks/__tests__/weeklyDocChecks.test.cjs
 */
'use strict';

import { test, expect, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { resolveDocChecks, runDocChecks } = require('../weeklyDocChecks.cjs');

const STEERING = 'session-manager-operations/md-network/steering.md';
const LINT = 'timeout 120 npm run lint:docs';

let cwd;

const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const write = (rel, text) => {
  const f = path.join(cwd, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
};
const commitAll = () => {
  git('add', '.');
  git('-c', 'user.name=T', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'x');
};
const section = (...items) => `# Steering\n\n## Doc checks\n\n${items.map((i) => `- ${i}\n`).join('')}\n## Other\n\n- not a command\n`;
const pkg = (script) => JSON.stringify({ name: 'x', scripts: { 'lint:docs': script } });
const ran = (name) => fs.existsSync(path.join(cwd, name));

beforeEach(() => {
  cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-doc-checks-')));
  git('init', '-q', '-b', 'main');
  write('README.md', 'x\n');
  write('ok.cjs', "require('fs').writeFileSync('ok.ran', '');\n");
  write('late.cjs', "require('fs').writeFileSync('late.ran', '');\n");
  write('bad.cjs', "console.log('START' + 'x'.repeat(3000) + 'broken link in a.md'); process.exit(1);\n");
  commitAll();
});
afterEach(() => { fs.rmSync(cwd, { recursive: true, force: true }); });

test('committed section: items with or without backticks, up to the next heading, green', async () => {
  write(STEERING, section('`node ok.cjs`', 'node late.cjs'));
  write('package.json', pkg('exit 1'));
  commitAll();
  expect(await resolveDocChecks(cwd)).toEqual({ commands: ['node ok.cjs', 'node late.cjs'], source: 'steering', errors: [] });
  expect(await runDocChecks(cwd)).toEqual({ status: 'green', command: null, tail: '' });
  expect(ran('ok.ran') && ran('late.ran')).toBe(true);
});

test('at most 10 commands, and the cut is reported', async () => {
  write(STEERING, section(...Array.from({ length: 12 }, (_, i) => `node ok.cjs ${i}`)));
  commitAll();
  const r = await resolveDocChecks(cwd);
  expect(r.commands).toHaveLength(10);
  expect(r.commands[9]).toBe('node ok.cjs 9');
  expect(r.errors.join()).toContain('first 10');
});

test('no section: lint:docs from package.json, passing and failing', async () => {
  write(STEERING, '# Steering\n\n- node bad.cjs\n');
  write('package.json', pkg('node ok.cjs'));
  commitAll();
  expect(await resolveDocChecks(cwd)).toEqual({ commands: [LINT], source: 'package', errors: [] });
  expect((await runDocChecks(cwd)).status).toBe('green');
  expect(ran('ok.ran')).toBe(true);
  write('package.json', pkg('node bad.cjs'));
  expect(await runDocChecks(cwd)).toMatchObject({ status: 'red', command: LINT, tail: expect.stringContaining('broken link') });
});

test('neither: none', async () => {
  expect(await resolveDocChecks(cwd)).toEqual({ commands: [], source: 'none', errors: [] });
  expect(await runDocChecks(cwd)).toEqual({ status: 'none', command: null, tail: '' });
  write('package.json', '{"name":"x","scripts":{"test":"true"}}');
  expect((await runDocChecks(cwd)).status).toBe('none');
});

const UNCOMMITTED = {
  untracked: () => write(STEERING, section('node late.cjs')),
  'git-ignored': () => { write('.gitignore', 'session-manager-operations/\n'); commitAll(); write(STEERING, section('node late.cjs')); },
  staged: () => { write(STEERING, section('node late.cjs')); git('add', '.'); },
  modified: () => { write(STEERING, section('node ok.cjs')); commitAll(); write(STEERING, section('node late.cjs')); },
};
for (const [name, setup] of Object.entries(UNCOMMITTED)) {
  test(`${name} steering.md is ignored: red alone, package rule with lint:docs`, async () => {
    setup();
    const alone = await resolveDocChecks(cwd);
    expect(alone).toMatchObject({ commands: [], source: 'none' });
    expect(alone.errors).toHaveLength(1);
    expect(await runDocChecks(cwd)).toEqual({ status: 'red', command: null, tail: alone.errors[0] });

    write('package.json', pkg('node ok.cjs'));
    expect(await resolveDocChecks(cwd)).toEqual({ commands: [LINT], source: 'package', errors: alone.errors });
    expect((await runDocChecks(cwd)).status).toBe('green');
    expect(ran('late.ran')).toBe(false);
  });
}

test('empty section: red alone, package rule with lint:docs', async () => {
  write(STEERING, section());
  commitAll();
  expect(await runDocChecks(cwd)).toMatchObject({ status: 'red', command: null, tail: expect.stringContaining('no items') });
  write('package.json', pkg('node ok.cjs'));
  expect(await resolveDocChecks(cwd)).toMatchObject({ commands: [LINT], source: 'package' });
  expect((await runDocChecks(cwd)).status).toBe('green');
});

test('a refused command is red with the reason, and nothing runs', async () => {
  write(STEERING, section('node ok.cjs', 'node late.cjs | cat'));
  commitAll();
  expect(await runDocChecks(cwd)).toEqual({ status: 'red', command: 'node late.cjs | cat', tail: expect.stringContaining('unquoted "|"') });
  expect(ran('ok.ran') || ran('late.ran')).toBe(false);
});

test('first failing command stops the run; tail is the last 2000 characters of its output', async () => {
  write(STEERING, section('node ok.cjs', 'node bad.cjs', 'node late.cjs'));
  commitAll();
  const r = await runDocChecks(cwd);
  expect(r).toMatchObject({ status: 'red', command: 'node bad.cjs' });
  expect(r.tail).toHaveLength(2000);
  expect(r.tail.trimEnd().endsWith('broken link in a.md')).toBe(true);
  expect(ran('ok.ran')).toBe(true);
  expect(ran('late.ran')).toBe(false);
});

test('timed-out commands are red, also when they exit 0 on SIGTERM', async () => {
  write('hang.cjs', "console.log('hanging'); process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000);\n");
  write(STEERING, section('timeout 1 node hang.cjs'));
  commitAll();
  expect(await runDocChecks(cwd)).toMatchObject({ status: 'red', command: 'timeout 1 node hang.cjs', tail: expect.stringContaining('hanging') });
});

test('an unavailable command is red with an empty tail', async () => {
  write(STEERING, section('no-such-binary-xyz --check'));
  commitAll();
  expect(await runDocChecks(cwd)).toEqual({ status: 'red', command: 'no-such-binary-xyz --check', tail: '' });
});

test('never throws on a bad cwd', async () => {
  for (const bad of [undefined, 'relative/x']) {
    expect((await runDocChecks(bad)).status).toBe('red');
  }
});
