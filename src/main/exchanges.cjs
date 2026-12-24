'use strict';

/**
 * exchanges.cjs — durable append-only log of completed terminal-chat exchanges.
 *
 * Appends one NDJSON record per successful chat run to the per-project ops
 * root (single-writer law, lib/opsOwnership.cjs — 'prompt-sessions' is owned
 * by 'epics'):
 *   <cwd>/session-manager-operations/prompt-sessions/exchanges.jsonl
 *
 * Historical rows from before this PRD live on, untouched, in the old global
 * store (~/.claude/knowledge-log/exchanges/<encodeCwd(cwd)>.jsonl) — migrating
 * them would require the same unsafe cwd-decoding this store is meant to
 * avoid, so they are simply left behind; only new exchanges land here.
 *
 * Record shape (contract for PRDs 324 + 325):
 *   { ts, sessionId, cwd, prompt, result, summary, degraded?, promptId? }
 *
 * Summary is produced by the shared Haiku summarizer (summarize.cjs). On
 * summarization failure the record is still written with `degraded` set — the
 * exchange is never lost due to an API call failing.
 *
 * `promptId` (PRD 749) is the originating PromptTicket.id when the exchange
 * was dispatched from a queued ticket (chat.ts's per-tab queue, PRD 748) —
 * omitted for a fresh manual send with no ticket. Forward-only: existing
 * historical records simply lack the field, never backfilled/synthesized.
 */

const fsp = require('node:fs/promises');
const path = require('node:path');
const { opsPath, assertOpsWrite } = require('./lib/opsOwnership.cjs');
const { summarize } = require('./lib/summarize.cjs');

const EXCHANGES_WRITER = 'epics';

function exchangesFilePath(cwd) {
  return opsPath(cwd, 'prompt-sessions', 'exchanges.jsonl');
}

/**
 * Record a completed exchange. Creates the ops directory if needed. Appends
 * one JSON line via raw fs O_APPEND (not config.cjs's writeJson) so
 * concurrent writes from separate processes stay safe — each line is a
 * single write, POSIX O_APPEND atomic for pipe-sized payloads. Because this
 * bypasses config.cjs's normal write boundary, the single-writer law is
 * asserted explicitly here.
 *
 * @param {{ sessionId: string, cwd: string, prompt: string, result: string, promptId?: string }} opts
 * @returns {Promise<void>}
 */
async function recordExchange({ sessionId, cwd, prompt, result, promptId }) {
  const filePath = exchangesFilePath(cwd);
  assertOpsWrite(filePath, EXCHANGES_WRITER);

  // Summarize — always resolves; never throws
  const { summary, model, degraded } = await summarize(result);

  const record = {
    ts: new Date().toISOString(),
    sessionId,
    cwd,
    prompt,
    result,
    summary,
    model,
    ...(degraded ? { degraded } : {}),
    ...(promptId ? { promptId } : {}),
  };

  const line = JSON.stringify(record) + '\n';

  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.appendFile(filePath, line, { encoding: 'utf8' });
}

// Match kg.cjs MAX_TAIL_BYTES — prevents a huge log from blocking the main thread.
const MAX_TAIL_BYTES = 8 * 1024 * 1024;
const DEFAULT_LIMIT = 100;

/**
 * Parse the last MAX_TAIL_BYTES of the project's exchanges.jsonl into records,
 * oldest-first. Missing/unreadable file → null. Malformed lines are skipped.
 *
 * @param {string} cwd
 * @returns {Promise<object[] | null>}
 */
async function readTailRecords(cwd) {
  const filePath = exchangesFilePath(cwd);

  let stat;
  try { stat = await fsp.stat(filePath); } catch { return null; }

  // Tail up to MAX_TAIL_BYTES from the end of the file.
  const readLen = Math.min(stat.size, MAX_TAIL_BYTES);
  const startPos = stat.size - readLen;

  let raw;
  try {
    const fd = await fsp.open(filePath, 'r');
    try {
      const buf = Buffer.allocUnsafe(readLen);
      const { bytesRead } = await fd.read(buf, 0, readLen, startPos);
      raw = buf.slice(0, bytesRead).toString('utf8');
    } finally {
      await fd.close();
    }
  } catch { return null; }

  // If we started mid-file, skip the (possibly incomplete) first line.
  let text = raw;
  if (startPos > 0) {
    const nl = text.indexOf('\n');
    text = nl === -1 ? '' : text.slice(nl + 1);
  }

  const records = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const rec = JSON.parse(trimmed);
      if (rec && typeof rec.ts === 'string') records.push(rec);
    } catch { /* skip malformed */ }
  }
  return records;
}

/**
 * Read exchanges for a project, newest-first. Bounded to MAX_TAIL_BYTES from
 * the end of the file so large logs never block the main thread.
 *
 * @param {{ cwd: string, sessionId?: string, limit?: number, offset?: number }}
 * @returns {Promise<object[]>}
 */
async function listExchanges({ cwd, sessionId, limit = DEFAULT_LIMIT, offset = 0 }) {
  const records = (await readTailRecords(cwd)) ?? [];

  // Newest-first
  records.reverse();

  const filtered = sessionId
    ? records.filter((r) => r.sessionId === sessionId)
    : records;

  return filtered.slice(offset, offset + limit);
}

// The needs-input marker. chatRunner.cjs records a turn that ended by asking
// the human questions as `<answerBody>\n\n[asked: q1 | q2]`; this is its one home.
const ASKED_PREFIX = '\n\n[asked: ';
const ASKED_SEPARATOR = ' | ';

/**
 * Build the `result` string recorded for a needs-input turn.
 *
 * @param {string} answerBody
 * @param {string[]} questions
 * @returns {string}
 */
function formatAskedResult(answerBody, questions) {
  return `${answerBody}${ASKED_PREFIX}${questions.join(ASKED_SEPARATOR)}]`;
}

/**
 * True only for a string that ends with the `[asked: ...]` marker block.
 *
 * @param {unknown} result
 * @returns {boolean}
 */
function resultAwaitsInput(result) {
  if (typeof result !== 'string' || !result.endsWith(']')) return false;
  const at = result.lastIndexOf(ASKED_PREFIX);
  if (at === -1) return false;
  // The marker block is a single line — nothing after it may start a new one.
  return !result.slice(at + ASKED_PREFIX.length).includes('\n');
}

/**
 * Read the log and work out which sessions are waiting. Returns only the ids, so
 * the parsed records are freed. Unreadable log → null.
 *
 * @param {string} cwd
 * @returns {Promise<Set<string> | null>}
 */
async function readAwaitingIds(cwd) {
  const records = await readTailRecords(cwd);
  if (!records) return null;
  const waiting = new Set();
  for (const rec of records) {
    if (typeof rec.sessionId !== 'string' || !rec.sessionId) continue;
    if (resultAwaitsInput(rec.result)) waiting.add(rec.sessionId);
    else waiting.delete(rec.sessionId);
  }
  return waiting;
}

// Parsing a multi-MB log blocks the main thread, and an outside app asks about
// dozens of Epics in a row. Least recently used log dropped first.
const MAX_AWAITING_LOGS = 50;
/** filePath -> { key, idsPromise: Promise<Set<string> | null> } — a pending promise is shared by parallel callers. */
const awaitingByLog = new Map();

/**
 * Sessions (Claude session ids) whose newest exchange in this project is still
 * waiting for the human's answer. Reads at most MAX_TAIL_BYTES of the log, and
 * only when the file changed since the last call. The key is taken before the
 * read, so a row added mid-read forces a fresh read next time.
 *
 * @param {string} cwd
 * @returns {Promise<Set<string>>} the caller's own copy
 */
async function awaitingInputSessions(cwd) {
  const filePath = exchangesFilePath(cwd);
  let key;
  try {
    const st = await fsp.stat(filePath);
    key = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  } catch {
    awaitingByLog.delete(filePath);
    return new Set();
  }

  let entry = awaitingByLog.get(filePath);
  if (!entry || entry.key !== key) entry = { key, idsPromise: readAwaitingIds(cwd) };
  awaitingByLog.delete(filePath);
  awaitingByLog.set(filePath, entry);
  if (awaitingByLog.size > MAX_AWAITING_LOGS) awaitingByLog.delete(awaitingByLog.keys().next().value);

  const ids = await entry.idsPromise;
  if (!ids) {
    if (awaitingByLog.get(filePath) === entry) awaitingByLog.delete(filePath);
    return new Set();
  }
  return new Set(ids);
}

/** Test-only: forget every kept answer. */
function _resetAwaitingInputCache() {
  awaitingByLog.clear();
}

module.exports = {
  recordExchange,
  listExchanges,
  formatAskedResult,
  resultAwaitsInput,
  awaitingInputSessions,
  _resetAwaitingInputCache,
};
