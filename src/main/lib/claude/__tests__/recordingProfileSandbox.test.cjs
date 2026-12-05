'use strict';
// Run: timeout 120 npx vitest run src/main/lib/claude/__tests__/recordingProfileSandbox.test.cjs
const assert = require('node:assert/strict');
const { SANDBOX_SECRET_PATHS } = require('../jobSandboxPolicy.cjs');

describe('recording-browser profile', () => {
  it('is a sandbox secret path, so job Read/Edit rules and the OS sandbox deny it', () => {
    assert.ok(SANDBOX_SECRET_PATHS.includes('.claude/session-manager/recording-browser'));
  });
});
