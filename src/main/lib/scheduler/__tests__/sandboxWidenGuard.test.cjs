'use strict';

const assert = require('node:assert/strict');
const { sandboxEnvironmentPaths, describeSandboxWiden, SANDBOX_WIDEN_MESSAGE } = require('../sandboxWidenGuard.cjs');

describe('sandboxEnvironmentPaths', () => {
  it('matches root, nested and session-manager environment paths, in order, de-duplicated', () => {
    const input = [
      'src/a.ts',
      '.claude/environments/headless-default.json',
      'sub/.claude/environments/x.json',
      '.claude/session-manager/environments/y.json',
      '.claude/environments/headless-default.json',
      'win\\.claude\\environments\\z.json',
    ];
    assert.deepEqual(sandboxEnvironmentPaths(input), [
      '.claude/environments/headless-default.json',
      'sub/.claude/environments/x.json',
      '.claude/session-manager/environments/y.json',
      'win\\.claude\\environments\\z.json',
    ]);
  });

  it('returns [] for non-array input', () => {
    assert.deepEqual(sandboxEnvironmentPaths(undefined), []);
    assert.deepEqual(sandboxEnvironmentPaths('.claude/environments/a.json'), []);
  });

  it('ignores non-environment paths', () => {
    assert.deepEqual(sandboxEnvironmentPaths([
      '.claude/settings.json',
      'docs/.claude-environments.md',
      'src/environments/x.json',
      '.claude/environmentsX/a.json',
      '.claude/environments',
    ]), []);
  });
});

describe('describeSandboxWiden', () => {
  it('names every path and the message', () => {
    assert.equal(
      describeSandboxWiden(['.claude/environments/a.json', 'b/.claude/environments/c.json']),
      `fix plan changes sandbox environment .claude/environments/a.json, b/.claude/environments/c.json — not landed; ${SANDBOX_WIDEN_MESSAGE}`,
    );
    assert.match(SANDBOX_WIDEN_MESSAGE, /auto-fix may not create or widen a job sandbox environment/);
  });
});
