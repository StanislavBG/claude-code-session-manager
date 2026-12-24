'use strict';

/**
 * procFixtures.cjs — temp process trees for the test-quality tests. Everything
 * is written under a caller-supplied temp dir, never into the repo.
 */

const fs = require('node:fs');
const path = require('node:path');

/** A node script that starts a long-lived grandchild, records both pids, then hangs. */
function writeHangingScript(dir) {
  const script = path.join(dir, 'hang.cjs');
  const pidDir = path.join(dir, 'pids');
  fs.mkdirSync(pidDir, { recursive: true });
  fs.writeFileSync(
    script,
    [
      "const fs = require('node:fs');",
      "const { spawn } = require('node:child_process');",
      "const kid = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
      `const file = ${JSON.stringify(pidDir)} + '/' + process.pid;`,
      "fs.writeFileSync(file + '.tmp', JSON.stringify([process.pid, kid.pid]));",
      "fs.renameSync(file + '.tmp', file + '.json');",
      'setInterval(() => {}, 1000);',
      '',
    ].join('\n'),
  );
  return { script, pidDir };
}

/** Put a fake `npx` running `script` in a new bin dir; returns a PATH that finds it first. */
function pathWithFakeNpx(dir, script) {
  const bin = fs.mkdtempSync(path.join(dir, 'bin-'));
  fs.writeFileSync(path.join(bin, 'npx'), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  return `${bin}${path.delimiter}${process.env.PATH}`;
}

/** Every pid recorded so far, two per hanging script. */
function recordedPids(pidDir) {
  return fs
    .readdirSync(pidDir)
    .filter((f) => f.endsWith('.json'))
    .flatMap((f) => JSON.parse(fs.readFileSync(path.join(pidDir, f), 'utf8')));
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    // A killed orphan that init has not reaped yet still answers signal 0.
    return !/^\d+ \(.*\) [ZX]/s.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return process.platform !== 'linux';
  }
}

async function waitFor(check, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return check();
}

/** The pids still running after a short grace period for signal delivery. */
async function survivorsOf(pids) {
  await waitFor(() => !pids.some(isRunning), 3000);
  return pids.filter(isRunning);
}

function killAll(pidDir) {
  for (const pid of recordedPids(pidDir)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

module.exports = { writeHangingScript, pathWithFakeNpx, recordedPids, waitFor, survivorsOf, killAll };
