// @ts-check
'use strict';

// Every tracked persona (shipped seeds in src/seed/agents/, plus any
// project-only agents in .claude/agents/) must pass the persona frontmatter
// schema — dispatch and mint refuse an invalid one, so a tracked file that
// fails it breaks the next install.
//
// .claude/agents/ is OPTIONAL: git tracks no empty dirs, so a fresh checkout or
// job worktree may lack it (or the job sandbox may mount a /dev/null
// placeholder there). src/seed/agents/ is REQUIRED.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
import { describe, it, expect } from 'vitest';
const { validatePersonaFrontmatter } = require('../personaFrontmatterSchema.cjs');
// The same parser dispatch (resolvePrdPersonaForSpawn) uses, so the two can never disagree.
const { splitFrontmatter } = require('../../claude/agentModelResolve.cjs');

const REPO_ROOT = path.resolve(__dirname, '../../../../..');
const REQUIRED = ['src/seed/agents'];
const OPTIONAL = ['.claude/agents'];

/**
 * @param {string} [root]
 * @returns {string[]} root-relative paths of every tracked persona .md
 */
function personaFiles(root = REPO_ROOT) {
  /** @type {string[]} */
  const out = [];
  for (const dir of [...OPTIONAL, ...REQUIRED]) {
    const abs = path.join(root, dir);
    if (OPTIONAL.includes(dir) && !fs.statSync(abs, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const name of fs.readdirSync(abs).sort()) {
      if (name.endsWith('.md')) out.push(`${dir}/${name}`);
    }
  }
  return out;
}

describe('tracked personas', () => {
  const files = personaFiles();

  it('finds personas in every required directory', () => {
    for (const dir of REQUIRED) {
      expect(files.some((f) => f.startsWith(`${dir}/`)), `no .md under ${dir}`).toBe(true);
    }
  });

  it('every tracked persona passes validatePersonaFrontmatter', () => {
    /** @type {string[]} */
    const failures = [];
    for (const rel of files) {
      const { fm } = splitFrontmatter(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8'));
      const check = validatePersonaFrontmatter(fm);
      if (!check.ok) failures.push(`${rel}: ${check.errors.join('; ')}`);
    }
    expect(failures, `invalid persona frontmatter:\n${failures.join('\n')}`).toEqual([]);
  });

  it('skips an optional dir that is missing or not a directory', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tracked-personas-'));
    try {
      fs.mkdirSync(path.join(tmp, 'src/seed/agents'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'src/seed/agents/a.md'), '---\nname: a\n---\n');
      expect(personaFiles(tmp)).toEqual(['src/seed/agents/a.md']);
      fs.mkdirSync(path.join(tmp, '.claude'));
      fs.writeFileSync(path.join(tmp, '.claude/agents'), '');
      expect(personaFiles(tmp)).toEqual(['src/seed/agents/a.md']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
