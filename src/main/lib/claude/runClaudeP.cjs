'use strict';

/**
 * runClaudeP.cjs — shared cost-gated `claude -p` spawn/capture helper.
 *
 * Extracted from memoryAggregate.cjs's runClaude (PRD 356) so every
 * cost-gated synthesis caller (Memory Clusters, the Project Brief) shares one
 * spawn/timeout/output-cap implementation instead of forking it per feature.
 *
 * Pattern: the prompt is written to stdin (never argv — Linux caps one
 * argument at 128 KB, E2BIG) and stdin is closed right after the write, never
 * left open (`claude -p` blocks forever waiting on an open pipe), model pinned explicitly by the caller, hard
 * timeout that resolves {ok:false} rather than hanging, SM_KG_INTERNAL=1 so
 * the prompt-logging hook skips these internal calls, and an output-size cap
 * so a runaway response can't grow `out` unbounded.
 */

const { spawn } = require('node:child_process');
const os = require('node:os');
const { resolveClaudeBin, claudeSpawnTarget } = require('./claudeBin.cjs');
const { headlessPermissionArgs, ensureCliCapsProbed } = require('./claudeCliCaps.cjs');
const { buildJobSandboxSettings } = require('./jobSandboxPolicy.cjs');
const { feedChildStdin } = require('../process/childStdin.cjs');
const { withProcRole, assertNoCredentials } = require('../process/cleanEnv.cjs');

const MAX_OUT_BYTES = 8 * 1024 * 1024;

/** Spawn `claude -p`, capture stdout. Resolves {ok, out, error} — never throws. */
async function runClaudeP(prompt, { model = 'sonnet', timeoutMs = 180_000, systemPrompt = null, tools = undefined } = {}) {
  await ensureCliCapsProbed();
  return new Promise((resolve) => {
    let bin;
    try { bin = resolveClaudeBin(); } catch (e) { resolve({ ok: false, error: `claude not found: ${e?.message}` }); return; }
    // No spawn cwd is set, so the child inherits process.cwd() — the sandbox roots there.
    const sandboxDir = process.cwd();
    const sandbox = buildJobSandboxSettings({ agentType: 'aux', worktreeDir: sandboxDir, projectRoot: sandboxDir, homeDir: os.homedir(), tmpDir: os.tmpdir(), deps: { available: false, missing: [] } });
    const args = [
      '-p',
      '--model', model,
      ...sandbox.argv,
      ...headlessPermissionArgs(),
      ...(typeof tools === 'string' ? [`--tools=${tools}`] : []),
      '--strict-mcp-config',
      '--output-format', 'text',
    ];
    if (systemPrompt) args.push('--append-system-prompt', systemPrompt);
    const target = claudeSpawnTarget('aux', 'runclaudep', bin);
    const childEnv = withProcRole({ ...process.env, SM_KG_INTERNAL: '1' }, 'aux');
    assertNoCredentials(childEnv, { site: 'runClaudeP' }); // named exception: CREDENTIAL_EXCEPTIONS
    const child = spawn(target.command, args, { env: childEnv, stdio: ['pipe', 'pipe', 'pipe'], ...(target.argv0 ? { argv0: target.argv0 } : {}) });
    feedChildStdin(child, prompt);
    let out = '';
    let err = '';
    let killedForSize = false;
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* */ } resolve({ ok: false, error: 'timeout', out }); }, timeoutMs);
    child.stdout.on('data', (d) => {
      if (out.length > MAX_OUT_BYTES) {
        if (!killedForSize) { killedForSize = true; try { child.kill('SIGKILL'); } catch { /* */ } }
        return;
      }
      out += d;
    });
    child.stderr.on('data', (d) => { if (err.length < MAX_OUT_BYTES) err += d; });
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, error: e?.message || 'spawn error' }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, code, out, err }); });
  });
}

module.exports = { runClaudeP };
