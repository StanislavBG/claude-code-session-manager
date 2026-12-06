/** 5443: reconcile mints a fix-plan row before the investigation exit callback stamps fixOf. */
'use strict';
import { test } from 'vitest';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parsePrdRaw } = require('../../../scheduler/prdParser.cjs');
const S = require('../../../scheduler.cjs');
const { fixParentSlug } = require('../reaperHelpers.cjs');

test('race: row minted from a fix file without fixOf still gets the pg-99 parent', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fixof-race-'));
  const failed = { slug: '5440-bar', status: 'needs_review', parallelGroup: 99, cwd: dir };
  const fixSlug = '99-fix-bar';
  const fixPath = path.join(dir, `${fixSlug}.md`);
  S.recordExpectedFixParent(fixSlug, failed.slug); // investigation spawn
  fs.writeFileSync(fixPath, `---\ntitle: Fix: bar\nisFixPlan: true\n---\n\n# Goal\nfix\n`); // LLM writes mid-run
  const p = await parsePrdRaw(fixPath);
  assert.equal(p.fixOf, null);
  const row = S.stampFixOfOnRow({ slug: fixSlug, isFixPlan: true }, p); // reconcile mints first
  assert.equal(row.fixOf, '5440-bar');
  S.stampFixOfInFixPlan(fixPath, failed.slug); // exit callback
  S.stampFixOfOnRow(row, await parsePrdRaw(fixPath)); // later reconcile
  assert.equal(row.fixOf, '5440-bar');
  const jobs = [failed, { ...row, status: 'pending' }];
  assert.equal(fixParentSlug(row.slug, row.fixOf), '5440-bar');
  assert.equal(S.healTargetForFix(row.slug, jobs), failed);
});

test('existing row without fixOf is filled from frontmatter; set fixOf never overwritten', () => {
  const row = { slug: '07-fix-baz', isFixPlan: true };
  S.stampFixOfOnRow(row, { fixOf: '5000-baz' });
  assert.equal(row.fixOf, '5000-baz');
  S.stampFixOfOnRow(row, { fixOf: '6000-other' });
  assert.equal(row.fixOf, '5000-baz');
});

test('5446: record pruned on mint and on exit; reused fix slug gets the new parent', () => {
  const fixSlug = '99-fix-qux';
  S.recordExpectedFixParent(fixSlug, '5001-qux'); // first investigation
  const first = S.stampFixOfOnRow({ slug: fixSlug, isFixPlan: true }, { fixOf: null });
  assert.equal(first.fixOf, '5001-qux');
  // Exit of the first investigation (any outcome) must not clobber a later record.
  S.clearExpectedFixParent(fixSlug, '5001-qux');
  // Later, unrelated row reusing the slug, minted before any new record: no stale parent.
  const stale = S.stampFixOfOnRow({ slug: fixSlug, isFixPlan: true }, { fixOf: null });
  assert.equal(stale.fixOf, undefined);
  S.recordExpectedFixParent(fixSlug, '6002-qux'); // second investigation, different parent
  const second = S.stampFixOfOnRow({ slug: fixSlug, isFixPlan: true }, { fixOf: null });
  assert.equal(second.fixOf, '6002-qux');
  // Exit-only path: record with no mint is dropped on exit.
  S.recordExpectedFixParent('99-fix-zed', '7003-zed');
  S.clearExpectedFixParent('99-fix-zed', '7003-zed');
  assert.equal(S.stampFixOfOnRow({ slug: '99-fix-zed', isFixPlan: true }, {}).fixOf, undefined);
});
