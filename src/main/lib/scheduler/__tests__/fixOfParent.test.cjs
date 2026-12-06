/** fixOf: a fix plan records its parent slug; guard + heal use it before the number mapping. */
'use strict';
import { test } from 'vitest';
const assert = require('node:assert/strict');
const { isAlreadySatisfiedOnMain } = require('../reaperHelpers.cjs');
const { healTargetForFix } = require('../../../scheduler.cjs');

test('parallelGroup-99 parent: 099-fix-<base> with fixOf is found by guard and heal', () => {
  const parent = { slug: '5422-foo', status: 'needs_review', parallelGroup: 99 };
  const fix = { slug: '099-fix-foo', status: 'pending', fixOf: '5422-foo' };
  const jobs = [parent, fix];
  assert.equal(isAlreadySatisfiedOnMain(['abcdef1234'], { slug: '5422-foo', jobs }), null);
  assert.equal(healTargetForFix('099-fix-foo', jobs), parent);
});

test('legacy row without fixOf: number mapping still works', () => {
  const parent = { slug: '5384-foo', status: 'needs_review' };
  const fix = { slug: '5384-fix-foo', status: 'pending' };
  const jobs = [parent, fix];
  assert.equal(isAlreadySatisfiedOnMain(['abcdef1234'], { slug: '5384-foo', jobs }), null);
  assert.equal(healTargetForFix('5384-fix-foo', jobs), parent);
});
