'use strict';

/**
 * chatCacheState.cjs — says whether resuming an Epic chat would re-write its whole history at
 * full price: its prompt cache has expired AND the history is big enough to matter.
 *
 * Fails toward "not cold": without proof from the transcript, `cold` is false and `reason` says
 * what was missing. Read-only and never throws.
 */

const { resolveEpicTranscriptPath } = require('./epicTranscriptPath.cjs');
const { readTail } = require('../util/fileTail.cjs');

const CHAT_CACHE_TTL_MS = 60 * 60 * 1000;
const MIN_COLD_CONTEXT_TOKENS = 60000;
const TAIL_BYTES = 512 * 1024;

function tokens(v) {
  return Number.isFinite(v) && v > 0 ? v : 0;
}

function unknown(reason, contextTokens = null) {
  return { cold: false, idleMs: null, contextTokens, reason };
}

/**
 * Newest main-chain model call in the tail, or null. The tail's first line may be torn.
 * Stops at a compaction: calls before it describe a history the next turn no longer sends.
 */
function lastMainChainCall(tail) {
  const lines = tail.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    let row;
    try {
      row = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (!row || row.isSidechain === true) continue;
    if (row.type === 'system' && row.subtype === 'compact_boundary') return null;
    if (row.type !== 'assistant') continue;
    if (!row.message?.usage || row.message.model === '<synthetic>') continue;
    return row;
  }
  return null;
}

/**
 * @param {{ cwd: string, claudeSessionId: string, now?: number, deps?: object }} opts
 *   `cwd` is the PROJECT cwd; `now` is epoch ms; `deps` also reaches the path resolver.
 * @returns {{ cold: boolean, idleMs: number|null, contextTokens: number|null, reason: string }}
 */
function readChatCacheState(opts) {
  try {
    const { cwd, claudeSessionId, now = Date.now(), deps = {} } = opts || {};
    // The resolver's `path` is already the newest non-empty file of its existingPaths.
    const transcript = (deps.resolvePath || resolveEpicTranscriptPath)({ cwd, claudeSessionId, deps })?.path;
    const tail = transcript ? readTail(transcript, TAIL_BYTES) : '';
    if (!tail) return unknown('transcript missing, empty or unreadable');

    const call = lastMainChainCall(tail);
    if (!call) return unknown('no main-chain model call in the transcript tail since any compaction');

    const { usage } = call.message;
    const contextTokens =
      tokens(usage.input_tokens) + tokens(usage.cache_creation_input_tokens) + tokens(usage.cache_read_input_tokens);
    const idleMs = now - Date.parse(call.timestamp);
    if (!Number.isFinite(idleMs)) return unknown('last model call has no readable timestamp', contextTokens);

    if (idleMs <= CHAT_CACHE_TTL_MS) return { cold: false, idleMs, contextTokens, reason: 'cache still warm' };
    if (contextTokens < MIN_COLD_CONTEXT_TOKENS) {
      return { cold: false, idleMs, contextTokens, reason: 'cache expired but the context is small' };
    }
    return { cold: true, idleMs, contextTokens, reason: 'cache expired and the context is large' };
  } catch (err) {
    return unknown(`could not read chat state: ${err?.message || err}`);
  }
}

module.exports = { readChatCacheState, CHAT_CACHE_TTL_MS, MIN_COLD_CONTEXT_TOKENS };
