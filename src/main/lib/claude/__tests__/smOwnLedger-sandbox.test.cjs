/**
 * smOwnLedger-sandbox.test.cjs — RULE-17 (Self 2026-12-07): a unit run never writes
 * session-manager's live Tasks ledger. The vitest setup pins SM_OWN_LEDGER_CWD to a
 * temp dir, so every ledgered runClaudeP / supervisor probe row in a test lands there.
 *
 * Run: npx vitest run src/main/lib/claude/__tests__/smOwnLedger-sandbox.test.cjs
 */
'use strict';

import { test, expect } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const own = require('../smOwnLedger.cjs');

test('the own ledger resolves inside the temp dir during tests', () => {
  own._resetForTests();
  const got = own.smOwnLedgerCwd();
  expect(typeof got).toBe('string');
  const tmp = fs.realpathSync(os.tmpdir());
  const rel = path.relative(tmp, fs.realpathSync(got));
  expect(rel.startsWith('..') || path.isAbsolute(rel)).toBe(false);
});
