'use strict';

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
const { clearMainModuleCache } = require('./_helpers/schedulerHarness.cjs');

/**
 * reconcilePass (scheduler.cjs) drops a row whose PRD it cannot see. Only
 * pending/running/quarantined rows were kept and only completed/failed/skipped
 * rows went to the history check — every other status (needs_review,
 * investigating, …) fell through to a silent `continue`. A PRD is "not
 * visible" whenever its project is missing from candidatePrdsDirs() (e.g. a
 * project open in a tab but with no Claude transcript yet — every e2e
 * sandbox), so a parked needs_review row vanished on the first
 * schedule:state fetch (CI run 49175355656, scheduler-needs-review.spec.ts).
 * "I can't see the PRD" is not "the user deleted it": non-terminal rows stay.
 */
describe('reconcile keeps a parked row whose PRD is not visible', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  let tmpHome;
  let originalHome;
  let reconcile;

  beforeAll(() => {
    clearMainModuleCache();
    originalHome = process.env.HOME;
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-reconcile-keeps-parked-'));
    process.env.HOME = tmpHome;
    ({ reconcile } = require('../scheduler.cjs'));
  });

  afterAll(() => {
    process.env.HOME = originalHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  for (const status of ['needs_review', 'investigating']) {
    test(`a ${status} row survives when its PRD source is not visible`, async () => {
      const projectCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-reconcile-keeps-parked-project-'));
      const slug = `keeps-parked-${status}-${process.pid}`;
      const state = { jobs: [{ slug, title: 'x', cwd: projectCwd, status, verifierVerdict: 'transcript_errors' }] };
      await reconcile(state);
      const row = state.jobs.find((j) => j.slug === slug);
      expect(row?.status).toBe(status);
      expect(row?.verifierVerdict).toBe('transcript_errors');
    });
  }
});
