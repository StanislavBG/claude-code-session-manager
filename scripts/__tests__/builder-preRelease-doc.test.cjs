/**
 * builder-preRelease-doc.test.cjs — doc drift check: build-target.json declares preRelease
 * (each an existing npm script), the builder skill runs it before step 3's gates, and
 * conventions.md documents the FreeFall re-pin.
 * Run: timeout 120 npx vitest run scripts/__tests__/builder-preRelease-doc.test.cjs
 */

'use strict';

import { test, expect } from 'vitest';
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

test('build-target.json preRelease names existing package.json scripts', () => {
  const target = JSON.parse(read('session-manager-operations/architecture/build-target.json'));
  expect(target.preRelease).toEqual(['freefall:bump']);
  const scripts = JSON.parse(read('package.json')).scripts;
  for (const name of target.preRelease) expect(scripts[name]).toBeTruthy();
});

test('SKILL.md runs preRelease before the step 3 gate sentence', () => {
  const skill = read('plugins/session-manager-dev/skills/builder/SKILL.md');
  const pre = skill.indexOf('preRelease');
  const run = skill.indexOf('timeout 120 npm run');
  const gate = skill.indexOf('npm run <gate>');
  expect(pre).toBeGreaterThan(-1);
  expect(run).toBeGreaterThan(-1);
  expect(gate).toBeGreaterThan(-1);
  expect(pre).toBeLessThan(gate);
  expect(run).toBeLessThan(gate);
});

test('conventions.md documents preRelease and HOLD', () => {
  const conv = read('session-manager-operations/architecture/conventions.md');
  expect(conv).toContain('preRelease');
  expect(conv).toContain('HOLD');
});
