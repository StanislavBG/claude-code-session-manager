/**
 * TranscriptsManager — tails Claude Code session JSONL files and emits
 * structured events to the renderer.
 *
 * Transcript path convention (Apr 2026):
 *   ~/.claude/projects/<encoded-cwd>/<session-uuid>.jsonl
 *
 * cwd encoding: every non-alphanumeric char → '-' (literal regex
 * /[^a-zA-Z0-9]/g → '-').
 *
 * Deterministic mapping: renderer passes `--session-id <tab-uuid>` when
 * launching `claude`. This manager expects that same UUID as the file's
 * basename. Consumers subscribe per (tabId, cwd, sessionUuid) triple.
 *
 * Each subscription opens a single chokidar watcher on the directory and
 * streams new bytes from the matching file, splits on newlines, zod-passes
 * each line through a lax schema, then forwards typed events.
 */

const { ipcMain } = require('electron');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const chokidar = require('chokidar');
const otel = require('./otel.cjs');
const logs = require('./logs.cjs');
const { sendIfAlive } = require('./lib/sendToRenderer.cjs');

let window = null;

/** Map<tabId, Subscription> */
const subs = new Map();

function attachWindow(w) {
  window = w;
}

const { encodeCwd } = require('./lib/util/encodeCwd.cjs');
const { LRUCache } = require('./lib/util/lruCache.cjs');
const contextWindow = require('./lib/claude/contextWindow.cjs');
const { classifyLine } = require('./lib/classifyTranscriptLine.cjs');
const { resolveEpicTranscriptPath } = require('./lib/epic/epicTranscriptPath.cjs');
const agentCliSessionStore = require('./lib/agent-cli/agentCliSessionStore.cjs');

/** Agent-CLI (non-Claude) Epic transcript path when that file exists, else null. Never throws. */
function agentCliTranscriptIfExists(sessionUuid) {
  try {
    const p = agentCliSessionStore.transcriptPathFor(sessionUuid);
    return fs.existsSync(p) ? p : null;
  } catch {
    return null; // invalid (non-UUID) id — not an agent-CLI session
  }
}

/**
 * Where the CLI's JSONL for this session lives. A non-Claude agent-CLI Epic's
 * Claude-compatible JSONL (agentCliSessionStore) wins when it exists. Epic
 * sessions run in a worktree, so the resolver checks the worktree encoding as
 * well as the project one; a non-Epic tab resolves to the plain project-encoded
 * path. Sync + absolute always (falls back to the plain path on invalid input).
 */
function resolveTranscript(cwd, sessionUuid) {
  const agentPath = agentCliTranscriptIfExists(sessionUuid);
  if (agentPath) return { filePath: agentPath, existsAnywhere: true };
  const r = resolveEpicTranscriptPath({ cwd, claudeSessionId: sessionUuid });
  const filePath = r.path || path.join(os.homedir(), '.claude', 'projects', encodeCwd(cwd), `${sessionUuid}.jsonl`);
  return { filePath, existsAnywhere: !!r.existsAnywhere };
}

function transcriptPath(cwd, sessionUuid) {
  return resolveTranscript(cwd, sessionUuid).filePath;
}

/** True when the session's JSONL exists on disk (project or Epic-worktree encoding). */
function transcriptExists(cwd, sessionUuid) {
  const { filePath, existsAnywhere } = resolveTranscript(cwd, sessionUuid);
  return existsAnywhere || fs.existsSync(filePath);
}

// Cap bytes read per readDelta pass. Bounds memory on first attach to a very
// large transcript (hundreds of MB) — see readDelta's seek-to-tail branch.
const MAX_DELTA_BYTES = 8 * 1024 * 1024;

/**
 * Read new bytes from sub.filePath into sub.offset/pending/inode in place.
 * Resets offset+pending when the file inode changes (rename+replace rotation).
 * Returns `{ text, byteOffset, byteLength }` per complete line, so callers can
 * build a classifyLine `ref` pointing at the exact bytes on disk without
 * re-deriving offsets downstream. '\n' is always a single UTF-8 byte (0x0A
 * never appears inside a multi-byte continuation sequence), so byte lengths
 * computed from the already-decoded string segments are exact.
 */
async function readDelta(sub) {
  const stat = await fsp.stat(sub.filePath).catch(() => null);
  if (!stat) return [];
  // Inode changed → file was replaced underfoot; restart from the top. The
  // line index is keyed to byte offsets in the OLD file, so it's invalid too.
  if (sub.inode !== undefined && stat.ino !== sub.inode) {
    sub.offset = 0;
    sub.pending = '';
    sub.lineIndex.length = 0;
  }
  if (stat.size < sub.offset) {
    // File was truncated/rotated — start over, and the index goes with it.
    sub.offset = 0;
    sub.pending = '';
    sub.lineIndex.length = 0;
  }
  if (stat.size === sub.offset) {
    sub.inode = stat.ino;
    return [];
  }
  let readFrom = sub.offset;
  let length = stat.size - readFrom;
  let skipped = false;
  // Byte offset of the first char of `sub.pending` — it was already counted
  // into sub.offset by the previous readDelta call, so back it out here.
  let textStartOffset = readFrom - Buffer.byteLength(sub.pending, 'utf8');
  if (length > MAX_DELTA_BYTES) {
    // Huge unread span — typically a very large transcript (hundreds of MB) on
    // first attach. Materializing the whole thing into a Buffer + decoded string
    // can OOM-kill the main process, so seek to the last MAX_DELTA_BYTES and
    // ring-buffer only the most recent events (bounded at 500 anyway).
    readFrom = stat.size - MAX_DELTA_BYTES;
    // Include the byte just before the window so the first split segment we drop
    // below is always either an empty string (if the window began exactly at a
    // newline) or a genuine partial line — never a complete event.
    if (readFrom > 0) readFrom -= 1;
    length = stat.size - readFrom;
    sub.pending = '';
    skipped = true;
    textStartOffset = readFrom;
  }
  const fd = await fsp.open(sub.filePath, 'r');
  try {
    const buf = Buffer.alloc(length);
    await fd.read(buf, 0, length, readFrom);
    const text = sub.pending + buf.toString('utf8');
    const parts = text.split('\n');
    sub.pending = parts.pop() ?? '';
    let cursor = textStartOffset;
    if (skipped) {
      // Discard the partial line at the seek boundary, but still advance the
      // cursor past its bytes (+1 for the newline) so kept lines' offsets stay
      // accurate.
      const discarded = parts.shift() ?? '';
      cursor += Buffer.byteLength(discarded, 'utf8') + 1;
    }
    const lines = [];
    for (const part of parts) {
      const byteLength = Buffer.byteLength(part, 'utf8');
      if (part) lines.push({ text: part, byteOffset: cursor, byteLength });
      cursor += byteLength + 1; // +1 for the newline separator
    }
    sub.offset = stat.size;
    sub.inode = stat.ino;
    return lines;
  } finally {
    await fd.close();
  }
}

// Cap on the number of events carried in a single `transcript:event:<tabId>`
// IPC message. One flush can classify a large delta (e.g. a rotated/replayed
// transcript, or the 8 MB MAX_DELTA_BYTES window) into far more than a
// screenful of events — sending them all as one unbounded array risks a
// single oversized IPC payload. Above this count, doFlush sends multiple
// ordered batches instead of one giant one; each still lands as one store
// commit on the renderer side.
const MAX_EVENTS_PER_BATCH = 200;

async function doFlush(sub, { emit = true } = {}) {
  const lines = await readDelta(sub);
  let batch = [];
  const flushBatch = () => {
    if (batch.length === 0) return;
    if (emit) sendIfAlive(window, `transcript:event:${sub.tabId}`, batch);
    batch = [];
  };
  for (const line of lines) {
    // Index every line — including ones that fail to parse — so line numbers
    // and byte offsets stay correct for paged reads regardless of content.
    // This index (not the parsed events) is what's kept in memory long-term.
    sub.lineIndex.push({ byteOffset: line.byteOffset, byteLength: line.byteLength });
    let obj;
    try {
      obj = JSON.parse(line.text);
    } catch {
      continue;
    }
    const ref = { filePath: sub.filePath, byteOffset: line.byteOffset, byteLength: line.byteLength };
    const events = classifyLine(obj, ref);
    for (const ev of events) {
      batch.push(ev);
      // Mirror to OTEL — no-op when disabled. We emit on the initial drain too
      // so backfilled transcripts show up in the trace store. One span per
      // emitted event, not per line or per batch. doFlush only ever processes
      // a given line once (readDelta never re-returns already-consumed
      // bytes), so this can't double-record — paged re-reads (readPage) go
      // through a separate code path below that never touches OTEL.
      otel.recordTranscriptEvent({
        tabId: sub.tabId,
        tabCwd: sub.cwd,
        kind: ev.kind,
        data: ev.data,
        ts: Date.now(),
      });
      if (batch.length >= MAX_EVENTS_PER_BATCH) flushBatch();
    }
  }
  flushBatch();
}

/**
 * Read events for JSONL lines [startLine, endLine] (inclusive, 0-based) from
 * disk using the subscription's line-offset index — never the whole file.
 * A single positional fd.read covers the byte span for the whole requested
 * window; lines are then re-split and parsed from that buffer only. This is
 * the only path a caller should use to fetch history beyond what has already
 * streamed via transcript:event — it never touches OTEL (which fires exactly
 * once per line, in doFlush, as new bytes are indexed) and never re-emits.
 */
async function readPage(sub, startLine, endLine) {
  const total = sub.lineIndex.length;
  const from = Math.max(0, Math.min(startLine, total - 1));
  const to = Math.max(0, Math.min(endLine, total - 1));
  if (total === 0 || from > to) return { events: [], totalLines: total };
  // Snapshot the entries synchronously: the awaits below can interleave with a
  // rotation/truncation rebuild that shrinks sub.lineIndex, so never re-index it after.
  const entries = sub.lineIndex.slice(from, to + 1);
  const first = entries[0];
  const last = entries[entries.length - 1];
  const spanOffset = first.byteOffset;
  const spanLength = last.byteOffset + last.byteLength - spanOffset;
  const events = [];
  if (spanLength <= 0) return { events, totalLines: total };
  const fd = await fsp.open(sub.filePath, 'r');
  try {
    const buf = Buffer.alloc(spanLength);
    await fd.read(buf, 0, spanLength, spanOffset);
    for (let lineNo = from; lineNo <= to; lineNo++) {
      const entry = entries[lineNo - from];
      const relOffset = entry.byteOffset - spanOffset;
      const text = buf.toString('utf8', relOffset, relOffset + entry.byteLength);
      let obj;
      try {
        obj = JSON.parse(text);
      } catch {
        continue; // malformed line: index slot preserved, nothing to render
      }
      const ref = { filePath: sub.filePath, byteOffset: entry.byteOffset, byteLength: entry.byteLength };
      for (const ev of classifyLine(obj, ref)) {
        events.push({ ...ev, lineNumber: lineNo });
      }
    }
  } finally {
    await fd.close();
  }
  return { events, totalLines: total };
}

async function pageEvents(tabId, startLine, endLine) {
  const sub = subs.get(tabId);
  if (!sub) return { events: [], totalLines: 0 };
  return readPage(sub, startLine, endLine);
}

// Defensive ceiling on a single-line ref read (transcript:readRef). The
// largest real JSONL lines observed are multi-MB tool_results; 64 MB is far
// beyond plausible for ONE line while still bounding a hostile/corrupt ref.
const MAX_REF_BYTES = 64 * 1024 * 1024;

/**
 * Read the exact bytes of ONE JSONL line via the classifier's byte reference
 * ({ filePath, byteOffset, byteLength } — threaded per-event since PRD
 * transcript-classifier-multi-emit). This is the renderer's expand-to-full-
 * payload path: the ring-buffered event carries only a bounded preview, the
 * full untruncated line lives on disk. Positional fd.read only — never the
 * whole file (same OOM discipline as readDelta/readPage).
 *
 * filePath is renderer-supplied, so it is validated with config.cjs's
 * realpath boundary check AND pinned to the transcripts root
 * (~/.claude/projects/) — a ref can never read arbitrary home-dir files.
 */
async function readRef({ filePath, byteOffset, byteLength }) {
  const { validatePath } = require('./config.cjs');
  let real;
  try {
    real = validatePath(filePath);
  } catch (e) {
    return { ok: false, error: e?.message || 'invalid path' };
  }
  const transcriptsRoot = path.join(os.homedir(), '.claude', 'projects') + path.sep;
  if (!real.startsWith(transcriptsRoot)) {
    return { ok: false, error: 'ref outside transcripts root' };
  }
  if (byteLength > MAX_REF_BYTES) {
    return { ok: false, error: 'ref byteLength exceeds cap' };
  }
  let fd;
  try {
    fd = await fsp.open(real, 'r');
    const buf = Buffer.alloc(byteLength);
    const { bytesRead } = await fd.read(buf, 0, byteLength, byteOffset);
    return { ok: true, text: buf.toString('utf8', 0, bytesRead) };
  } catch (e) {
    return { ok: false, error: e?.message || 'read failed' };
  } finally {
    await fd?.close().catch(() => {});
  }
}

// Serialised flush scheduler — at most one readDelta per sub in flight at a
// time. Uses a dirty flag for trailing-edge re-run: if a chokidar event fires
// while a flush is in progress, dirty stays true and the loop runs one more
// time after the current read completes, guaranteeing no event is dropped.
function scheduleFlush(sub) {
  sub.dirty = true;
  if (sub.flushing) return sub.flushing;
  sub.flushing = (async () => {
    while (sub.dirty) {
      sub.dirty = false;
      await doFlush(sub);
    }
  })()
    .catch((e) => {
      logs.writeLine({ level: 'warn', scope: 'transcripts', message: 'flush error', meta: { error: e?.message } });
    })
    .finally(() => {
      sub.flushing = null;
    });
  return sub.flushing;
}

const MAX_TRANSCRIPT_SUBS = 20;

/**
 * LRU pool of released-but-cached subscriptions. When a renderer consumer
 * calls release(), the sub stays alive (offset + buffer preserved) so a
 * subsequent tab-switch back resumes from the current offset instead of
 * re-reading the entire transcript from byte 0. Oldest entries are evicted
 * once the pool exceeds LRU_CAP.
 */
const LRU_CAP = 6;
const lruReleased = []; // tabIds with no active consumer, ordered oldest→newest

function _closeSub(tabId) {
  const sub = subs.get(tabId);
  if (!sub) return;
  sub.watcher?.close().catch(() => {});
  subs.delete(tabId);
  const i = lruReleased.indexOf(tabId);
  if (i !== -1) lruReleased.splice(i, 1);
}

/**
 * release(tabId) — called when the renderer's last consumer unmounts (view
 * switch). Keeps the sub alive in the LRU cache so a quick revisit resumes
 * from the persisted offset. Evicts the oldest cached sub if over LRU_CAP.
 */
function release(tabId) {
  if (!subs.has(tabId)) return;
  if (!lruReleased.includes(tabId)) {
    lruReleased.push(tabId);
  }
  while (lruReleased.length > LRU_CAP) {
    const oldest = lruReleased.shift();
    _closeSub(oldest);
  }
}

/** closeTab(tabId) — genuine tab close; always destroys the sub immediately. */
function closeTab(tabId) {
  _closeSub(tabId);
}

async function subscribe({ tabId, cwd, sessionUuid }) {
  if (subs.has(tabId)) {
    // Tab is in the LRU cache — promote it back to active.
    const i = lruReleased.indexOf(tabId);
    if (i !== -1) lruReleased.splice(i, 1);
    return { ok: true, path: subs.get(tabId).filePath };
  }
  if (subs.size >= MAX_TRANSCRIPT_SUBS) {
    // Before rejecting a genuinely new subscription, evict an idle LRU-cached
    // entry — it occupies a slot but has no active consumer. Only reject if no
    // idle entries are available to free.
    if (lruReleased.length > 0) {
      _closeSub(lruReleased[0]);
    }
  }
  if (subs.size >= MAX_TRANSCRIPT_SUBS) {
    logs.writeLine({
      level: 'warn',
      scope: 'transcripts',
      message: 'subscribe rejected: at cap',
      meta: { tabId, cap: MAX_TRANSCRIPT_SUBS, cwd },
    });
    return { ok: false, path: null, error: 'too many active subscriptions' };
  }
  // Known limitation: filePath is latched here and never re-resolved. Fine
  // because nothing relocates a transcript under an open subscription.
  const { filePath, existsAnywhere } = resolveTranscript(cwd, sessionUuid);
  // Only create the dir when no transcript exists anywhere (it is the dir the
  // CLI is about to write); otherwise we'd mint empty project dirs it never made.
  if (!existsAnywhere) {
    await fsp.mkdir(path.dirname(filePath), { recursive: true }).catch(() => {});
  }
  const sub = {
    tabId,
    cwd,
    sessionUuid,
    filePath,
    offset: 0,
    pending: '',
    // Line-offset index (byteOffset + byteLength per JSONL line) — this is
    // what's kept in memory across the life of the subscription, not the
    // parsed events themselves. See readPage() for how events are re-derived
    // from it on demand.
    lineIndex: [],
    watcher: null,
    flushing: null,
    dirty: false,
  };
  // If the file already exists, read current content as replay. Do not emit
  // during this initial drain — the renderer drains history via
  // `transcript:buffer` (or `transcript:page`) after `transcript:subscribe`
  // resolves. Emitting here would race the renderer's onEvent listener
  // registration and drop events.
  if (fs.existsSync(filePath)) {
    await doFlush(sub, { emit: false });
  }
  const watcher = chokidar.watch(filePath, {
    ignoreInitial: false,
    persistent: true,
    awaitWriteFinish: { stabilityThreshold: 30, pollInterval: 20 },
  });
  watcher.on('add', () => scheduleFlush(sub));
  watcher.on('change', () => scheduleFlush(sub));
  watcher.on('error', (err) => logs.writeLine({ level: 'warn', scope: 'transcripts', message: 'chokidar watcher error', meta: { error: err?.message } }));
  sub.watcher = watcher;
  subs.set(tabId, sub);
  return { ok: true, path: filePath };
}

/** @deprecated Use release() for view-switch, closeTab() for genuine close. */
function unsubscribe(tabId) {
  release(tabId);
}

/**
 * Full-history drain used by the `transcript:buffer` IPC (initial replay on
 * subscribe / tab-switch resume). Pages the entire indexed range from disk —
 * bounded by the index's byte offsets, never a whole-file read — rather than
 * the old fixed 500-entry ring buffer, so scrolling to the top of a long
 * session reaches the genuine first event instead of a truncated window.
 * Large sessions should prefer transcript:page for a specific window; this
 * stays for existing consumers (live.ts, chat.ts, terminalDigest.ts) that
 * expect one full drain.
 */
async function getBuffer(tabId) {
  const sub = subs.get(tabId);
  if (!sub || sub.lineIndex.length === 0) return [];
  const { events } = await readPage(sub, 0, sub.lineIndex.length - 1);
  return events;
}

// Cap on the transcript file we'll fully re-read for a token-usage summary —
// protects against OOM on a pathologically large transcript. Sessions over
// this size report null (omitted by the renderer) rather than a partial sum.
const MAX_USAGE_FILE_BYTES = 64 * 1024 * 1024;

/** Max distinct transcripts whose running totals stay cached. */
const USAGE_CACHE_MAX = 200;

/** How many recent message ids a cache entry remembers for de-dup across tail reads. */
const USAGE_RECENT_IDS_MAX = 64;

/**
 * LRU<filePath, { ino, size, mtimeMs, readOffset, usage, recentIds, newestId, lastModel }>. `readOffset`
 * is the byte just past the last complete (newline-terminated) line already
 * summed, so the next call only parses [readOffset, size). `recentIds` is an
 * array of [message.id, { inputTokens, outputTokens }] (oldest first, at most
 * USAGE_RECENT_IDS_MAX) — the values already counted for that id, so a message
 * whose lines straddle two reads is still counted once. `newestId` is the
 * message.id of the newest main-chain call (null if it had none, or after a
 * compaction), so a later line of that call can raise `usage.lastContext` while
 * a late repeat of an older id cannot. `lastModel` is the newest main-chain
 * model id (null before any); the window itself is never cached, because it
 * depends on settings that can change. `usage` = { inputTokens, outputTokens,
 * lastContext, calls }: lastContext is input + cache-read + cache-creation
 * tokens of the newest main-chain call, or a later compaction's postTokens
 * (null before any call, or when that compaction recorded none); calls is the
 * number of counted calls, sidechain and synthetic rows included.
 */
const usageCache = new LRUCache(USAGE_CACHE_MAX);

/**
 * Sum `usage` events out of one session's JSONL transcript — same
 * classifyLine()/field-name resolution live.ts's ingest uses for its running
 * per-tab totals (input_tokens/output_tokens, snake_case on the wire).
 * Append-only tail parse: when the inode matches and the file has not shrunk,
 * only the new bytes are read (positional fd.read) and a trailing partial line
 * waits until completed; truncation / inode change → full re-parse.
 * Cost per call: O(appended bytes) time and space; O(file) only on cold/reset.
 * Returns the model with the usage: usageCache may evict this entry before a
 * large batch settles, so a caller must not look the model up there afterwards.
 * @param {string} filePath
 * @returns {Promise<{ usage: { inputTokens: number, outputTokens: number, lastContext: number | null, calls: number }, lastModel: string | null } | null>}
 */
async function readUsageAndModel(filePath) {
  const stat = await fsp.stat(filePath).catch(() => null);
  if (!stat) return null;
  const cached = usageCache.get(filePath);
  const canTail = !!cached && cached.ino === stat.ino && stat.size >= cached.readOffset;
  if (canTail && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
    return { usage: cached.usage, lastModel: cached.lastModel };
  }
  if (stat.size > MAX_USAGE_FILE_BYTES) {
    logs.writeLine({
      level: 'warn',
      scope: 'transcripts',
      message: 'readUsageAndModel: transcript too large, skipping',
      meta: { filePath, size: stat.size },
    });
    return null;
  }
  const start = canTail ? cached.readOffset : 0;
  let inputTokens = canTail ? cached.usage.inputTokens : 0;
  let outputTokens = canTail ? cached.usage.outputTokens : 0;
  let calls = canTail ? cached.usage.calls : 0;
  let lastContext = canTail ? cached.usage.lastContext : null;
  let newestId = canTail ? cached.newestId : null;
  let lastModel = canTail ? cached.lastModel : null;
  /** @type {Map<string, { inputTokens: number, outputTokens: number, context: number }>} */
  const recent = new Map(canTail && cached.recentIds ? cached.recentIds : []);
  const want = stat.size - start;
  let buf = Buffer.alloc(0);
  if (want > 0) {
    let fd;
    try {
      fd = await fsp.open(filePath, 'r');
      buf = Buffer.alloc(want);
      let got = 0;
      while (got < want) {
        const { bytesRead } = await fd.read(buf, got, want - got, start + got);
        if (bytesRead === 0) break;
        got += bytesRead;
      }
      buf = buf.subarray(0, got);
    } catch {
      return null;
    } finally {
      await fd?.close().catch(() => {});
    }
  }
  // Consume only complete lines; a trailing partial line is re-read next call.
  const lastNl = buf.lastIndexOf(0x0a);
  const complete = lastNl === -1 ? '' : buf.subarray(0, lastNl + 1).toString('utf8');
  for (const line of complete.split('\n')) {
    if (!line) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj?.type === 'system' && obj.subtype === 'compact_boundary' && obj.isSidechain !== true) {
      const post = obj.compactMetadata?.postTokens;
      lastContext = Number.isFinite(post) && post > 0 ? post : null;
      // A late repeat of a call from before the compaction must not restore its size.
      newestId = null;
    }
    // Subagent rows and the CLI's own error rows say nothing about the main chat's context.
    const model = obj?.message?.model;
    const main = obj?.isSidechain !== true && model !== '<synthetic>';
    const events = classifyLine(obj);
    for (const ev of events) {
      if (ev.kind !== 'usage') continue;
      const u = ev.data || {};
      const inTok = u.input_tokens ?? u.inputTokens ?? 0;
      const outTok = u.output_tokens ?? u.outputTokens ?? 0;
      const ctx =
        inTok +
        (u.cache_read_input_tokens ?? u.cacheReadInputTokens ?? 0) +
        (u.cache_creation_input_tokens ?? u.cacheCreationInputTokens ?? 0);
      // One API message's usage is repeated on each of its transcript lines:
      // count a message.id once, keeping the larger value of each field.
      const id = obj?.message?.id;
      if (typeof id !== 'string' || !id) {
        inputTokens += inTok;
        outputTokens += outTok;
        calls += 1;
        if (main) {
          lastContext = ctx;
          newestId = null;
          if (typeof model === 'string' && model) lastModel = model;
        }
        continue;
      }
      const prev = recent.get(id);
      if (prev) {
        const nextIn = Math.max(prev.inputTokens, inTok);
        const nextOut = Math.max(prev.outputTokens, outTok);
        const nextCtx = Math.max(prev.context ?? 0, ctx);
        inputTokens += nextIn - prev.inputTokens;
        outputTokens += nextOut - prev.outputTokens;
        // A later line of an older call never moves lastContext off the newest call.
        if (main && id === newestId) lastContext = nextCtx;
        recent.delete(id);
        recent.set(id, { inputTokens: nextIn, outputTokens: nextOut, context: nextCtx });
      } else {
        inputTokens += inTok;
        outputTokens += outTok;
        calls += 1;
        if (main) {
          lastContext = ctx;
          newestId = id;
          if (typeof model === 'string' && model) lastModel = model;
        }
        recent.set(id, { inputTokens: inTok, outputTokens: outTok, context: ctx });
        if (recent.size > USAGE_RECENT_IDS_MAX) {
          recent.delete(recent.keys().next().value);
        }
      }
    }
  }
  const usage = { inputTokens, outputTokens, lastContext, calls };
  usageCache.set(filePath, {
    ino: stat.ino,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    readOffset: start + lastNl + 1,
    usage,
    recentIds: [...recent],
    newestId,
    lastModel,
  });
  return { usage, lastModel };
}

/** @param {string} filePath */
async function usageForOne(filePath) {
  return (await readUsageAndModel(filePath))?.usage ?? null;
}

/**
 * Transcripts record the model without its [1m] tag, so a context larger than
 * the untagged window means the session ran with the tag.
 */
function windowForUsage(lastModel, lastContext, settings) {
  const size = contextWindow.contextWindowFor(lastModel, settings);
  if (size === null || lastContext === null || lastContext <= size) return size;
  if (lastModel.toLowerCase().includes('[1m]')) return size;
  return contextWindow.contextWindowFor(`${lastModel}[1m]`, settings);
}

/**
 * Batched token-usage lookup for the Epics workspace — one IPC call per
 * visible set of Epics rather than a per-row round trip. Returns a map keyed
 * by sessionId; a session with no transcript file yet (or one over the size
 * cap) maps to null so callers can omit it rather than showing "0".
 * `contextWindow` is the window of the newest main-chain model, null when no
 * model id was seen or it is not a Claude model.
 */
async function usageFor(cwd, sessionIds) {
  const out = {};
  const settings = contextWindow.readCompactWindowSettings();
  await Promise.all(
    sessionIds.map(async (sessionId) => {
      const filePath = transcriptPath(cwd, sessionId);
      const read = await readUsageAndModel(filePath);
      out[sessionId] = read && {
        ...read.usage,
        contextWindow: windowForUsage(read.lastModel, read.usage.lastContext, settings),
      };
    }),
  );
  return out;
}

function closeAll() {
  for (const sub of subs.values()) sub.watcher?.close().catch(() => {});
  subs.clear();
}

function registerTranscriptHandlers() {
  const { schemas: s, validated: v } = require('./ipcSchemas.cjs');
  ipcMain.handle('transcript:subscribe', v(s.transcriptSubscribe, (payload) => subscribe(payload)));
  // transcript:unsubscribe is now an alias for release (view-switch, not close).
  ipcMain.handle('transcript:unsubscribe', v(s.transcriptTabId, ({ tabId }) => {
    release(tabId);
    return { ok: true };
  }));
  // transcript:close is the genuine close used when a tab is removed.
  ipcMain.handle('transcript:close', v(s.transcriptTabId, ({ tabId }) => {
    closeTab(tabId);
    return { ok: true };
  }));
  ipcMain.handle('transcript:buffer', v(s.transcriptTabId, ({ tabId }) => getBuffer(tabId)));
  ipcMain.handle('transcript:path', v(s.transcriptPath, ({ cwd, sessionUuid }) => transcriptPath(cwd, sessionUuid)));
  ipcMain.handle('transcript:exists', v(s.transcriptPath, ({ cwd, sessionUuid }) => transcriptExists(cwd, sessionUuid)));
  ipcMain.handle('transcript:usageFor', v(s.transcriptUsageFor, ({ cwd, sessionIds }) => usageFor(cwd, sessionIds)));
  ipcMain.handle('transcript:page', v(s.transcriptPage, ({ tabId, startLine, endLine }) => pageEvents(tabId, startLine, endLine)));
  ipcMain.handle('transcript:readRef', v(s.transcriptReadRef, (ref) => readRef(ref)));
}

module.exports = {
  transcriptExists,
  attachWindow,
  registerTranscriptHandlers,
  closeAll,
  release,
  closeTab,
  encodeCwd,
  transcriptPath,
  classifyLine,
  usageFor,
  pageEvents,
  readRef,
  // Exported for unit tests exercising the array-of-events flush path
  // (doFlush) and the line-offset index it maintains — not part of the IPC
  // surface.
  subscribe,
  getBuffer,
  // Test-only accessor onto the raw Subscription object (its lineIndex in
  // particular) — asserting a memory ceiling requires inspecting what's
  // actually held, not just what a read API returns.
  __usageCacheForTest: usageCache,
  __usageForOneForTest: usageForOne,
  __usageCacheMaxForTest: USAGE_CACHE_MAX,
  __getSubForTest: (tabId) => subs.get(tabId),
  // Test-only: run a live (emit:true) flush directly against a subscription,
  // without going through the chokidar watcher — lets batching/IPC-shape
  // tests stay deterministic instead of racing a filesystem watch event.
  __doFlushForTest: (sub, opts) => doFlush(sub, opts),
  // Batch size cap for a single transcript:event IPC message — exported so
  // tests can size fixtures against it without a magic-number duplicate.
  MAX_EVENTS_PER_BATCH,
};
