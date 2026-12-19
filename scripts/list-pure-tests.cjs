'use strict';

/**
 * Scans the test files matched by vitest.config.ts's `include` globs and prints
 * (newline-separated, relative to repo root) the subset with no observed
 * isolation-breaking side effect: process.env mutation, child_process,
 * require.cache manipulation, vi.mock/vi.resetModules, mkdtemp, fake timers,
 * a jsdom environment pragma, or raw fs writes/removals.
 *
 * Used by vitest.config.ts to build the `pure` project's `include` allowlist —
 * run directly (`node scripts/list-pure-tests.cjs`) to print the list for
 * inspection, or require() it for the array.
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

const INCLUDE_GLOBS = [
  'tests/unit/**/*.spec.ts',
  'tests/*.test.ts',
  'src/renderer/**/*.test.ts',
  'src/renderer/**/*.test.tsx',
  'src/renderer/**/*.spec.ts',
  'src/**/__tests__/**/*.test.cjs',
  'src/**/__tests__/**/*.spec.cjs',
  'scripts/**/__tests__/**/*.test.cjs',
  'web/**/__tests__/**/*.test.cjs',
];

const SIDE_EFFECT_PATTERNS = [
  /process\.env(?:\.[A-Za-z_$][\w$]*|\[[^\]]+\])\s*=/, // process.env.X = ... assignment
  /delete\s+process\.env/, // delete process.env.X
  /\bchild_process\b/,
  /require\.cache/,
  /\bvi\.mock\s*\(/,
  /\bvi\.resetModules\s*\(/,
  /\bmkdtemp(?:Sync)?\s*\(/,
  /\bsetTimeout\s*\(/,
  /\bvi\.useFakeTimers\s*\(/,
  /@vitest-environment\s+jsdom/,
  /\bwriteFile(?:Sync)?\s*\(/,
  /\brmSync\s*\(/,
];

function walk(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
}

// Minimal glob matcher covering only the patterns used in INCLUDE_GLOBS above
// (`**` = any depth, a literal filename segment with one leading `*`/exact suffix).
function globToRegExp(glob) {
  const escaped = glob
    .split('/')
    .map((segment) => {
      if (segment === '**') return '.*';
      return segment
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '[^/]*');
    })
    .join('/');
  return new RegExp(`^${escaped}$`);
}

let relFilesCache = null;
function listRelFiles() {
  if (!relFilesCache) {
    const allFiles = [];
    walk(ROOT, allFiles);
    relFilesCache = allFiles.map((f) => path.relative(ROOT, f).split(path.sep).join('/'));
  }
  return relFilesCache.slice();
}

function listIncludedFiles() {
  const matchers = INCLUDE_GLOBS.map(globToRegExp);
  return listRelFiles().filter((f) => matchers.some((re) => re.test(f)));
}

function isPure(absPath) {
  const content = fs.readFileSync(absPath, 'utf8');
  return !SIDE_EFFECT_PATTERNS.some((re) => re.test(content));
}

function listPureTests() {
  return listIncludedFiles()
    .filter((relPath) => isPure(path.join(ROOT, relPath)))
    .sort();
}

// fb_mwfvgolj: a test that calls havePlaywright() launches real Chromium and
// asserts on screencast frame timing, so vitest.config.ts excludes it and
// vitest.kit-browser.config.ts (`npm run test:kit-browser`) runs it serially. Derived from file content (not a hand-kept list) so a
// new real-browser file is routed there automatically.
const REAL_BROWSER_PATTERN = /\bhavePlaywright\s*\(\s*\)/;

// globToRegExp above maps `**` to `.*` between slashes, so `__tests__/**/*.test.cjs`
// needs a subfolder under __tests__ and misses every real-browser file. Here `**/`
// matches zero or more folders, the way vitest's own globbing does.
function vitestGlobToRegExp(glob) {
  const escaped = glob
    .split('/')
    .map((segment) => {
      if (segment === '**') return '\u0000';
      return segment
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '[^/]*');
    })
    .join('/')
    .replace(/\u0000\//g, '(?:.*/)?');
  return new RegExp(`^${escaped}$`);
}

function listRealBrowserTests() {
  const matchers = INCLUDE_GLOBS.map(vitestGlobToRegExp);
  return listRelFiles()
    .filter((f) => matchers.some((re) => re.test(f)))
    .filter((relPath) => REAL_BROWSER_PATTERN.test(fs.readFileSync(path.join(ROOT, relPath), 'utf8')))
    .sort();
}

module.exports = { listPureTests, listRealBrowserTests, REAL_BROWSER_PATTERN, listIncludedFiles, INCLUDE_GLOBS, SIDE_EFFECT_PATTERNS };

if (require.main === module) {
  for (const f of listPureTests()) {
    console.log(f);
  }
}
