// @ts-check
'use strict';

/**
 * contextWindow.cjs — the context window, in tokens, the Claude CLI uses for a model id: the
 * number its /context command prints its percentage against.
 *
 * Measured 2026-12-25 with `claude -p --model <id> /context`, CLI 2.1.357. The CLI fills a
 * 1M-capable model only up to 400k by default before it compacts, and /context prints its
 * percentage against that 400k. Measured precedence:
 *   - env CLAUDE_CODE_AUTO_COMPACT_WINDOW=800000 with setting autoCompactWindow=300000: 800k
 *   - setting autoCompactWindow=300000 alone: 300k
 *   - env 800000 on claude-haiku-4-5: stayed 200k
 *   - CLAUDE_CODE_DISABLE_1M_CONTEXT=1 on Opus 5.6: 200k
 *   - claude-opus-4-6[1m]: 1m, while opus[1m] (Opus 5.6): 400k
 *
 * /context on a session that was just resumed can print 1m instead of 400k: the CLI docs say its
 * window is only settled after the next reply. The 400k is the documented default
 * (code.claude.com/docs/en/model-config, "Compaction near 400K on a 1M model").
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_WINDOW = 400000;
const SMALL_WINDOW = 200000;
const MAX_WINDOW = 1000000;

// Models with a 200k window unless the id carries a [1m] tag. The bare claude-opus-4 and
// claude-sonnet-4 never match claude-opus-4-7 and later: see STEM_CONTINUATION_RE.
const SMALL_STEMS = Object.freeze([
  'claude-haiku-4-5', 'claude-haiku-3',
  'claude-opus-4-6', 'claude-opus-4-5', 'claude-opus-4-1', 'claude-opus-4-0', 'claude-opus-4',
  'claude-sonnet-4-6', 'claude-sonnet-4-5', 'claude-sonnet-4-0', 'claude-sonnet-4',
]);
const SMALL_FAMILY_PREFIX = 'claude-3-';

// What may follow a stem: nothing, a -YYYYMMDD date, a Bedrock -v1 version, a `[1m]` tag, or a
// Vertex `@` version.
const STEM_CONTINUATION_RE = /^(?:$|-\d{8}(?!\d)|-v\d|\[|@)/;

/**
 * A positive integer from a number or numeric string, else null.
 * @param {unknown} v
 * @returns {number | null}
 */
function positiveInt(v) {
  if (typeof v !== 'number' && typeof v !== 'string') return null;
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * @param {string} id
 * @param {string} stem
 */
function matchesStem(id, stem) {
  return id.startsWith(stem) && STEM_CONTINUATION_RE.test(id.slice(stem.length));
}

/** @param {string} id  lower case, starting at 'claude-' */
function isSmallModel(id) {
  return id.startsWith(SMALL_FAMILY_PREFIX)
    || SMALL_STEMS.some((stem) => matchesStem(id, stem));
}

/**
 * Pure. Returns null for anything that is not a Claude model id.
 * `modelWindows` maps a model name to the size saved for it, null for "auto"; a match beats
 * `compactWindow`.
 * @param {unknown} modelId
 * @param {{ compactWindow?: number | null, disable1m?: boolean, modelWindows?: Record<string, number | null> }} [opts]
 * @returns {number | null}
 */
function contextWindowFor(modelId, { compactWindow = null, disable1m = false, modelWindows = {} } = {}) {
  if (typeof modelId !== 'string') return null;
  const lower = modelId.toLowerCase();
  const start = lower.indexOf('claude-');
  if (start === -1) return null;
  const id = lower.slice(start); // drops a provider prefix such as `us.anthropic.`

  let max = MAX_WINDOW;
  let fallback = DEFAULT_WINDOW;
  if (isSmallModel(id)) {
    max = id.includes('[1m]') ? MAX_WINDOW : SMALL_WINDOW;
    fallback = max;
  }
  if (disable1m) max = SMALL_WINDOW;
  const saved = Object.keys(modelWindows).find((name) => matchesStem(id, name.toLowerCase()));
  const chosen = saved === undefined ? compactWindow : modelWindows[saved];
  return Math.min(max, positiveInt(chosen) ?? fallback);
}

/**
 * @param {unknown} v
 * @returns {Record<string, unknown>}
 */
function asRecord(v) {
  return v !== null && typeof v === 'object' ? /** @type {Record<string, unknown>} */ (v) : {};
}

/**
 * The settings that change the window. Process env wins over the env block of
 * ~/.claude/settings.json, which wins over its per-model modelSettings (where /autocompact saves),
 * which wins over its autoCompactWindow. `modelWindows` is present only when it applies. Never throws: with no readable
 * settings file the process env still applies.
 * @param {{ env?: Record<string, string | undefined>, readFile?: (p: string) => string, homeDir?: string }} [deps]
 * @returns {{ compactWindow: number | null, disable1m: boolean, modelWindows?: Record<string, number | null> }}
 */
function readCompactWindowSettings({
  env = process.env,
  readFile = (p) => fs.readFileSync(p, 'utf8'),
  homeDir = os.homedir(),
} = {}) {
  /** @type {Record<string, unknown>} */
  let settings = {};
  try {
    settings = asRecord(JSON.parse(readFile(path.join(homeDir, '.claude', 'settings.json'))));
  } catch {
    // Missing or invalid file: the process env alone decides.
  }
  const fileEnv = asRecord(settings.env);
  const disable = env.CLAUDE_CODE_DISABLE_1M_CONTEXT ?? fileEnv.CLAUDE_CODE_DISABLE_1M_CONTEXT;
  const disable1m = ['1', 'true'].includes(String(disable).trim().toLowerCase());
  const fromEnv = positiveInt(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW)
    ?? positiveInt(fileEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
  if (fromEnv !== null) return { compactWindow: fromEnv, disable1m };

  /** @type {Record<string, number | null>} */
  const modelWindows = {};
  for (const [name, entry] of Object.entries(asRecord(settings.modelSettings))) {
    const raw = asRecord(entry).autoCompactWindow;
    const size = positiveInt(raw);
    if (size !== null || raw === 'auto') modelWindows[name] = size;
  }
  return {
    compactWindow: positiveInt(settings.autoCompactWindow),
    disable1m,
    ...(Object.keys(modelWindows).length ? { modelWindows } : {}),
  };
}

module.exports = { contextWindowFor, readCompactWindowSettings };
