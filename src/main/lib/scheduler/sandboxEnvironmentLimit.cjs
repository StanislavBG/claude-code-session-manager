'use strict';

/**
 * Classifier: did the OS job sandbox itself refuse something the job
 * tried? Such a failure is an environment limit, not a code defect — an
 * auto-fix investigation runs in the same sandbox and hits the same wall
 * (Self 1313 -> 1313-fix). Deliberately narrow: each pattern needs the
 * sandbox-specific symptom AND its object on one line, so an ordinary EACCES
 * in user code or the bare word "sandbox" never matches.
 *
 * sandboxLimitFromLog reads the run's log file; every other function is pure.
 */

const nodePath = require('node:path');
const { readTail } = require('../util/fileTail.cjs');

const PATTERNS = [
  ['claude-dir-write', /^(?=[^\n]*(?:denied|EPERM|EACCES|read-only|not permitted|\bblocked\b|\bblocks\b))[^\n]*?(?:sandbox[^\n]{0,80}\.claude\/|\.claude\/[^\n]{0,80}sandbox)|(?:Operation not permitted|Permission denied|Errno 30|Read-only file system|read-only filesystem)[^\n]{0,160}\.claude\/|\.claude\/[^\n]{0,160}(?:Operation not permitted|Permission denied|Errno 30|Read-only file system|read-only filesystem)/im],
  ['unix-socket', /(?:Operation not permitted)[^\n]{0,80}AF_UNIX|AF_UNIX[^\n]{0,80}Operation not permitted/i],
  ['readonly-tmp', /(?:Errno 30|Read-only file system)[^\n]{0,80}\/tmp|\/tmp[^\n]{0,80}(?:Errno 30|Read-only file system)/i],
];

const MAX_BLOCK_LINES = 60;
const TRACEBACK_START = /^Traceback \(most recent call last\):/;
const ERROR_LINE = /(?:Operation not permitted|Errno 30|Read-only file system)/i;

const ENVIRONMENT_LIMIT_MESSAGE =
  'environment limit (job sandbox), not a code bug — see PRD_AUTHORING.md#job-sandbox-limits';

const LOG_TAIL_BYTES = 16384;
const DENY_LINE = /^\s*deny network-outbound (\S+):\d+ \(host is not on the allow list\)/;

/**
 * Hosts refused in the <sandbox_violations> blocks of one text, in order.
 * @param {string[]} lines
 * @returns {{ host: string, evidence: string }[]}
 */
function deniedHosts(lines) {
  const out = [];
  let inBlock = false;
  for (const line of lines) {
    if (/<sandbox_violations>/.test(line)) { inBlock = true; continue; }
    if (/<\/sandbox_violations>/.test(line)) { inBlock = false; continue; }
    const m = inBlock && DENY_LINE.exec(line);
    if (m) out.push({ host: m[1], evidence: line.trim().slice(0, 200) });
  }
  return out;
}

/**
 * Grants the sandbox refused, detected in any Bash tool_result (is_error or not):
 * a deny line inside a <sandbox_violations> block, or gh's two-line no-auth notice.
 * @param {string} text
 * @returns {null | { kind: 'network-allowlist'|'credential-denied', evidence: string }}
 */
function detectGrantLimit(text) {
  if (typeof text !== 'string' || !text) return null;
  const lines = text.split(/\r?\n/);
  const [denied] = deniedHosts(lines);
  if (denied) return { kind: 'network-allowlist', evidence: denied.evidence };
  for (let i = 0; i + 1 < lines.length; i++) {
    if (/To get started with GitHub CLI, please run: {1,2}gh auth login/.test(lines[i])
      && /^Alternatively, populate the GH_TOKEN environment variable/.test(lines[i + 1])) {
      return { kind: 'credential-denied', evidence: lines[i].slice(0, 200) };
    }
  }
  return null;
}

/**
 * Kind-aware error text for a stamped environment limit.
 * @param {string} kind @param {string} [evidence]
 */
function environmentLimitMessage(kind, evidence) {
  const ev = evidence ? ` (${String(evidence).slice(0, 200)})` : '';
  if (kind === 'network-allowlist') {
    return `environment limit: the job sandbox allow-list blocked the host${ev}; a re-run hits the same wall — run that step from the session's chat, use a scheduler-run http criterion, or have a human add the host to the project environment file under .claude/environments`;
  }
  if (kind === 'credential-denied') {
    return `environment limit: jobs never hold gh credentials${ev}; a re-run hits the same wall — use a scheduler-run gh criterion`;
  }
  return ENVIRONMENT_LIMIT_MESSAGE;
}

/** @returns {null | { kind: 'claude-dir-write'|'unix-socket'|'readonly-tmp', evidence: string }} */
function detectSandboxEnvironmentLimit(text) {
  if (typeof text !== 'string' || !text) return null;
  for (const [kind, re] of PATTERNS) {
    const m = re.exec(text);
    if (m) return { kind, evidence: m[0].slice(0, 200) };
  }
  return null;
}

const RO_PATH = /(?:Read-only file system|Errno 30)\]?:?\s*['"]?(\/[^'"\s]+)/i;
/** coreutils/bash form: path quoted BEFORE the error (`touch: cannot touch '/x': Read-only file system`). */
const RO_PATH_BEFORE = /['"]?(\/[^'"\s:]+)['"]?:\s*Read-only file system/i;

/**
 * EROFS on an absolute path outside every sandbox write root = the sandbox
 * refused the write. Without writeRoots there is no policy to judge against.
 * @param {string} line @param {unknown} writeRoots
 */
function detectOutsideWriteRoots(line, writeRoots) {
  if (!Array.isArray(writeRoots) || writeRoots.length === 0) return null;
  const m = RO_PATH.exec(line) || RO_PATH_BEFORE.exec(line);
  if (!m) return null;
  const p = nodePath.resolve(m[1]);
  const inside = writeRoots.some((r) => {
    if (typeof r !== 'string' || !r) return false;
    const root = nodePath.resolve(r);
    return p === root || p.startsWith(root.endsWith('/') ? root : root + '/');
  });
  return inside ? null : { kind: 'outside-write-roots', evidence: line.slice(0, 200) };
}

/** Plain per-line detection (single-line matches only). */
function detectPerLine(text, writeRoots) {
  if (typeof text !== 'string' || !text) return null;
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const hit = detectSandboxEnvironmentLimit(line);
    if (hit) return hit;
  }
  for (const line of lines) {
    const hit = detectOutsideWriteRoots(line, writeRoots);
    if (hit) return hit;
  }
  return null;
}

/**
 * Bash tool_result bodies only: per-line detection, then a traceback-block
 * scan. Anchor on an error line, look back to the nearest
 * "Traceback (most recent call last):" (at most MAX_BLOCK_LINES lines) and
 * classify unix-socket if AF_UNIX is in that block, readonly-tmp if /tmp is.
 * A block ends at its exception line (the first non-indented line after the
 * header), so a later unrelated line never joins it; each new header opens a
 * fresh block (chained tracebacks work). Linear: one pass tracking the block start.
 */
function detectBashBody(text, writeRoots) {
  if (typeof text !== 'string' || !text) return null;
  const lines = text.split(/\r?\n/);
  const direct = detectSandboxPatternsPerLine(lines);
  if (direct) return direct;
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (TRACEBACK_START.test(lines[i])) { start = i; continue; }
    if (start < 0 || lines[i].trim() === '' || /^\s/.test(lines[i])) continue;
    // First non-indented line after the header is the exception line: the block ends here.
    const blockStart = start;
    start = -1;
    if (!ERROR_LINE.test(lines[i]) || i - blockStart > MAX_BLOCK_LINES) continue;
    const block = lines.slice(blockStart, i + 1).join('\n');
    if (/Operation not permitted/i.test(lines[i]) && block.includes('AF_UNIX')) {
      return { kind: 'unix-socket', evidence: lines[i].slice(0, 200) };
    }
    if (/Errno 30|Read-only file system/i.test(lines[i]) && block.includes('/tmp')) {
      return { kind: 'readonly-tmp', evidence: lines[i].slice(0, 200) };
    }
  }
  for (const line of lines) {
    const hit = detectOutsideWriteRoots(line, writeRoots);
    if (hit) return hit;
  }
  return null;
}

/** @param {string[]} lines */
function detectSandboxPatternsPerLine(lines) {
  for (const line of lines) {
    const hit = detectSandboxEnvironmentLimit(line);
    if (hit) return hit;
  }
  return null;
}

/** Decoded text of a tool_result item (string or text-block content). */
function toolResultText(item) {
  if (typeof item.content === 'string') return item.content;
  if (!Array.isArray(item.content)) return '';
  return item.content.filter((b) => b && b.type === 'text').map((b) => b.text ?? '').join('');
}

/** A result event's structured output when it is a plain object, else undefined. */
function structuredOutputOf(ev) {
  const so = ev.structured_output ?? ev.structuredOutput;
  return so && typeof so === 'object' && !Array.isArray(so) ? so : undefined;
}

/** Does `host` stand in `reason` as a whole name, not as part of a longer one? */
function namesHost(reason, host) {
  const escaped = host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![a-z0-9.-])${escaped}(?![a-z0-9-]|\\.[a-z0-9])`, 'i').test(reason);
}

/**
 * The refused host the run itself blames: named in its final FAIL reason AND
 * denied in a Bash result anywhere in the log. A deny line alone may be one the
 * run worked around, so the reason decides.
 * @param {string} text whole stream-json log
 * @returns {null | { kind: 'network-allowlist', evidence: string }}
 */
function deniedHostInFailReason(text) {
  if (typeof text !== 'string' || !text) return null;
  const bashIds = new Set();
  const denied = [];
  let last = null;
  for (const line of text.split('\n')) {
    // Parse only the lines that can matter: a whole log can be large.
    if (!line.includes('"type":"result"') && !line.includes('"name":"Bash"') && !line.includes('deny network-outbound ')) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (!ev || typeof ev !== 'object') continue;
    if (ev.type === 'result') { last = ev; continue; }
    const content = ev.message && Array.isArray(ev.message.content) ? ev.message.content : [];
    for (const item of content) {
      if (!item || typeof item !== 'object') continue;
      if (ev.type === 'assistant' && item.type === 'tool_use' && item.name === 'Bash' && item.id) {
        bashIds.add(item.id);
      } else if (ev.type === 'user' && item.type === 'tool_result' && bashIds.has(item.tool_use_id)) {
        denied.push(...deniedHosts(toolResultText(item).split(/\r?\n/)));
      }
    }
  }
  if (!last || denied.length === 0) return null;
  // Lazy require: runVerify.cjs is large.
  const { scanSentinel, scanSentinelReason } = require('../../runVerify.cjs');
  const structuredOutput = structuredOutputOf(last);
  const resultEvent = { resultText: typeof last.result === 'string' ? last.result : '', ...(structuredOutput ? { structuredOutput } : {}) };
  if (scanSentinel(resultEvent, []) !== 'fail') return null;
  const reason = scanSentinelReason(resultEvent, []);
  const named = denied.find((d) => namesHost(reason, d.host));
  return named ? { kind: 'network-allowlist', evidence: named.evidence } : null;
}

/**
 * Detect a sandbox refusal in a stream-json log tail. Only text the sandbox
 * itself produced is considered: decoded Bash tool_result content, and the
 * executor's `SCHEDULER_VERDICT: FAIL <reason>` from the final result text.
 * Text a job merely read (Read tool_result) or quoted (assistant text) is ignored.
 * `opts.writeRoots` (the run's sandbox allowWrite list) enables the
 * 'outside-write-roots' kind: EROFS on an absolute path under no root.
 * @param {string} text
 * @param {{ writeRoots?: string[] }} [opts]
 * @returns {null | { kind: 'claude-dir-write'|'unix-socket'|'readonly-tmp'|'outside-write-roots'|'network-allowlist'|'credential-denied', evidence: string }}
 */
function sandboxLimitFromStreamJson(text, opts = {}) {
  const writeRoots = opts && Array.isArray(opts.writeRoots) ? opts.writeRoots : undefined;
  if (typeof text !== 'string' || !text) return null;
  const bashIds = new Set();
  let hit = null;
  /** @type {null | { kind: string, evidence: string }} */
  let grantHit = null;
  let resultText = null;
  let structuredOutput;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line[0] !== '{') continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (!ev || typeof ev !== 'object') continue;
    if (ev.type === 'result' && typeof ev.result === 'string') {
      resultText = ev.result;
      structuredOutput = structuredOutputOf(ev) ?? structuredOutput;
      continue;
    }
    const content = ev.message && Array.isArray(ev.message.content) ? ev.message.content : null;
    if (!content) continue;
    for (const item of content) {
      if (!item || typeof item !== 'object') continue;
      if (ev.type === 'assistant' && item.type === 'tool_use' && item.name === 'Bash' && item.id) {
        bashIds.add(item.id);
      } else if (ev.type === 'user' && item.type === 'tool_result' && bashIds.has(item.tool_use_id)) {
        if (hit) continue;
        const body = toolResultText(item);
        if (!grantHit) grantHit = detectGrantLimit(body);
        if (item.is_error === true) hit = detectBashBody(body, writeRoots);
      }
    }
  }
  if (hit) return hit;
  if (grantHit) return grantHit;
  if (resultText || structuredOutput) {
    // Lazy require: runVerify.cjs is large.
    const { scanSentinelReason } = require('../../runVerify.cjs');
    return detectPerLine(scanSentinelReason({ resultText, ...(structuredOutput ? { structuredOutput } : {}) }, []), writeRoots);
  }
  return null;
}

/**
 * The sandbox refusal behind a run, read from its log file. A long run can meet
 * the wall far above the tail, so a FAIL is also looked up in the whole log.
 * The substrings are matched raw: in the log the verdict stands inside a JSON
 * string; a run with a JSON schema (a validator) reports it as `schedulerVerdict`.
 * @param {string} logPath
 * @param {{ writeRoots?: string[] }} [opts]
 * @returns {ReturnType<typeof sandboxLimitFromStreamJson>}
 */
function sandboxLimitFromLog(logPath, opts = {}) {
  const tail = readTail(logPath, LOG_TAIL_BYTES);
  const failed = tail.includes('SCHEDULER_VERDICT: FAIL') || tail.includes('"schedulerVerdict":"FAIL"');
  return (failed ? deniedHostInFailReason(readTail(logPath, Infinity)) : null)
    ?? sandboxLimitFromStreamJson(tail, opts);
}

/**
 * Finalize stamp/clear decision for a job row.
 * @returns {{ environmentLimit: object|null, error: string|null }}
 */
function environmentLimitStamp(sandboxLimit, status) {
  if (sandboxLimit && (status === 'failed' || status === 'needs_review')) {
    return { environmentLimit: sandboxLimit, error: environmentLimitMessage(sandboxLimit.kind, sandboxLimit.evidence) };
  }
  return { environmentLimit: null, error: null };
}

module.exports = { detectSandboxEnvironmentLimit, sandboxLimitFromStreamJson, sandboxLimitFromLog, deniedHostInFailReason, environmentLimitStamp, environmentLimitMessage, ENVIRONMENT_LIMIT_MESSAGE };
