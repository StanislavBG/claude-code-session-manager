'use strict';

/**
 * vitest globalSetup — one throwaway sandbox per run. Publishes SM_SCHEDULER_HOME,
 * SM_WORKTREE_ROOT, SM_ADMIN_TOKEN_PATH, SM_CLAUDE_VERSION, SM_MEMINFO_PATH, HOME,
 * SM_SANDBOX_DIR, CLAUDE_CONFIG_DIR and SM_OWN_LEDGER_CWD via provide()
 * (workers read them with inject() in tests/setup/schedulerSandbox.cjs) AND
 * process.env (inherited by forked workers and any child they spawn).
 * Teardown removes the sandbox.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let sandbox = null;

module.exports = function setup({ provide }) {
  // realpath: os.tmpdir() may be a symlink; the guard compares resolved paths.
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-vitest-sandbox-')));
  const home = path.join(sandbox, 'home');
  // Same shape as the default (<HOME>/.claude/session-manager) so config.cjs's home-rooted
  // allowed-roots boundary covers it exactly as it does in production.
  const schedulerHome = path.join(home, '.claude', 'session-manager');
  const worktreeRoot = path.join(sandbox, 'worktrees');
  const claudeConfigDir = path.join(sandbox, 'claude-config');
  // RULE-17 own ledger (lib/claude/smOwnLedger.cjs): without this pin a ledgered runClaudeP
  // in any test resolves the app package root — a worktree whose ops root is the LIVE one.
  const ownLedger = path.join(sandbox, 'own-ledger');
  for (const d of [home, schedulerHome, worktreeRoot, claudeConfigDir, ownLedger]) fs.mkdirSync(d, { recursive: true });

  // Fixed memory reading so tickQueue's memory/swap gates never depend on the host.
  const meminfo = path.join(sandbox, 'meminfo');
  fs.writeFileSync(meminfo, 'MemAvailable:   67108864 kB\nSwapTotal:             0 kB\nSwapFree:              0 kB\n');

  const env = {
    SM_MEMINFO_PATH: meminfo,
    SM_SCHEDULER_HOME: schedulerHome,
    SM_WORKTREE_ROOT: worktreeRoot,
    SM_ADMIN_TOKEN_PATH: path.join(schedulerHome, 'admin-api.test.json'),
    SM_CLAUDE_VERSION: '0.0.0-vitest',
    HOME: home,
    SM_SANDBOX_DIR: sandbox,
    CLAUDE_CONFIG_DIR: claudeConfigDir,
    SM_OWN_LEDGER_CWD: ownLedger,
  };
  provide('schedulerSandbox', env);
  Object.assign(process.env, env);

  return function teardown() {
    // A child process may still be writing here: retry instead of failing with ENOTEMPTY.
    if (sandbox) fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    sandbox = null;
  };
};
