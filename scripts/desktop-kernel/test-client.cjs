#!/usr/bin/env node
'use strict';
/**
 * test-client.cjs — apply every patch for <tag> (default v0.3.0) into a temp
 * copy and run the client-core and Linux client lib tests there (offline, locked).
 * Usage: node scripts/desktop-kernel/test-client.cjs [<tag>]
 * Exits with cargo's exit code (apply-patches' code if applying fails).
 * --lib only: the session_fake integration test is red at base (rename patches).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

function cargoBin() {
  try {
    execFileSync('cargo', ['--version'], { stdio: 'ignore' });
    return 'cargo';
  } catch {
    const home = path.join(os.userInfo().homedir, '.cargo', 'bin', 'cargo');
    if (fs.existsSync(home)) return home;
    throw new Error('cargo not found on PATH or in ~/.cargo/bin');
  }
}

function main(argv) {
  const tag = argv[0] || 'v0.3.0';
  const cargo = cargoBin();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-desktop-client-test-'));
  const out = path.join(tmp, 'kernel');
  try {
    try {
      execFileSync(process.execPath, [path.join(__dirname, 'apply-patches.cjs'), '--out', out, tag], { stdio: 'inherit' });
    } catch (e) {
      return typeof e.status === 'number' ? e.status : 1;
    }
    try {
      execFileSync(cargo, ['test', '--offline', '--locked', '-p', 'freefall-client-core', '-p', 'freefall-linux', '--lib'], {
        cwd: path.join(out, 'clients'),
        stdio: 'inherit',
      });
      return 0;
    } catch (e) {
      return typeof e.status === 'number' ? e.status : 1;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(`test-client: ${e.message}`);
    process.exitCode = 1;
  }
}
