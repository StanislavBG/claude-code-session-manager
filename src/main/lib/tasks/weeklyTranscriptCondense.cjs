'use strict';

/**
 * weeklyTranscriptCondense.cjs — turns the session transcripts of a review
 * window into short, line-numbered batch text files, so the weekly review can
 * read a whole week. Keeps owner and agent messages and failed tool calls only.
 *
 * Runs in the Electron main process: transcripts are streamed, with a yield to
 * the event loop after every chunk. Read-only on transcripts; writes only
 * inside the caller's outDir (outside any project, so no ops ownership).
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { setImmediate: yieldLoop } = require('node:timers/promises');
const { writeTextAtomic } = require('../util/atomicFs.cjs');
const { inWindow } = require('./weeklyConsolidationInputs.cjs');

const USER_CHARS = 900;
const AGENT_CHARS = 450;
const ERR_INPUT_CHARS = 260;
const ERR_TEXT_CHARS = 350;
const TOOL_NAME_CHARS = 100;
const CWD_CHARS = 300;
const HEAD_LINES = 4;
const TAIL_LINES = 8;
const SESSION_MAX_CHARS = 24_000;
const SESSION_MIN_CHARS = 800;
const TOTAL_CHARS = 1_200_000;
const BATCH_CHARS = 80_000;
const MIN_BATCH_CHARS = 1000; // room for the longest header plus some text
const MIN_CUT_CHARS = 40; // a cut line shorter than this says nothing
const READ_CONCURRENCY = 4;
const CHUNK_BYTES = 256 * 1024;

/**
 * App-written text removed from user messages. The paragraphs are
 * STOP_SIGNAL_INSTRUCTION, CHAT_MODE_TRUTH_INSTRUCTION and
 * SCHEDULER_TURN_INSTRUCTION in src/main/chatRunner.cjs; that module starts too
 * much to require here, so each is matched from its opening words to its closing
 * sentence, a blank line or the end of the text, whichever comes first. The test
 * runs these against the real exported constants, so a rewording fails there.
 */
const STRIP_RULES = [
  /<system-reminder>[\s\S]*?<\/system-reminder>/g,
  /IMPORTANT: First deliver everything you CAN[\s\S]*?(?:concise summary of what you did\.|\n[ \t\r]*\n|$)/g,
  /IMPORTANT: This is a one-shot headless run[\s\S]*?(?:reply for the work to continue\.|\n[ \t\r]*\n|$)/g,
  /IMPORTANT: This turn was started by the scheduler[\s\S]*?(?:short report of what you did\.|\n[ \t\r]*\n|$)/g,
  // A leftover stop-signal line and the JSON line under it.
  /^[ \t]*<<<SM_NEEDS_INPUT>>>[^\n]*(?:\n[^\n]*\{"questions"[^\n]*)?/gm,
];

function stripInjected(text) {
  return STRIP_RULES.reduce((t, re) => t.replace(re, '\n'), text);
}

/** First n characters, never ending on half a surrogate pair. */
function head(s, n) {
  const end = n > 0 && /[\uD800-\uDBFF]/.test(s[n - 1] || '') ? n - 1 : n;
  return s.slice(0, Math.max(0, end));
}

function cut(s, n) {
  if (s.length <= n) return s;
  // Copied through a Buffer: a V8 slice would keep the whole message in memory.
  return Buffer.from(`${head(s, n - 1)}…`).toString();
}

const oneLine = (s) => s.replace(/\s+/g, ' ').trim();

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n\n');
}

/**
 * Yields each line of a file. Not node:readline: it also splits on U+2028/2029,
 * which JSON leaves raw inside strings, so rows would tear and numbers drift.
 */
async function* streamLines(file) {
  let parts = [];
  for await (const chunk of fs.createReadStream(file, { encoding: 'utf8', highWaterMark: CHUNK_BYTES })) {
    let from = 0;
    for (let nl = chunk.indexOf('\n'); nl >= 0; nl = chunk.indexOf('\n', from)) {
      parts.push(chunk.slice(from, nl));
      yield parts.join('');
      parts = [];
      from = nl + 1;
    }
    if (from < chunk.length) parts.push(chunk.slice(from));
    await yieldLoop();
  }
  if (parts.length) yield parts.join('');
}

/** Every line worth keeping, uncapped: { lines: [{ kind, text }], messages, errors, skippedLines }. */
async function readSession({ file, sinceMs, untilMs }) {
  const out = { lines: [], messages: 0, errors: 0, skippedLines: 0 };
  const calls = new Map(); // tool_use id → 'Name input'
  let n = 0;
  const add = (kind, text) => out.lines.push({ kind, text: `L${n} ${kind}: ${text}` });

  for await (const raw of streamLines(file)) {
    n++;
    if (!raw.trim()) continue;
    let row = null;
    try { row = JSON.parse(raw); } catch { /* counted below */ }
    if (!row || typeof row !== 'object') { out.skippedLines++; continue; }
    if (row.isSidechain === true || row.isMeta === true) continue;
    if (row.type !== 'user' && row.type !== 'assistant') continue;
    const content = row.message && row.message.content;
    const blocks = Array.isArray(content) ? content : [];

    // Before the window test: a call made just before the window can fail inside it.
    if (row.type === 'assistant') {
      for (const b of blocks) {
        if (!b || b.type !== 'tool_use') continue;
        const input = oneLine(JSON.stringify(b.input) || '');
        calls.set(b.id, `${cut(oneLine(String(b.name)), TOOL_NAME_CHARS)} ${cut(input, ERR_INPUT_CHARS)}`);
      }
    }
    if (!inWindow(Date.parse(row.timestamp), sinceMs, untilMs)) continue;

    if (row.type === 'user') {
      for (const b of blocks) {
        if (!b || b.type !== 'tool_result' || b.is_error !== true) continue;
        add('ERR', `${calls.get(b.tool_use_id) || 'unknown tool'} => ${cut(oneLine(textOf(b.content)), ERR_TEXT_CHARS)}`);
        out.errors++;
      }
    }
    const isUser = row.type === 'user';
    const text = oneLine(isUser ? stripInjected(textOf(content)) : textOf(content));
    if (!text) continue;
    add(isUser ? 'USER' : 'AGENT', cut(text, isUser ? USER_CHARS : AGENT_CHARS));
    out.messages++;
  }
  return out;
}

const sizeOf = (lines) => lines.reduce((sum, l) => sum + l.text.length + 1, 0) - (lines.length ? 1 : 0);

/** The session text within a hard maxChars; the ends of the session win. */
function fitLines(lines, maxChars) {
  if (sizeOf(lines) <= maxChars) return lines.map((l) => l.text).join('\n');
  const note = (left) => `[${left} lines left out]`;
  let room = maxChars - note(lines.length).length;

  const all = lines.map((_, i) => i);
  const tailFrom = Math.max(HEAD_LINES, lines.length - TAIL_LINES);
  const middle = all.slice(HEAD_LINES, tailFrom);
  const order = [
    ...all.slice(0, HEAD_LINES),
    ...all.slice(tailFrom).reverse(), // the very last line matters most
    ...middle.filter((i) => lines[i].kind !== 'AGENT'),
    ...middle.filter((i) => lines[i].kind === 'AGENT'),
  ];
  const kept = new Map();
  for (const i of order) {
    const { text } = lines[i];
    if (text.length + 1 <= room) {
      kept.set(i, text);
      room -= text.length + 1;
      continue;
    }
    // The first line that does not fit takes what is left.
    if (room - 1 >= MIN_CUT_CHARS) kept.set(i, cut(text, room - 1));
    break;
  }
  const body = [...kept.keys()].sort((a, b) => a - b).map((i) => kept.get(i));
  return head([...body, note(lines.length - kept.size)].join('\n'), maxChars);
}

/**
 * condenseTranscript({ file, sinceMs, untilMs, maxChars }) →
 *   { text, messages, errors, skippedLines }
 * messages and errors count the whole window, also the lines maxChars left out.
 * Rejects when the file cannot be read.
 */
async function condenseTranscript({ file, sinceMs, untilMs, maxChars = SESSION_MAX_CHARS }) {
  const { lines, ...counts } = await readSession({ file, sinceMs, untilMs });
  return { text: fitLines(lines, maxChars), ...counts };
}

/** Largest per-session limit that keeps the total in budget, never under the floor. */
function sessionLimit(sessions, totalChars) {
  const total = (limit) => sessions.reduce((sum, s) => sum + s.header.length + Math.min(s.size, limit) + 2, 0);
  let lo = SESSION_MIN_CHARS;
  let hi = SESSION_MAX_CHARS;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (total(mid) <= totalChars) lo = mid; else hi = mid - 1;
  }
  return lo;
}

/**
 * writeBatches({ transcripts, sinceMs, untilMs, outDir, totalChars, batchChars }) →
 *   { batches: [{ path, chars, sessions }], sessionsTotal, sessionsWithText,
 *     sessionsEmpty, unreadable: [{ path, sessionId, error }] }
 * transcripts: rows of listProjectTranscripts. Sessions go in oldest first and
 * none with text is dropped. Writes nothing when no session has text.
 */
async function writeBatches({ transcripts, sinceMs, untilMs, outDir, totalChars = TOTAL_CHARS, batchChars = BATCH_CHARS }) {
  if (!(batchChars >= MIN_BATCH_CHARS)) throw new RangeError(`batchChars must be at least ${MIN_BATCH_CHARS}`);
  const list = [...transcripts].sort((a, b) => (a.mtimeMs || 0) - (b.mtimeMs || 0));
  const read = new Array(list.length);
  let next = 0;
  const worker = async () => {
    while (next < list.length) {
      const i = next++;
      try {
        read[i] = await readSession({ file: list[i].path, sinceMs, untilMs });
      } catch (e) {
        read[i] = { error: (e && (e.code || e.message)) || String(e) };
      }
    }
  };
  await Promise.all(Array.from({ length: READ_CONCURRENCY }, worker));

  const unreadable = [];
  const sessions = [];
  list.forEach((t, i) => {
    const { error, lines } = read[i];
    if (error) unreadable.push({ path: t.path, sessionId: t.sessionId, error });
    else if (lines.length) {
      const header = `##### session ${t.sessionId} | ${cut(oneLine(String(t.cwd ?? '')), CWD_CHARS)}`;
      sessions.push({ header, lines, size: sizeOf(lines) });
    }
  });

  const limit = sessionLimit(sessions, totalChars);
  const groups = [];
  for (const s of sessions) {
    const text = fitLines(s.lines, Math.min(limit, batchChars - s.header.length - 2));
    const entry = `${s.header}\n${text}\n`;
    let g = groups[groups.length - 1];
    if (!g || g.chars + entry.length > batchChars) groups.push(g = { entries: [], chars: 0 });
    g.entries.push(entry);
    g.chars += entry.length;
  }

  const batches = [];
  if (groups.length) {
    await fsp.mkdir(outDir, { recursive: true, mode: 0o700 });
    await fsp.chmod(outDir, 0o700); // mkdir leaves an existing folder's mode alone
  }
  for (const g of groups) {
    const file = path.join(outDir, `batch-${batches.length + 1}.txt`);
    await writeTextAtomic(file, g.entries.join(''), { mode: 0o600 });
    batches.push({ path: file, chars: g.chars, sessions: g.entries.length });
  }
  return {
    batches,
    sessionsTotal: list.length,
    sessionsWithText: sessions.length,
    sessionsEmpty: list.length - sessions.length - unreadable.length,
    unreadable,
  };
}

/**
 * Remove the subfolders of root last changed more than maxAgeMs ago. Files and
 * symlinks are left alone, and a root that is a symlink is not entered.
 * → { removed: [path], failed: [{ path, error }] }
 */
async function sweepOldBatchDirs(root, maxAgeMs) {
  const removed = [];
  const failed = [];
  const attempt = async (p, fn) => {
    try { return await fn(); } catch (e) {
      if (e.code !== 'ENOENT') failed.push({ path: p, error: e.code || e.message });
      return null;
    }
  };
  const rootStat = await attempt(root, () => fsp.lstat(root));
  if (!rootStat || !rootStat.isDirectory()) return { removed, failed };
  for (const name of (await attempt(root, () => fsp.readdir(root))) || []) {
    const dir = path.join(root, name);
    await attempt(dir, async () => {
      const st = await fsp.lstat(dir);
      if (!st.isDirectory() || !(Date.now() - st.mtimeMs > maxAgeMs)) return;
      await fsp.rm(dir, { recursive: true }); // unlinks symlinks inside, never follows them
      removed.push(dir);
    });
  }
  return { removed, failed };
}

module.exports = { condenseTranscript, writeBatches, sweepOldBatchDirs, STRIP_RULES };
