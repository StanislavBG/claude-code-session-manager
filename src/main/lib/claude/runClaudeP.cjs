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
const fs = require('node:fs');
const path = require('node:path');
const { resolveClaudeBin, claudeSpawnTarget } = require('./claudeBin.cjs');
const { headlessPermissionArgs, ensureCliCapsProbed } = require('./claudeCliCaps.cjs');
const { buildJobSandboxSettings } = require('./jobSandboxPolicy.cjs');
const { killTree, detachedSpawnOpts } = require('../process/killTree.cjs');
const { feedChildStdin } = require('../process/childStdin.cjs');
const crypto = require('node:crypto');
const { withProcRole, assertNoCredentials, cleanChildEnv, pathWithUserBins } = require('../process/cleanEnv.cjs');

const MAX_OUT_BYTES = 8 * 1024 * 1024;

let ledgerWarned = false;
function warnLedgerOnce(e) {
  if (ledgerWarned) return;
  ledgerWarned = true;
  console.warn('[runClaudeP] Tasks ledger write failed (further failures silenced):', e && e.message);
}
let unresolvedWarned = false;
function warnUnresolvedOnce() {
  if (unresolvedWarned) return;
  unresolvedWarned = true;
  console.warn('[runClaudeP] Session Manager own ledger unresolved; internal call rows skipped (further skips silenced)');
}

function endStatusOf(res) {
  if (res.error === 'timeout') return 'timeout';
  if (res.spawnFailed) return 'spawn_failed';
  return res.ok ? 'ok' : 'error';
}

/**
 * Spawn `claude -p`, capture stdout. Resolves {ok, out, error} — never throws.
 *
 * Options:
 * - tools: default '' → `--tools=` (one turn, no tools; RULE-17). A string
 *   wins (`--tools=Read`). `null` omits the flag — documented opt-out used only
 *   by modelCatalog's slash-command probes.
 * - ledger: { cwd, step } → RULE-17: the row counts under Session Manager (the
 *   code making the call), never the served project. cwd = the SERVED project
 *   (may be null). Rows go to smOwnLedgerCwd() with caller
 *   { pipeline: 'session-manager', step, runId: servedRunId(cwd) }; the served
 *   project's own ledger never receives one. One start row before spawn,
 *   exactly one end row from the settled result. Runs with
 *   `--output-format json`, unwraps `result` into `out`, and records
 *   total_cost_usd as costUsd + usage. Skipped (warn-once, 'own ledger
 *   unresolved') when smOwnLedgerCwd() is null.
 *   Ledger failures are warned once per process and never change the result.
 * - env: 'clean' → cleanChildEnv({ PATH: pathWithUserBins() }) + SM_KG_INTERNAL=1
 *   instead of inheriting process.env.
 * - denyRead: absolute folders the run may not read → Read/Grep/Glob deny rules in
 *   --settings, beside the credential rules. A list that is not all absolute paths
 *   resolves ok:false: a folder is never silently left readable.
 * - signal: optional AbortSignal. With one, the child leads its own process group and
 *   an abort (or the timeout) kills the whole group; an abort resolves
 *   { ok: false, error: 'cancelled', cancelled: true }. Without one the spawn is unchanged.
 * - deps.taskLedger: test seam (default ../tasks/taskLedger.cjs).
 * - deps.smOwnLedgerCwd: test seam () => string|null (default ./smOwnLedger.cjs).
 */
async function runClaudeP(prompt, { model = 'sonnet', timeoutMs = 180_000, systemPrompt = null, tools = '', ledger = null, env = null, cwd = null, jsonSchema = null, denyRead = null, signal = null, deps = {} } = {}) {
  if (denyRead != null && !(Array.isArray(denyRead) && denyRead.every((p) => typeof p === 'string' && path.isAbsolute(p)))) {
    return { ok: false, error: 'denyRead must be a list of absolute folders' };
  }
  if (cwd != null) {
    let okDir = false;
    try { okDir = typeof cwd === 'string' && path.isAbsolute(cwd) && fs.statSync(cwd).isDirectory(); } catch { okDir = false; }
    if (!okDir) return { ok: false, error: `cwd must be an existing absolute directory: ${String(cwd)}` };
  }
  await ensureCliCapsProbed();
  if (signal?.aborted) return { ok: false, error: 'cancelled', cancelled: true };
  let ledgerCwd = null;
  let ownMod = null;
  if (ledger) {
    ownMod = require('./smOwnLedger.cjs');
    const own = deps.smOwnLedgerCwd || ownMod.smOwnLedgerCwd;
    try { ledgerCwd = own() || null; } catch { ledgerCwd = null; }
    if (!ledgerCwd) warnUnresolvedOnce();
  }
  const hasSchema = jsonSchema != null;
  const json = !!ledgerCwd || hasSchema;
  let taskLedger = null;
  let taskId = null;
  let startedAt = null;
  if (ledgerCwd) {
    try {
      taskLedger = deps.taskLedger || require('../tasks/taskLedger.cjs');
      taskId = crypto.randomUUID();
      startedAt = new Date().toISOString();
      const row = await taskLedger.appendTaskStart(ledgerCwd, {
        taskId, startedAt, model, prompt,
        caller: { pipeline: 'session-manager', step: String(ledger.step || ''), runId: ownMod.servedRunId(ledger.cwd) },
      });
      if (!row) taskLedger = null;
    } catch (e) { warnLedgerOnce(e); taskLedger = null; }
  }
  const res = await spawnOnce(prompt, { model, timeoutMs, systemPrompt, tools, json, env, cwd, jsonSchema: hasSchema ? jsonSchema : null, denyRead, signal });
  if (hasSchema) res.structured = null;
  if (json && typeof res.out === 'string') {
    try {
      const parsed = JSON.parse(res.out);
      if (parsed && typeof parsed === 'object') {
        res.costUsd = typeof parsed.total_cost_usd === 'number' ? parsed.total_cost_usd : null;
        res.usage = parsed.usage ?? null;
        const so = parsed.structured_output;
        if (hasSchema) res.structured = so && typeof so === 'object' && !Array.isArray(so) ? so : null;
        res.out = typeof parsed.result === 'string' ? parsed.result : '';
      }
    } catch { /* leave raw */ }
  }
  if (taskLedger) {
    try {
      await taskLedger.appendTaskEnd(ledgerCwd, {
        taskId, startedAt, endedAt: new Date().toISOString(), status: endStatusOf(res),
        costUsd: res.costUsd ?? null, usage: res.usage ?? null,
        output: res.out || '', stderrTail: (res.err || '').slice(-4000),
      });
    } catch (e) { warnLedgerOnce(e); }
  }
  const { costUsd, usage, spawnFailed, structured, ...pub } = res;
  void spawnFailed;
  const extra = hasSchema ? { structured: structured ?? null } : {};
  return json ? { ...pub, costUsd: costUsd ?? null, usage: usage ?? null, ...extra } : { ...pub, ...extra };
}

function spawnOnce(prompt, { model, timeoutMs, systemPrompt, tools, json, env, cwd, jsonSchema, denyRead, signal }) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve({ ok: false, error: 'cancelled', cancelled: true }); return; }
    let bin;
    try { bin = resolveClaudeBin(); } catch (e) { resolve({ ok: false, error: `claude not found: ${e?.message}`, spawnFailed: true }); return; }
    // No spawn cwd is set, so the child inherits process.cwd() — the sandbox roots there.
    const sandboxDir = cwd || process.cwd();
    const sandbox = buildJobSandboxSettings({ agentType: 'aux', worktreeDir: sandboxDir, projectRoot: sandboxDir, homeDir: os.homedir(), tmpDir: os.tmpdir(), denyRead, deps: { available: false, missing: [] } });
    const args = [
      '-p',
      '--model', model,
      ...sandbox.argv,
      ...headlessPermissionArgs(),
      ...(typeof tools === 'string' ? [`--tools=${jsonSchema && tools && !tools.split(',').map((t) => t.trim()).includes('StructuredOutput') ? `${tools},StructuredOutput` : tools}`] : []),
      '--strict-mcp-config',
      '--output-format', json ? 'json' : 'text',
    ];
    if (systemPrompt) args.push('--append-system-prompt', systemPrompt);
    if (jsonSchema) args.push('--json-schema', JSON.stringify(jsonSchema));
    const target = claudeSpawnTarget('aux', 'runclaudep', bin);
    const baseEnv = env === 'clean' ? cleanChildEnv({ PATH: pathWithUserBins() }) : process.env;
    const childEnv = withProcRole({ ...baseEnv, SM_KG_INTERNAL: '1' }, 'aux');
    assertNoCredentials(childEnv, { site: 'runClaudeP' }); // named exception: CREDENTIAL_EXCEPTIONS
    let settled = false;
    let child;
    const kill = () => {
      if (signal) killTree(child.pid, 'SIGKILL');
      else { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
    };
    const onAbort = () => { kill(); done({ ok: false, error: 'cancelled', cancelled: true, out, err }); };
    const done = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(r);
    };
    let out = '';
    let err = '';
    let timer = null;
    try {
      child = spawn(target.command, args, { env: childEnv, ...(cwd ? { cwd } : {}), ...(signal ? detachedSpawnOpts() : {}), stdio: ['pipe', 'pipe', 'pipe'], ...(target.argv0 ? { argv0: target.argv0 } : {}) });
    } catch (e) { done({ ok: false, error: e?.message || 'spawn error', spawnFailed: true }); return; }
    signal?.addEventListener('abort', onAbort, { once: true });
    feedChildStdin(child, prompt);
    let killedForSize = false;
    timer = setTimeout(() => { kill(); done({ ok: false, error: 'timeout', out, err }); }, timeoutMs);
    child.stdout.on('data', (d) => {
      if (out.length > MAX_OUT_BYTES) {
        if (!killedForSize) { killedForSize = true; kill(); }
        return;
      }
      out += d;
    });
    child.stderr.on('data', (d) => { if (err.length < MAX_OUT_BYTES) err += d; });
    child.on('error', (e) => { done({ ok: false, error: e?.message || 'spawn error', spawnFailed: true }); });
    child.on('close', (code) => { done({ ok: code === 0, code, out, err }); });
  });
}

module.exports = { runClaudeP };
