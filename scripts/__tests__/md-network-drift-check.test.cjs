/**
 * md-network-drift-check.test.cjs — drift-check.cjs against temp git repos.
 * Run: timeout 120 npx vitest run scripts/__tests__/md-network-drift-check.test.cjs
 */

'use strict';

import { test, expect, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.resolve(
  __dirname,
  '../../plugins/session-manager-dev/skills/maintaining-md-network/scripts/drift-check.cjs',
);

const dirs = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true });
});

function repo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdnet-'));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    const p = path.join(dir, name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  spawnSync('git', ['init', '-q'], { cwd: dir });
  spawnSync('git', ['add', '-A'], { cwd: dir });
  return dir;
}

function run(dir, ...args) {
  const r = spawnSync(process.execPath, [SCRIPT, '--root', dir, ...args], { encoding: 'utf8' });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* usage error */ }
  return { code: r.status, json, stderr: r.stderr };
}

const lines = (n, prefix = 'line') => Array.from({ length: n }, (_, i) => `${prefix} ${i}`).join('\n') + '\n';

test('clean repo exits 0', () => {
  const dir = repo({ 'CLAUDE.md': '# Hi\n[doc](docs/a.md) and `docs/a.md`\n', 'docs/a.md': '# A\n' });
  const { code, json } = run(dir);
  expect(code).toBe(0);
  expect(json.findings).toEqual([]);
  expect(json.map).toBeNull();
  expect(json.checkedFiles).toEqual(['CLAUDE.md', 'docs/a.md']);
});

test('broken-link, with anchors stripped and root-relative accepted', () => {
  const dir = repo({
    'README.md': '[x](nope.md#top) [y](docs/a.md#s) [i](![z](img/none.png))\n[ext](https://a.b/c) [h](#only)\n',
    'docs/a.md': '[root rel](docs/b.md) [here](b.md)\n',
    'docs/b.md': '# B\n',
  });
  const { code, json } = run(dir);
  expect(code).toBe(1);
  const links = json.findings.filter((f) => f.kind === 'broken-link');
  expect(links.map((f) => f.target)).toContain('nope.md#top');
  expect(links.every((f) => f.file === 'README.md')).toBe(true);
  expect(links.find((f) => f.target === 'nope.md#top').line).toBe(1);
  expect(json.findings.some((f) => f.file === 'docs/a.md')).toBe(false);
});

test('missing-path with :N suffix; existing and skipped spans are quiet', () => {
  const dir = repo({
    '.gitignore': 'build/\n',
    'README.md': [
      '`src/gone.js:12-20` `src/here.js:3` `bilko.run/x` `~/a/b` `a/*.js` `a b/c`',
      '`build/out.js` `@scope/pkg`',
      '```',
      '`fenced/missing.js`',
      '```',
      '<!-- `commented/missing.js` -->',
      '',
    ].join('\n'),
    'src/here.js': '',
  });
  const { json } = run(dir);
  expect(json.findings).toEqual([
    { kind: 'missing-path', file: 'README.md', line: 1, target: 'src/gone.js:12-20' },
  ]);
});

test('missing-path checks only the file of a file:symbol, file::test or file:line span', () => {
  const dir = repo({
    'README.md': [
      '`app/config.py:PLATFORM_CONFIGS` `app/config.py:run()` `app/config.py:In/Out`',
      '`tests/test_x.py::test_name` `tests/test_x.py::Case::test_name`',
      '`app/config.py:12` `app/config.py:12-20` `app/config.py:7,9` `Other:server/x.ts`',
      '`app/gone.py` `app/gone.py:run` `tests/gone.py::test_name` `app/gone.py:12`',
      '',
    ].join('\n'),
    'app/config.py': '',
    'tests/test_x.py': '',
  });
  const { json } = run(dir, '--checks', 'paths');
  expect(json.findings.map((f) => [f.kind, f.line, f.target])).toEqual([
    ['missing-path', 4, 'app/gone.py'],
    ['missing-path', 4, 'app/gone.py:run'],
    ['missing-path', 4, 'tests/gone.py::test_name'],
    ['missing-path', 4, 'app/gone.py:12'],
  ]);
});

test('over-line-limit for CLAUDE.md, unscoped rules and the map', () => {
  const dir = repo({
    'CLAUDE.md': '<!-- md-network-map -->\n' + lines(80),
    'pkg/AGENTS.md': lines(201),
    '.claude/rules/a.md': lines(205),
    '.claude/rules/scoped.md': '---\npaths: src/**\n---\n' + lines(205),
  });
  const { json } = run(dir, '--checks', 'limits');
  expect(json.map).toBe('CLAUDE.md');
  const f = json.findings.map((x) => [x.file, x.limit]);
  expect(f).toContainEqual(['CLAUDE.md', 70]);
  expect(f).toContainEqual(['pkg/AGENTS.md', 200]);
  expect(f).toContainEqual(['.claude/rules/a.md', 200]);
  expect(f.some(([file]) => file === '.claude/rules/scoped.md')).toBe(false);
  expect(f.some(([file, l]) => file === 'CLAUDE.md' && l === 200)).toBe(false);
});

test('--map names the map file', () => {
  const dir = repo({ 'docs/map.md': lines(71) });
  const { json } = run(dir, '--map', 'docs/map.md', '--checks', 'limits');
  expect(json.map).toBe('docs/map.md');
  expect(json.findings).toEqual([{ kind: 'over-line-limit', file: 'docs/map.md', lines: 71, expandedLines: 71, limit: 70 }]);
});

test('no-contents-list, and contents lists are recognised', () => {
  const dir = repo({
    'long.md': '# L\n' + lines(120),
    'heading.md': '# H\n## Contents\n' + lines(120),
    'toc.md': '# T\n- [a](#a)\n- [b](#b)\n- [c](#c)\n' + lines(120),
    'short.md': lines(50),
  });
  const { json } = run(dir, '--checks', 'contents');
  expect(json.findings).toEqual([{ kind: 'no-contents-list', file: 'long.md', lines: 121 }]);
});

test('--file, --exclude and --checks narrow the run', () => {
  const dir = repo({
    'a.md': '[x](missing.md)\n`p/q.js`\n',
    'skip/b.md': '[x](missing.md)\n',
  });
  expect(run(dir).json.counts).toEqual({ 'broken-link': 2, 'missing-path': 1 });
  expect(run(dir, '--file', 'a.md').json.checkedFiles).toEqual(['a.md']);
  expect(run(dir, '--exclude', 'skip/').json.checkedFiles).toEqual(['a.md']);
  expect(run(dir, '--checks', 'links', '--exclude', 'skip/').json.counts).toEqual({ 'broken-link': 1 });
  expect(run(dir, '--checks', 'contents').code).toBe(0);
});

test('bad --root and bad flags exit 2', () => {
  expect(run(path.join(os.tmpdir(), 'mdnet-does-not-exist-xyz')).code).toBe(2);
  const dir = repo({ 'a.md': '' });
  expect(run(dir, '--bogus').code).toBe(2);
  expect(run(dir, '--checks', 'nope').code).toBe(2);
});

test('path candidates need an extension, a trailing slash, or an existing first segment', () => {
  const dir = repo({
    'README.md': '`origin/main` `ageMin/Max` `feature/x` `docs/missing.md` `src/nope/` `src/nope2`\n',
    'src/keep.js': '',
  });
  const t = run(dir).json.findings.filter((f) => f.kind === 'missing-path').map((f) => f.target);
  expect(t.sort()).toEqual(['docs/missing.md', 'src/nope/', 'src/nope2']);
});

test('suffix-of-tracked-file paths are quiet by default, unanchored-path with --strict-paths', () => {
  const dir = repo({
    'README.md': '`lib/util.js`\n',
    'src/lib/util.js': '',
    'src/a/lib/util.js': '',
  });
  expect(run(dir).json.findings).toEqual([]);
  const { json } = run(dir, '--strict-paths');
  expect(json.findings).toEqual([
    { kind: 'unanchored-path', file: 'README.md', line: 1, target: 'lib/util.js', matches: ['src/a/lib/util.js', 'src/lib/util.js'] },
  ]);
});

test('site-route links are quiet by default, broken-link with --strict-paths', () => {
  const dir = repo({
    'README.md': '[r](/projects/git-viewer/) [ok](/docs/a.md)\n',
    'docs/a.md': '# A\n',
  });
  expect(run(dir).json.findings).toEqual([]);
  expect(run(dir, '--strict-paths').json.findings).toEqual([
    { kind: 'broken-link', file: 'README.md', line: 1, target: '/projects/git-viewer/' },
  ]);
});

test('map is found through an @import of docs/map.md', () => {
  const dir = repo({
    'CLAUDE.md': '# Hi\n@docs/map.md\n',
    'docs/map.md': '<!-- md-network-map -->\n' + lines(80),
  });
  const { json } = run(dir, '--checks', 'limits');
  expect(json.map).toBe('docs/map.md');
  expect(json.notes).toEqual([]);
  expect(json.findings.some((f) => f.file === 'docs/map.md' && f.limit === 70)).toBe(true);
});

test('null map adds a note, not a finding', () => {
  const dir = repo({ 'CLAUDE.md': '# Hi\n' });
  const { code, json } = run(dir);
  expect(code).toBe(0);
  expect(json.map).toBeNull();
  expect(json.notes).toContain('no md-network-map comment found; the 70-line map limit was not applied');
  expect(json.findings).toEqual([]);
});

test('imports count toward the always-loaded limit', () => {
  const dir = repo({
    'CLAUDE.md': '# Hi\n' + lines(9) + '@docs/big.md\n',
    'docs/big.md': lines(250),
  });
  const { json } = run(dir, '--checks', 'limits');
  expect(json.findings).toEqual([
    { kind: 'over-line-limit', file: 'CLAUDE.md', lines: 11, expandedLines: 261, limit: 200 },
  ]);
});

test('import cycles terminate', () => {
  const dir = repo({
    'CLAUDE.md': '@a.md\n',
    'a.md': 'x\n@b.md\n',
    'b.md': 'y\n@a.md\n@CLAUDE.md\n@missing.md\n',
  });
  const { code, json } = run(dir, '--checks', 'limits');
  expect(code).toBe(0);
  expect(json.findings).toEqual([]);
});

test('emails, code spans, fences, home paths and outside-root targets are not imports', () => {
  const dir = repo({
    'CLAUDE.md': 'mail a@big.md here\n`@docs/big.md`\n```\n@docs/big.md\n```\n@~/big.md\n@../big.md\n',
    'docs/big.md': lines(250),
  });
  const { json } = run(dir, '--checks', 'limits');
  expect(json.findings).toEqual([]);
});

test('ellipsis spans are not path candidates; real missing paths still flagged', () => {
  const dir = repo({ 'README.md': '`src/main/...` `scripts/…` `src/a...` `src/main/missing.cjs`\n', 'src/x.js': '' });
  const t = run(dir).json.findings.map((f) => f.target);
  expect(t).toEqual(['src/main/missing.cjs']);
});

test('drift-check-ignore marker suppresses link and path findings on its line only', () => {
  const dir = repo({
    'README.md': [
      '[a](gone.md) `data/prds/x.md` <!-- drift-check-ignore -->',
      '[b](gone2.md) `data/prds/y.md`',
      '',
    ].join('\n'),
    'src/x.js': '',
  });
  for (const extra of [[], ['--strict-paths']]) {
    const f = run(dir, ...extra).json.findings;
    expect(f.every((x) => x.line === 2)).toBe(true);
    expect(f.map((x) => x.kind).sort()).toEqual(['broken-link', 'missing-path']);
  }
});

test('marker does not affect limit counts and has no effect inside a fence', () => {
  const dir = repo({
    'CLAUDE.md': '<!-- drift-check-ignore -->\n' + lines(205),
    'README.md': ['```', '`fenced/a.md` <!-- drift-check-ignore -->', '```', '`out/b.md` <!-- drift-check-ignore -->', '`out/c.md`', ''].join('\n'),
  });
  const f = run(dir).json.findings;
  expect(f.filter((x) => x.kind === 'over-line-limit')).toHaveLength(1);
  expect(f.filter((x) => x.kind === 'missing-path').map((x) => x.target)).toEqual(['out/c.md']);
  const dir2 = repo({ 'README.md': ['```', '<!-- drift-check-ignore -->', '```', '[x](gone.md)', ''].join('\n') });
  expect(run(dir2).json.findings.map((x) => x.kind)).toEqual(['broken-link']);
});

test('placeholder link targets are skipped, plain missing links still flagged', () => {
  const md = [
    '[issues]({{REPO_URL}}/issues) [b](${BASE}/x.md) [r](<repo>/docs/x.md) [e](a}}b.md)',
    '[gone](missing.md)',
    '',
  ].join('\n');
  for (const extra of [[], ['--strict-paths']]) {
    const dir = repo({ 'README.md': md });
    const f = run(dir, '--checks', 'links', ...extra).json.findings;
    expect(f).toEqual([{ kind: 'broken-link', file: 'README.md', line: 2, target: 'missing.md' }]);
  }
});

test('a normal broken link on the same line as a placeholder link is still flagged', () => {
  const dir = repo({ 'README.md': '[i]({{REPO_URL}}/issues) [gone](nope.md)\n' });
  const f = run(dir, '--checks', 'links').json.findings;
  expect(f.map((x) => x.target)).toEqual(['nope.md']);
});

test('missing link to a gitignored target is silent; non-ignored missing link still flagged', () => {
  const dir = repo({
    '.gitignore': 'runtime/\n',
    'CLAUDE.md': '# Hi\n[a](runtime/feedback/README.md)\n[b](docs/gone.md)\n',
  });
  for (const args of [[], ['--strict-paths']]) {
    const { json } = run(dir, ...args);
    const broken = json.findings.filter((f) => f.kind === 'broken-link');
    expect(broken.map((f) => f.target)).toEqual(['docs/gone.md']);
  }
});

// A real OS pipe (64 KiB buffer) is required: spawnSync's own stdio is a
// socketpair with a larger buffer and does not cut the report. r.status is
// cat's exit code, so it is not asserted. --checks links: a 1,000-line README
// would also raise no-contents-list.
test('report survives a shell pipe past 64 KiB', () => {
  const dir = repo({ 'README.md': Array.from({ length: 1000 }, (_, i) => `[x](missing-${i}.md)`).join('\n') + '\n' });
  const r = spawnSync('sh', ['-c', '"$0" "$1" --root "$2" --checks links | cat', process.execPath, SCRIPT, dir], {
    encoding: 'utf8',
    maxBuffer: 1 << 26,
  });
  expect(r.stdout.length).toBeGreaterThan(65536);
  expect(JSON.parse(r.stdout).findings.length).toBe(1000);
});

test('checkedFiles is the last key', () => {
  const { json } = run(repo({ 'CLAUDE.md': '# Hi\n' }));
  expect(Object.keys(json)).toEqual(['root', 'map', 'notes', 'findings', 'counts', 'checkedFiles']);
});

// ── orphans (opt-in): SKILL.md's link convention, same rule as src/main/lib/mdNetworkScan.cjs ──

const orphansOf = (json) => json.findings.filter((f) => f.kind === 'orphan').map((f) => f.file);

test('orphans: a backticked-table map reaches its docs', () => {
  const dir = repo({
    'CLAUDE.md': '# Map\n\n| Doc | Covers |\n| --- | --- |\n| `docs/a.md` | A |\n| `docs/sub/b.md` | B |\n',
    'docs/a.md': '# A\nSee [c](c.md).\n',
    'docs/c.md': '# C\n',
    'docs/sub/b.md': '# B\nSibling `docs/sub/d.md` and doc-relative `e/f.md`.\n',
    'docs/sub/d.md': '# D\n',
    'docs/sub/e/f.md': '# F\n',
  });
  const { json } = run(dir, '--checks', 'orphans');
  expect(orphansOf(json)).toEqual([]);
});

test('orphans: an @-imported map reaches its docs', () => {
  const dir = repo({
    'CLAUDE.md': '@docs/map.md\n',
    'docs/map.md': '# Map\n- <guide.md>\n- @rules/r.md\n',
    'docs/guide.md': '# G\n',
    'docs/rules/r.md': '# R\n',
  });
  const { json } = run(dir, '--checks', 'orphans');
  expect(orphansOf(json)).toEqual([]);
});

test('orphans: an unreferenced doc is reported; fenced, commented and inline-code links do not count', () => {
  const dir = repo({
    'CLAUDE.md': '# Hi\n[a](docs/a.md)\n<!-- [x](docs/x.md) -->\n```\n[y](docs/y.md)\n@docs/y.md\n```\n`[z](docs/z.md)`\n',
    'docs/a.md': '# A\n',
    'docs/x.md': '# X\n',
    'docs/y.md': '# Y\n',
    'docs/z.md': '# Z\n',
  });
  const { code, json } = run(dir, '--checks', 'orphans');
  expect(code).toBe(1);
  expect(json.findings.filter((f) => f.kind === 'orphan')).toEqual([
    { kind: 'orphan', file: 'docs/x.md' },
    { kind: 'orphan', file: 'docs/y.md' },
    { kind: 'orphan', file: 'docs/z.md' },
  ]);
});

test('orphans: --exclude and --file limit reporting, not reachability', () => {
  const dir = repo({
    'CLAUDE.md': '[hub](skip/hub.md)\n',
    'skip/hub.md': '[leaf](../docs/leaf.md)\n',
    'skip/lost.md': '# lost\n',
    'docs/leaf.md': '# leaf\n',
    'docs/lost.md': '# lost\n',
  });
  expect(orphansOf(run(dir, '--checks', 'orphans').json)).toEqual(['docs/lost.md', 'skip/lost.md']);
  // excluded hub still carries reachability to docs/leaf.md
  expect(orphansOf(run(dir, '--checks', 'orphans', '--exclude', 'skip/').json)).toEqual(['docs/lost.md']);
  expect(orphansOf(run(dir, '--checks', 'orphans', '--file', 'docs/leaf.md', '--file', 'skip/lost.md').json)).toEqual([
    'skip/lost.md',
  ]);
});

test('orphans: no root CLAUDE.md adds a note and no findings', () => {
  const dir = repo({ 'README.md': '# R\n', 'docs/a.md': '# A\n' });
  const { json } = run(dir, '--checks', 'orphans');
  expect(orphansOf(json)).toEqual([]);
  expect(json.notes.some((n) => /CLAUDE\.md/.test(n) && /orphan/.test(n))).toBe(true);
});

test('orphans: default --checks never reports orphan', () => {
  const dir = repo({ 'CLAUDE.md': '# Hi\n', 'docs/lost.md': '# lost\n' });
  const { json } = run(dir);
  expect(orphansOf(json)).toEqual([]);
  expect(json.counts.orphan).toBeUndefined();
  expect(run(dir, '--checks', 'links,orphans').json.counts).toEqual({ orphan: 1 });
});

// ── duplicates (opt-in): mdDuplicates.findDuplicates, the same function the app's scan runs ──

test('duplicates: a paragraph written in two docs is one finding and exits 1; off by default', () => {
  const shared = Array.from({ length: 30 }, (_, i) => `word${i}`).join(' ');
  const dir = repo({
    'CLAUDE.md': '# Map\n[a](docs/a.md) [b](docs/b.md)\n',
    'docs/a.md': `# A\n\n${shared}\n`,
    'docs/b.md': `# B\n\nIntro.\n\n${shared}\n`,
  });
  expect(run(dir).code).toBe(0);
  const { code, json } = run(dir, '--checks', 'duplicates');
  expect(code).toBe(1);
  expect(json.findings).toHaveLength(1);
  expect(json.findings[0]).toMatchObject({ type: 'duplicate', file: 'docs/a.md', other: 'docs/b.md', sharedRuns: 23 });
  expect(json.findings[0].detail).toMatch(/docs\/b\.md/);
  expect(json.counts).toEqual({ duplicate: 1 });
  expect(run(dir, '--checks', 'duplicates', '--exclude', 'docs/b.md').code).toBe(0);
});

const dupText = Array.from({ length: 30 }, (_, i) => `word${i}`).join(' ');
/** docs/a.md and docs/b.md share text; `config` is the raw .session-manager.json, absent when undefined. */
const dupRepo = (config) =>
  repo({
    'CLAUDE.md': '# Map\n[a](docs/a.md) [b](docs/b.md) [gone](docs/gone.md)\n',
    'docs/a.md': `# A\n\n${dupText}\n`,
    'docs/b.md': `# B\n\nIntro.\n\n${dupText}\n`,
    ...(config === undefined ? {} : { '.session-manager.json': config }),
  });
const dupNotes = (json) => json.notes.filter((n) => n.includes('.session-manager.json'));

test('duplicates: a pair in mdNetwork.acceptedDuplicates is omitted, in either order', () => {
  for (const [a, b] of [['docs/a.md', 'docs/b.md'], ['docs/b.md', 'docs/a.md']]) {
    const dir = dupRepo(JSON.stringify({ mdNetwork: { acceptedDuplicates: [{ a, b, reason: 'Each stands alone.' }] } }));
    const { code, json } = run(dir, '--checks', 'duplicates');
    expect(code).toBe(0);
    expect(json.findings).toEqual([]);
    expect(dupNotes(json)).toEqual([]);
  }
});

test('duplicates: a malformed acceptedDuplicates or config is noted and other findings still print', () => {
  const bad = [
    [JSON.stringify({ mdNetwork: { acceptedDuplicates: [{ a: 'docs/a.md', b: 'docs/b.md' }] } }), /mdNetwork\.acceptedDuplicates/],
    [JSON.stringify({ mdNetwork: [] }), /mdNetwork is not an object/],
    ['{ not json', /unreadable/],
  ];
  for (const [config, note] of bad) {
    const dir = dupRepo(config);
    const { code, json } = run(dir, '--checks', 'links,duplicates');
    expect(code).toBe(1);
    expect(json.counts).toEqual({ 'broken-link': 1, duplicate: 1 });
    expect(dupNotes(json)).toEqual([expect.stringMatching(note)]);
    // Read only for the duplicates check.
    expect(dupNotes(run(dir, '--checks', 'links').json)).toEqual([]);
  }
});

test('duplicates: no .session-manager.json is silent and omits nothing', () => {
  const { code, json } = run(dupRepo(), '--checks', 'duplicates');
  expect(code).toBe(1);
  expect(json.counts).toEqual({ duplicate: 1 });
  expect(dupNotes(json)).toEqual([]);
});

test('pairs: a CLAUDE.md beside an AGENTS.md without the @AGENTS.md import is reported', () => {
  const dir = repo({
    'CLAUDE.md': '@AGENTS.md\n',
    'AGENTS.md': '# Map\n',
    'pkg/CLAUDE.md': '\n# Pkg\nsee AGENTS.md\n',
    'pkg/AGENTS.md': '# Pkg agents\n',
    'lib/CLAUDE.md': '\n  @AGENTS.md\n',
    'lib/AGENTS.md': '# Lib agents\n',
  });
  const { code, json } = run(dir);
  expect(code).toBe(1);
  expect(json.findings.filter((f) => f.kind === 'claude-md-stub-missing-import')).toEqual([
    { kind: 'claude-md-stub-missing-import', file: 'pkg/CLAUDE.md' },
  ]);
  expect(json.counts['claude-md-stub-missing-import']).toBe(1);
});

test('pairs: an AGENTS.md with no CLAUDE.md stub beside it, in a repo with a root CLAUDE.md, is reported', () => {
  const dir = repo({
    'CLAUDE.md': '@AGENTS.md\n',
    'AGENTS.md': '# Map\n',
    'pkg/AGENTS.md': '# Pkg agents\n',
  });
  const { code, json } = run(dir);
  expect(code).toBe(1);
  expect(json.findings).toEqual([{ kind: 'agents-md-not-loaded', file: 'pkg/AGENTS.md' }]);
  // No root CLAUDE.md: Claude Code is not the reader that matters; nothing reported.
  const bare = repo({ 'AGENTS.md': '# Map\n', 'pkg/AGENTS.md': '# Pkg agents\n' });
  expect(run(bare).json.findings).toEqual([]);
});

test('pairs: a line kept in both files of a pair is fact-in-both; headings and blanks are not', () => {
  const dir = repo({
    'CLAUDE.md': '@AGENTS.md\n\n# Rules\nRun   `npm test` before **every** commit.\n',
    'AGENTS.md': '# Rules\n\n- run npm test before every commit\nOther fact.\n',
  });
  const { code, json } = run(dir);
  expect(code).toBe(1);
  expect(json.findings).toEqual([
    {
      kind: 'fact-in-both',
      file: 'CLAUDE.md',
      claudeFile: 'CLAUDE.md',
      agentsFile: 'AGENTS.md',
      line: 4,
      agentsLine: 3,
      text: 'Run   `npm test` before **every** commit.',
    },
  ]);
});

test('map: a root CLAUDE.md stub makes the root AGENTS.md the map; the map comment still wins', () => {
  const dir = repo({ 'CLAUDE.md': '\n@AGENTS.md\n', 'AGENTS.md': lines(80) });
  const { json } = run(dir, '--checks', 'limits');
  expect(json.map).toBe('AGENTS.md');
  expect(json.notes).toEqual([]);
  expect(json.findings).toContainEqual({ kind: 'over-line-limit', file: 'AGENTS.md', lines: 80, expandedLines: 80, limit: 70 });

  const withComment = repo({
    'CLAUDE.md': '@AGENTS.md\n',
    'AGENTS.md': '# Hi\n@docs/map.md\n',
    'docs/map.md': '<!-- md-network-map -->\n# Map\n',
  });
  expect(run(withComment, '--checks', 'limits').json.map).toBe('docs/map.md');
});
