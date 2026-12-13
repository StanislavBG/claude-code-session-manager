/**
 * PRD 5638 — resolvePrdsDirs includes Epic PRD dirs of open-tab projects
 * (queueStore.openTabCwds, the bounded source stateCwds uses).
 */
'use strict';

import { test, expect, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolvePrdsDirs, resolveEpicPrdWriteDir } = require('../../prd/prdLocations.cjs');

const tmp = [];
afterEach(() => { while (tmp.length) fs.rmSync(tmp.pop(), { recursive: true, force: true }); });
const mk = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); tmp.push(d); return d; };

test('open-tab project with no transcripts has its Epic PRD dir resolved; marker-less outside-HOME tab is refused', () => {
  const home = mk('sm5638-home-');
  const projectsDir = mk('sm5638-projects-'); // empty: no transcripts anywhere
  const project = path.join(home, 'Projects', 'tabonly');
  const epicDir = resolveEpicPrdWriteDir(project, 'ep1');
  fs.mkdirSync(epicDir, { recursive: true });
  fs.writeFileSync(path.join(epicDir, 'slug.md'), '# PRD\n');

  // Outside HOME with no marker (.git / ops root — the ops root itself IS a
  // marker, so this dir holds neither): isProjectRoot must refuse it.
  const outside = mk('sm5638-outside-');

  const tabsFile = path.join(home, '.claude', 'session-manager', 'tabs.json');
  fs.mkdirSync(path.dirname(tabsFile), { recursive: true });
  fs.writeFileSync(tabsFile, JSON.stringify({ tabs: [{ cwd: project }, { cwd: outside }] }));

  const dirs = resolvePrdsDirs(90, { projectsDir, tabsFile, home });
  expect(dirs).toContain(epicDir);
  expect(dirs.some((d) => d.startsWith(outside + path.sep))).toBe(false);
  expect(require('../queueStore.cjs').openTabCwds({ tabsFile, home })).toEqual([project]);
});
