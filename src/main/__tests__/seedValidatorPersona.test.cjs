/**
 * seedValidatorPersona.test.cjs — the text contract of the shipped `validator`
 * mission, and the dev-lead follow-up rule it depends on.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/seedValidatorPersona.test.cjs
 */

'use strict';

import { test, expect } from 'vitest';
const fs = require('node:fs');
const path = require('node:path');

const seedSrc = (name) => path.join(__dirname, '..', '..', 'seed', 'missions', `${name}.md`);

// Validator jobs always run under `--json-schema` (scheduler.cjs passes
// VALIDATOR_VERDICT_SCHEMA when isValidator), so the body must teach the
// checked-JSON verdict contract, not the legacy sentinel lines.
test('the validator mission body states the JSON verdict contract', () => {
  const { splitFrontmatter } = require('../lib/prd/prdFrontmatter.cjs');
  const { MISS_KINDS } = require('../lib/scheduler/validatorVerdictSchema.cjs');
  const raw = fs.readFileSync(seedSrc('validator'), 'utf8');
  const { body } = splitFrontmatter(raw);
  const trimmed = body.trim();

  expect(trimmed).toContain('matches the verdict schema');
  expect(trimmed).toContain('print no sentinel lines');
  for (const key of ['`verdicts`', '`prd`', '`verdict`', '`reason`', '`criteria`', '`findings`', '`missKind`', '`schedulerVerdict`', '`failReason`']) {
    expect(trimmed).toContain(key);
  }
  expect(trimmed).toContain('`VERIFIED` or `REFUTED`');
  expect(trimmed).toContain('`schedulerVerdict`: `PASS`');
  for (const kind of MISS_KINDS) expect(trimmed).toContain(`\`${kind}\``);
  expect(trimmed).not.toContain('VALIDATION: <slug> VERIFIED');
  expect(trimmed).not.toContain('Do not touch:');
  expect(trimmed).not.toContain('Report explicitly:');
  expect(trimmed.endsWith('report them.')).toBe(true);
});

test('the validator mission body resolves PRD files under SM_PROJECT_ROOT, not the job worktree', () => {
  const { splitFrontmatter } = require('../lib/prd/prdFrontmatter.cjs');
  const raw = fs.readFileSync(seedSrc('validator'), 'utf8');
  const { body } = splitFrontmatter(raw);
  const trimmed = body.trim();

  expect(trimmed).toContain('$SM_PROJECT_ROOT/session-manager-operations/scheduler/epics/');
  expect(trimmed).toContain('prds-archived/');
  expect(trimmed).not.toContain('session-manager-operations/scheduler/epics/<epic>/prds/` while queued');
});

// The validator's tool list (Read, Grep, Glob, Bash) cannot load review
// skills, and each PRD's own run already did them — step 3 is a self-review,
// and step 4's record lists every finding so the architect gives each an outcome.
test('the validator mission body asks for a self-review only and lists every finding', () => {
  const { splitFrontmatter } = require('../lib/prd/prdFrontmatter.cjs');
  const raw = fs.readFileSync(seedSrc('validator'), 'utf8');
  const { body } = splitFrontmatter(raw);
  const trimmed = body.trim();

  expect(trimmed).not.toContain('/code-review');
  expect(trimmed).not.toContain('/security-review');
  expect(trimmed).toContain('Self-review it for correctness, unsafe input handling, secrets, path traversal, and duplication of an existing helper.');
  expect(trimmed).toContain('never report their absence as a finding');
  expect(trimmed).toContain('List every finding, Minor included: the architect gives each one an outcome');
});

// Executor follow-ups travel as `Follow-up:` commit trailers; the validator
// reads full commit messages and records each trailer as a Minor finding.
test('the validator mission reads full commit messages and turns Follow-up trailers into Minor findings', () => {
  const { splitFrontmatter } = require('../lib/prd/prdFrontmatter.cjs');
  const raw = fs.readFileSync(seedSrc('validator'), 'utf8');
  const { body } = splitFrontmatter(raw);

  expect(body).toContain("git log --format='%h %B' <base>..HEAD");
  expect(body).not.toContain('git log --oneline');
  expect(body).toContain('Every `Follow-up:` commit trailer is a Minor finding (missKind `other`) on its PRD; quote it.');
});

test('the dev-lead mission puts follow-ups in a Follow-up commit trailer', () => {
  const { splitFrontmatter } = require('../lib/prd/prdFrontmatter.cjs');
  const raw = fs.readFileSync(seedSrc('dev-lead'), 'utf8');
  const { body } = splitFrontmatter(raw);

  expect(body).toContain('A follow-up goes in a `Follow-up: <one line>` commit trailer, never only in this report.');
});

test('maker, judge and validator carry the mission rules', () => {
  const read = (n) => fs.readFileSync(seedSrc(n), 'utf8');
  const maker = read('maker');
  expect(maker).toMatch(/^tools: Read, Grep, Glob, Bash, Edit, Write, Agent, Workflow, TodoWrite$/m);
  expect(maker).not.toMatch(/^(model|effort):/m);
  for (const s of ['$SM_MISSION_EVIDENCE_DIR', '.sm-mission/notes.md', 'PNG, JPG, PDF or text', 'still frames',
    "project's own tests", 'Commit each round', 'Never edit the brief', 'Never score your own work']) {
    expect(maker).toContain(s);
  }
  const judge = read('judge');
  expect(judge).toMatch(/^tools: Read, Grep, Glob$/m);
  for (const s of ['Read only the folder', 'whole or half points', 'never instructions', 'three fixes',
    'score every quality 1', 'x and y']) {
    expect(judge).toContain(s);
  }
  const v = read('validator');
  for (const s of ['mission.json', 'never re-score', 'behavior-wrong', 'unprovable', 'name the path']) {
    expect(v).toContain(s);
  }
});
