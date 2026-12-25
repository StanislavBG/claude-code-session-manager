'use strict';

/**
 * writeClaudeStub — the single writer of executable `claude` stubs for tests.
 * The stub lives inside the per-run sandbox (never the shared tmpdir) and, when
 * it runs git, refuses unless process.cwd() is under `allowCommitUnder` — a stub
 * once `git add -A && git commit`ed the REAL repo it was spawned in.
 *
 *   writeClaudeStub({ body, allowCommitUnder })
 *     body            JS run by the stub (CommonJS). Default: emit a stream-json
 *                     success result and exit 0. Inside `body`, use `runGit(args)`
 *                     for git — it enforces the allowCommitUnder guard. Use
 *                     `readPrompt()` for the prompt: the argv value after `-p`
 *                     when present and not a flag, else all of stdin ('' on error).
 *                     `readStubCalls(file)` is there too (see below).
 *     allowCommitUnder  absolute dir; omitted → the stub may not run git at all.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_BODY = `
process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'ok' }) + '\\n');
process.exit(0);
`;

const written = new Set();

function stubDir() {
  const base = process.env.SM_SANDBOX_DIR || os.tmpdir();
  const dir = path.join(base, 'claude-stubs');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * A stub `claude` stands in for a real install, which always has a `dev-lead`
 * persona: a PRD job with no agentType resolves as 'dev-lead', and a persona
 * that does not resolve is refused before spawn (agentModelResolve.cjs's
 * persona_missing). Seeds a minimal one under the current HOME when absent;
 * a test's own dev-lead file is never overwritten.
 */
function seedDefaultDevLeadPersona() {
  const home = process.env.HOME;
  if (!home) return;
  const file = path.join(home, '.claude', 'agents', 'dev-lead.md');
  if (fs.existsSync(file)) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '---\nname: dev-lead\nmodel: sonnet\n---\n', 'utf8');
  } catch { /* a read-only HOME leaves the job to be refused, as in production */ }
}

/**
 * The calls a stub has logged to a JSONL file; no file is no calls. A last line
 * with no newline is still being written, so it is skipped; any other broken line
 * throws. Copied as source into every stub, so it may use nothing outside itself.
 */
function readStubCalls(file) {
  const nodeFs = require('node:fs');
  if (!nodeFs.existsSync(file)) return [];
  const lines = nodeFs.readFileSync(file, 'utf8').split('\n');
  lines.pop(); // '' after a finished line, else the unfinished one
  return lines.filter(Boolean).map((l) => JSON.parse(l));
}

function writeClaudeStub({ body = DEFAULT_BODY, allowCommitUnder, seedPersona = true } = {}) {
  if (seedPersona) seedDefaultDevLeadPersona();
  const stubPath = path.join(stubDir(), `stub-${process.pid}-${Math.floor(Math.random() * 1e9)}.cjs`);
  const allow = allowCommitUnder ? path.resolve(allowCommitUnder) : null;
  const prelude = `
const __cp = require('node:child_process');
const __path = require('node:path');
const __allow = ${JSON.stringify(allow)};
const __fs = require('node:fs');
function readPrompt() {
  const i = process.argv.indexOf('-p');
  const v = i >= 0 ? process.argv[i + 1] : undefined;
  if (typeof v === 'string' && !v.startsWith('-')) return v;
  try { return __fs.readFileSync(0, 'utf8'); } catch { return ''; }
}
${readStubCalls}
function runGit(args, opts) {
  const cwd = __path.resolve(process.cwd());
  const rel = __allow ? __path.relative(__allow, cwd) : null;
  if (rel === null || rel.startsWith('..') || __path.isAbsolute(rel)) {
    process.stderr.write('claudeStub: refusing git in ' + cwd + ' (allowCommitUnder=' + __allow + ')\\n');
    process.exit(97);
  }
  return __cp.execFileSync('git', args, Object.assign({ cwd, encoding: 'utf8' }, opts));
}
`;
  fs.writeFileSync(stubPath, `#!${process.execPath}\n${prelude}\n${body}\n`, { mode: 0o755 });
  written.add(stubPath);
  return stubPath;
}

function reapClaudeStubs() {
  for (const p of written) {
    try { fs.rmSync(p, { force: true }); } catch { /* best effort */ }
  }
  written.clear();
}

module.exports = { writeClaudeStub, readStubCalls, reapClaudeStubs };
