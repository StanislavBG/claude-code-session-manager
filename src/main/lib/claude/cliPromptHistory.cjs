'use strict';
/**
 * Remove one session's prompts from the Claude CLI's history file.
 *
 * The CLI appends each prompt typed in the Terminal view to
 * ~/.claude/history.jsonl with its `sessionId`. A long pasted text sits in
 * ~/.claude/paste-cache/<contentHash>.txt, and several rows may name one file.
 *
 * Concurrency: the CLI holds the `<file>.lock` directory (proper-lockfile mkdir
 * protocol) while it writes. We hold the same lock from the read to the write,
 * so no row it appends is lost.
 */
const fsp = require('node:fs/promises');
const path = require('node:path');
const { claudeHome } = require('../scheduler/schedulerPaths.cjs');
const { writeTextAtomic } = require('../util/atomicFs.cjs');
const { tryLock } = require('./claudeJsonApproval.cjs');

const WAIT_MS = 2000;
const RETRY_MS = 40;
const HASH_RE = /^[0-9a-f]{1,128}$/;

/** `promise`, or null when the path does not exist. */
async function orMissing(promise) {
  try { return await promise; } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

/** Split into lines that keep their newline. Bytes, not text: a line may hold invalid UTF-8. */
function splitLines(raw) {
  const lines = [];
  for (let start = 0; start < raw.length;) {
    const nl = raw.indexOf(0x0a, start);
    const end = nl === -1 ? raw.length : nl + 1;
    lines.push(raw.subarray(start, end));
    start = end;
  }
  return lines;
}

function hashesOf(row) {
  return Object.values(row?.pastedContents ?? {})
    .map((p) => p?.contentHash)
    .filter((h) => typeof h === 'string' && HASH_RE.test(h));
}

/** Decide what goes: the number of rows, the bytes that stay, the hashes nothing names any more. */
function plan(raw, ids) {
  const kept = [];
  const dropped = new Set();
  const named = new Set();
  const unparsed = [];
  let rows = 0;
  for (const line of splitLines(raw)) {
    const text = line.toString('utf8');
    let row;
    try { row = JSON.parse(text); } catch { unparsed.push(text); kept.push(line); continue; }
    const mine = ids.has(row?.sessionId);
    if (mine) rows += 1; else kept.push(line);
    for (const hash of hashesOf(row)) (mine ? dropped : named).add(hash);
  }
  const hashes = [...dropped].filter((h) => !named.has(h) && !unparsed.some((t) => t.includes(h)));
  return { rows, rest: Buffer.concat(kept), hashes };
}

async function existingPastes(hashes) {
  const found = [];
  for (const hash of hashes) {
    const file = path.join(claudeHome(), 'paste-cache', `${hash}.txt`);
    const st = await orMissing(fsp.lstat(file));
    if (st && !st.isDirectory()) found.push(file);
  }
  return found;
}

/** Take `lockDir` or throw after WAIT_MS. The lock goes stale for others after 10 s, so `isOurs` tells if it still is ours. */
async function acquireLock(lockDir) {
  const t0 = Date.now();
  while (tryLock(lockDir) !== 'ok') {
    if (Date.now() - t0 >= WAIT_MS) throw new Error(`prompt history lock is held by another process: ${lockDir}`);
    await new Promise((r) => { setTimeout(r, RETRY_MS); });
  }
  const mine = await fsp.stat(lockDir);
  const isOurs = async () => {
    const now = await orMissing(fsp.stat(lockDir));
    return !!now && now.ino === mine.ino && now.mtimeMs === mine.mtimeMs;
  };
  return {
    async assertOurs() {
      if (!(await isOurs())) throw new Error(`prompt history lock was taken over: ${lockDir}`);
    },
    async release() {
      try { if (await isOurs()) await fsp.rmdir(lockDir); } catch { /* already gone */ }
    },
  };
}

/**
 * Remove every history row whose `sessionId` is in `ids`, and each pasted text
 * that only those rows name. A line that is not valid JSON always stays.
 * Throws when the lock stays held; nothing has changed then.
 *
 * @param {{ ids: Iterable<string>, dryRun?: boolean }} args
 * @returns {Promise<{ rows: number, file: string, pastes: string[] }>} `file` is
 *   the real path (links resolved); `pastes` the pasted-text files removed.
 */
async function removeSessionPrompts({ ids, dryRun = false }) {
  const wanted = new Set([...ids].filter((id) => typeof id === 'string' && id));
  const linkPath = path.join(claudeHome(), 'history.jsonl');
  const real = await orMissing(fsp.realpath(linkPath));
  const file = real ?? linkPath;
  const nothing = { rows: 0, file, pastes: [] };
  if (!real || wanted.size === 0) return nothing;

  const lock = dryRun ? null : await acquireLock(`${file}.lock`);
  try {
    const raw = await orMissing(fsp.readFile(file));
    if (!raw) return nothing;
    const { rows, rest, hashes } = plan(raw, wanted);
    if (rows === 0) return nothing;
    const pastes = await existingPastes(hashes);
    if (lock) {
      const mode = (await fsp.stat(file)).mode & 0o777;
      await lock.assertOurs();
      // Texts first: if the write fails, the rows still name them and a second run finishes.
      for (const p of pastes) await orMissing(fsp.unlink(p));
      await lock.assertOurs();
      await writeTextAtomic(file, rest, { mode });
    }
    return { rows, file, pastes };
  } finally {
    if (lock) await lock.release();
  }
}

module.exports = { removeSessionPrompts };
