'use strict';

import { test } from 'vitest';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { refresh } = require('../projectBrief.cjs');

test('refresh passes ledger { cwd: realCwd, step: project-brief } to runClaudeP and releases its slot', async () => {
  const cwd = fs.mkdtempSync(path.join(os.homedir(), '.sm-test-project-brief-'));
  try {
    const calls = []; const released = [];
    const deps = {
      sessionSlots: { acquire: () => 'tok', release: (t) => released.push(t) },
      runClaudeP: async (prompt, opts) => { calls.push(opts); return { ok: false, error: 'stub' }; },
    };
    const r = await refresh({ cwd }, deps);
    assert.equal(r.ok, false);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].ledger, { cwd: fs.realpathSync(cwd), step: 'project-brief' });
    assert.deepEqual(released, ['tok']);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('refresh with no free slot never calls runClaudeP', async () => {
  const cwd = fs.mkdtempSync(path.join(os.homedir(), '.sm-test-project-brief-'));
  try {
    const calls = [];
    const r = await refresh({ cwd }, {
      sessionSlots: { acquire: () => null, release: () => {} },
      runClaudeP: async (p, o) => { calls.push(o); return { ok: false }; },
    });
    assert.deepEqual(r, { ok: false, error: 'no session slot free — try again shortly' });
    assert.equal(calls.length, 0);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
