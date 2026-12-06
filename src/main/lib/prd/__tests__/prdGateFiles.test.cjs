/**
 * prdGateFiles.test.cjs — validateGate / validateFiles coverage for the
 * no-shell command-chain rules (definitionOfDone.cjs's tokenizeNoShell /
 * explainChain) and the stricter files checks, plus a gate round trip
 * through renderGateSection + resolveGate.
 *
 * Run: timeout 120 npx vitest run src/main/lib/prd/__tests__/prdGateFiles.test.cjs
 */
'use strict';

const assert = require('node:assert/strict');
const { validateGate, validateFiles, renderGateSection, renderFilesSection, parseFilesSection } = require('../prdGateFiles.cjs');
const { resolveGate, parseChain } = require('../../scheduler/definitionOfDone.cjs');

// Brief's exact 8 "accepts, with no warning" gate strings.
const ACCEPTED_GATE_ENTRIES = [
  'timeout 300 npm run typecheck',
  'TMPDIR=$(mktemp -d) timeout 600 npx vitest run src/x.test.cjs',
  'FOO="a b" timeout 10 node x.js',
  'timeout 10s node x.js',
  'timeout 10 git diff HEAD~1 --stat',
  "timeout 30 rg -n 'a|b' src/",
  "timeout 30 node -e 'console.log(1)'",
  `timeout 30 node -e "require('x')"`,
];

test('validateGate accepts every well-formed no-shell entry with no warning', () => {
  for (const entry of ACCEPTED_GATE_ENTRIES) {
    const result = validateGate([entry]);
    assert.equal(result.ok, true, entry);
    assert.deepEqual(result.warnings, [], entry);
    assert.deepEqual(result.commands, [entry], entry);
  }
});

test('validateGate warns when a step has no leading timeout', () => {
  const result = validateGate(['npx vitest run src/x.test.cjs']);
  assert.equal(result.ok, true);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /does not start with "timeout <seconds>"/);
});

// Brief's 19 syntax-refusal cases plus the 5 near-miss "none" cases, each
// paired with a distinctive substring of its expected, own error message.
const REFUSED_GATE_CASES = [
  ['$HOME', 'unquoted "$"'],
  ['"$HOME"', 'inside double quotes'],
  ['"$(id)"', 'inside double quotes'],
  ['`id`', 'unquoted "`"'],
  ['a\\ b', 'unquoted "\\"'],
  ['src/*.cjs', 'unquoted "*"'],
  ['a?b', 'unquoted "?"'],
  ['[a]', 'unquoted "["'],
  ['{a,b}', 'unquoted "{"'],
  ['(x)', 'unquoted "("'],
  ['!x', 'unquoted "!"'],
  ['#c', 'must not start with "#"'],
  ['~/x', 'at the start of a word or after "=" or ":"'],
  ['--dir=~/x', 'at the start of a word or after "=" or ":"'],
  ['PATH=a:~/b', 'at the start of a word or after "=" or ":"'],
  ['echo hi', 'not a plain space or tab'],
  ['echo hi', 'not a plain space or tab'],
  ['timeout 10 echo a &&', 'Check the "&&" joins'],
  ['timeout 10', 'no command after "timeout"'],
  ['none.', 'write exactly none, with nothing else'],
  ['none (docs only)', 'write exactly none, with nothing else'],
  ['"none"', 'write exactly none, with nothing else'],
  ['none # docs', 'write exactly none, with nothing else'],
  ['NONE!', 'write exactly none, with nothing else'],
];

test('validateGate refuses each syntax a shell would read differently, and each near-miss none, with its own message', () => {
  assert.equal(REFUSED_GATE_CASES.length, 24);
  for (const [entry, expectedSubstring] of REFUSED_GATE_CASES) {
    const result = validateGate([entry]);
    assert.equal(result.ok, false, entry);
    assert.ok(
      result.error.includes(expectedSubstring),
      `${JSON.stringify(entry)} -> ${JSON.stringify(result.error)} does not include ${JSON.stringify(expectedSubstring)}`,
    );
  }
});

test('validateGate(["none"]) is the opt-out, case- and whitespace-insensitive', () => {
  for (const noneForm of ['none', 'None', ' none ']) {
    const result = validateGate([noneForm]);
    assert.equal(result.ok, true, noneForm);
    assert.deepEqual(result.commands, ['none'], noneForm);
    assert.equal(result.warnings.length, 1, noneForm);
    assert.match(result.warnings[0], /Gate is none/, noneForm);
  }
});

test('validateFiles refuses a dot-becomes-empty, a bare dot, a leading dash, a backslash, dot/empty segments, backticks and foreign whitespace', () => {
  const cases = [
    ['./', 'is empty after removing "./"'],
    ['.', 'must not contain a "." path segment'],
    ['-rf', 'must not start with "-"'],
    ['a\\b', 'use "/" between folders, not "\\"'],
    ['a/./b', 'must not contain a "." path segment'],
    ['a//b', 'must not contain an empty path segment'],
    ['a`b', 'must not contain a backtick'],
    ['```gate', 'must not contain a backtick'],
    ['a b', 'not a plain space'],
    ['a b', 'not a plain space'],
  ];
  for (const [entry, expectedSubstring] of cases) {
    const result = validateFiles([entry]);
    assert.equal(result.ok, false, entry);
    assert.ok(
      result.error.includes(expectedSubstring),
      `${JSON.stringify(entry)} -> ${JSON.stringify(result.error)} does not include ${JSON.stringify(expectedSubstring)}`,
    );
  }
});

test('validateFiles strips every leading "./", keeps a trailing "/", and collapses duplicates', () => {
  const stripped = validateFiles(['././src/a.cjs']);
  assert.equal(stripped.ok, true);
  assert.deepEqual(stripped.files, ['src/a.cjs']);

  const kept = validateFiles(['src/']);
  assert.equal(kept.ok, true);
  assert.deepEqual(kept.files, ['src/']);

  const deduped = validateFiles(['././src/a.cjs', 'src/a.cjs']);
  assert.equal(deduped.ok, true);
  assert.deepEqual(deduped.files, ['src/a.cjs']);
});

test('round trip: renderGateSection + resolveGate reproduces parseChain for every accepted entry', () => {
  for (const entry of ACCEPTED_GATE_ENTRIES) {
    const body = renderGateSection([entry]).join('\n');
    const resolved = resolveGate(body);
    assert.equal(resolved.source, 'explicit', entry);
    assert.deepEqual(resolved.sequence, parseChain(entry), entry);
  }
});

// parseFilesSection keeps only entries that pass validateFiles' per-path
// rules — a raw-written PRD (auto-fix investigator) must not turn a bullet's
// trailing note or a prose bullet into a file name.
function filesBody(bullets) {
  return ['# Goal', '', 'x', '', '# Files', '', 'Change only these files.', '', ...bullets, '', '# Gate', '', '- not/a/file.cjs', ''].join('\n');
}

test('parseFilesSection keeps a plain path and a backticked path', () => {
  assert.deepEqual(parseFilesSection(filesBody(['- src/a.cjs', '- `src/b.cjs`'])), ['src/a.cjs', 'src/b.cjs']);
});

test('parseFilesSection keeps only the path from "path (note)", "path — note" and "path - note"', () => {
  assert.deepEqual(
    parseFilesSection(filesBody([
      '- src/main/lib/epic/artifactIpc.cjs (JSDoc types only)',
      '- src/c.cjs — the helper',
      '- `src/d.cjs` - tests',
      '- `src/e.cjs (note)`',
    ])),
    ['src/main/lib/epic/artifactIpc.cjs', 'src/c.cjs', 'src/d.cjs', 'src/e.cjs'],
  );
});

test('parseFilesSection drops prose and invalid entries, never throws', () => {
  assert.deepEqual(
    parseFilesSection(filesBody([
      '- Also update the docs if anything changes.',
      '- none, docs only',
      '- /abs/path.cjs',
      '- ../outside.cjs',
      '- src/*.cjs',
      '- (see notes)',
      '- — nothing',
      '- src/ok.cjs',
    ])),
    ['src/ok.cjs'],
  );
  assert.doesNotThrow(() => parseFilesSection(filesBody(['- ', '-', '* `', '- ``'])));
  assert.deepEqual(parseFilesSection(null), []);
});

test('parseFilesSection keeps a folder ending in "/" and removes duplicates', () => {
  assert.deepEqual(
    parseFilesSection(filesBody(['- src/main/', '- src/a.cjs', '- `src/a.cjs`', '- ./src/a.cjs', '- src/a.cjs (again)'])),
    ['src/main/', 'src/a.cjs'],
  );
});

test('parseFilesSection round-trips renderFilesSection output', () => {
  const files = ['src/a.cjs', 'src/main/', 'docs/My Notes/readme.md'];
  assert.deepEqual(parseFilesSection(renderFilesSection(files).join('\n')), files);
});

test('parseFilesSection keeps a valid spaced path whole when its prefix before a separator is not a path', () => {
  assert.deepEqual(
    parseFilesSection(filesBody(['- docs/A - B.md', '- docs/My (copy).md', '- `docs/A - B.md (note)`'])),
    ['docs/A - B.md', 'docs/My (copy).md'],
  );
});

test('parseFilesSection strips a note after " (", " — " and ": " when the prefix is a path', () => {
  assert.deepEqual(parseFilesSection(filesBody(['- src/a.cjs (note)'])), ['src/a.cjs']);
  assert.deepEqual(parseFilesSection(filesBody(['- src/a.cjs — note'])), ['src/a.cjs']);
  assert.deepEqual(parseFilesSection(filesBody(['- src/a.cjs: the helper'])), ['src/a.cjs']);
  assert.deepEqual(parseFilesSection(filesBody(['- src/main/: the folder'])), ['src/main/']);
});

test('parseFilesSection splits a ", " list into separately checked paths', () => {
  assert.deepEqual(parseFilesSection(filesBody(['- src/a.cjs, src/b.cjs'])), ['src/a.cjs', 'src/b.cjs']);
  assert.deepEqual(
    parseFilesSection(filesBody(['- `src/a.cjs`, `src/b.cjs` (tests), /abs/c.cjs'])),
    ['src/a.cjs', 'src/b.cjs'],
  );
  assert.deepEqual(parseFilesSection(filesBody(['- src/a.cjs, the helper'])), ['src/a.cjs']);
});

test('parseFilesSection keeps a whole spaced path whose earlier segment has a dot (4198)', () => {
  assert.deepEqual(parseFilesSection(filesBody(['- docs/v1.2 - notes.md'])), ['docs/v1.2 - notes.md']);
  assert.deepEqual(parseFilesSection(filesBody(['- docs/a.md - b.md'])), ['docs/a.md - b.md']);
});

test('parseFilesSection keeps a whole entry only when one token follows its earliest separator (4213)', () => {
  assert.deepEqual(parseFilesSection(filesBody(['- docs/v1.2 - notes.md'])), ['docs/v1.2 - notes.md']);
  assert.deepEqual(parseFilesSection(filesBody(['- docs/a.md - b.md'])), ['docs/a.md - b.md']);
  assert.deepEqual(parseFilesSection(filesBody(['- docs/My (copy).md'])), ['docs/My (copy).md']);
  assert.deepEqual(parseFilesSection(filesBody(['- src/a.cjs - renamed from old.cjs'])), ['src/a.cjs']);
  assert.deepEqual(parseFilesSection(filesBody(['- src/a.cjs: mirrors src/b.cjs'])), ['src/a.cjs']);
  assert.deepEqual(parseFilesSection(filesBody(['- src/a.cjs (JSDoc types only)'])), ['src/a.cjs']);
  assert.deepEqual(parseFilesSection(filesBody(['- src/a.cjs — copied from old.cjs'])), ['src/a.cjs']);
});

// Full-suite gate warning (PRD 5403): warn, never refuse; validators exempt.
const FULL_SUITE = [
  'timeout 300 npm run test:unit',
  'timeout 300 npm test',
  'timeout 300 npm run test',
  'timeout 300 vitest run',
  'timeout 300 npx vitest run',
  'timeout 300 npx vitest run --reporter=dot',
];
for (const entry of FULL_SUITE) {
  test(`validateGate warns on full-suite gate: ${entry}`, () => {
    const r = validateGate([entry], { agentType: 'dev-lead' });
    assert.equal(r.ok, true);
    const w = r.warnings.find((x) => x.includes('whole unit suite'));
    assert.ok(w, JSON.stringify(r.warnings));
    assert.ok(w.includes(entry.slice(0, 40)) && w.includes('PRD_AUTHORING.md'));
    assert.ok(validateGate([entry]).warnings.some((x) => x.includes('whole unit suite')), 'default agentType warns');
  });
  test(`validateGate: validator PRD gets no full-suite warning: ${entry}`, () => {
    const r = validateGate([entry], { agentType: 'validator' });
    assert.equal(r.ok, true);
    assert.equal(r.warnings.length, 0);
  });
}
for (const entry of [
  'timeout 300 npx vitest run src/main/lib/prd',
  'timeout 300 vitest run src/a.test.ts',
  'timeout 300 npm run typecheck',
  'timeout 300 npm run lint',
  'timeout 300 npm run lint:docs',
]) {
  test(`validateGate: no full-suite warning for scoped/exempt ${entry}`, () => {
    const r = validateGate([entry], { agentType: 'dev-lead' });
    assert.equal(r.ok, true);
    assert.equal(r.warnings.length, 0, JSON.stringify(r.warnings));
  });
}
