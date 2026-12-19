/**
 * Where the Bilko checkout lives by default: beside the MAIN checkout of this
 * repo (~/Projects/Bilko next to ~/Projects/session-manager), not beside the
 * folder the build runs from — a git worktree (scheduler job, Epic) sits
 * elsewhere, so `<repo>/../Bilko` would point at nothing there.
 */

import { execFileSync } from 'node:child_process';
import { basename, dirname, resolve } from 'node:path';

export function defaultBilkoDir(repoDir) {
  try {
    const commonDir = execFileSync(
      'git',
      ['-C', repoDir, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
      { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000 },
    ).trim();
    // Only a standard `<main>/.git` common dir names the main checkout; a bare
    // repo, --separate-git-dir or submodule common dir does not, so fall through.
    if (commonDir && basename(commonDir) === '.git') return resolve(dirname(commonDir), '..', 'Bilko');
  } catch {
    // not a git checkout (or git missing) — fall through to the sibling guess
  }
  return resolve(repoDir, '..', 'Bilko');
}
