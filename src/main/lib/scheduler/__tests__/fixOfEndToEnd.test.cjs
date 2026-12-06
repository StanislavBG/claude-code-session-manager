/** fixOf end to end: scheduler stamps the fix plan, parser reads it, row carries it, heal resolves it. */
'use strict';
import { test } from 'vitest';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parsePrdRaw } = require('../../../scheduler/prdParser.cjs');
const { stampFixOfInFixPlan, stampFixOfOnRow, healTargetForFix } = require('../../../scheduler.cjs');
const { fixParentSlug } = require('../reaperHelpers.cjs');

test('fix plan on disk → stamped fixOf → parsed → row → parent resolved (parallelGroup 99)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fixof-e2e-'));
  const fixPath = path.join(dir, '99-fix-foo.md');
  fs.writeFileSync(fixPath, `---\ntitle: Fix: foo\ncwd: ${dir}\nestimateMinutes: 10\nisFixPlan: true\n---\n\n# Goal\nfix\n`);
  stampFixOfInFixPlan(fixPath, '5422-foo');
  const p = await parsePrdRaw(fixPath);
  assert.equal(p.fixOf, '5422-foo');
  assert.equal(p.title, 'Fix: foo');
  const row = stampFixOfOnRow({ slug: p.slug, isFixPlan: true }, p);
  assert.equal(row.fixOf, '5422-foo');
  const parent = { slug: '5422-foo', status: 'needs_review', parallelGroup: 99 };
  const jobs = [parent, { ...row, status: 'pending' }];
  assert.equal(fixParentSlug(row.slug, row.fixOf), '5422-foo');
  assert.equal(healTargetForFix(row.slug, jobs), parent);
});

test('parsePrdRaw: fixOf null when absent', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fixof-e2e-'));
  const f = path.join(dir, '10-x.md');
  fs.writeFileSync(f, '---\ntitle: x\n---\nbody\n');
  assert.equal((await parsePrdRaw(f)).fixOf, null);
});
