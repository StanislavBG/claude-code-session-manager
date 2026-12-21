'use strict';
/**
 * turnParse.cjs — Ambient Agent plain-code fast path: classify one human
 * utterance (stop / confirm / deny / dictate / agent / empty) without a model call.
 * Spec: session-manager-operations/architecture/ambient-agent.md.
 */

const MAX_LEN = 2000;

// Twin of isStopUtterance's STOP_WORDS in src/renderer/lib/transcriptSanitize.ts — keep in step.
const STOP_WORDS = Object.freeze(['stop', 'cancel', 'never mind', 'nevermind']);
const CONFIRM_WORDS = Object.freeze(['confirm', 'approve', 'yes', 'yes do it', 'do it']);
const DENY_WORDS = Object.freeze(['deny', 'no', "don't"]);

function normalize(s) {
  return s
    .replace(/’/g, "'")
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\s.,!?]+$/u, '');
}

const PROMPT_RE = /^\s*prompt\b\s*:?\s*([\s\S]*)$/i;
const TARGET_RE = /^to\s+([^:,]+?)\s*[:,]\s*([\s\S]*)$/i;

function parseTurn(text) {
  try {
    if (typeof text !== 'string') return { kind: 'empty' };
    const raw = text.slice(0, MAX_LEN);
    const n = normalize(raw);
    if (!n) return { kind: 'empty' };
    if (STOP_WORDS.includes(n)) return { kind: 'stop' };
    if (CONFIRM_WORDS.includes(n)) return { kind: 'confirm' };
    if (DENY_WORDS.includes(n)) return { kind: 'deny' };
    const pm = PROMPT_RE.exec(raw);
    if (pm) {
      const rest = pm[1].trim();
      const tm = TARGET_RE.exec(rest);
      if (tm) {
        const words = tm[2].trim();
        if (!words) return { kind: 'empty' };
        return { kind: 'dictate', target: tm[1].trim(), text: words };
      }
      if (!rest) return { kind: 'empty' };
      return { kind: 'dictate', text: rest };
    }
    return { kind: 'agent', text: raw.trim() };
  } catch {
    return { kind: 'empty' };
  }
}

const MAX_SPOKEN = 5;
const MAX_SPOKEN_WORDS = 120;
const MIN_ECHO_WORDS = 3;

/** @param {string} w */
function wordKey(w) {
  return w.replace(/’/g, "'").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/**
 * Remove the agent's own recently spoken words that the mic heard back, from
 * the start of `text`. Returns the remainder ('' when all was echo).
 * Guard beyond the PRD text: a prefix also needs (length - cost) >= 3, so a
 * 3-word prefix must match exactly (else 'open the browser' vs 'opening the browser' strips).
 * @param {string} text
 * @param {string[]} spoken
 * @returns {string}
 */
function stripEcho(text, spoken) {
  try {
    if (typeof text !== 'string') return '';
    const raw = text.slice(0, MAX_LEN);
    if (!Array.isArray(spoken)) return raw.trim();
    const toks = [];
    const re = /\S+/g;
    let m;
    while ((m = re.exec(raw)) !== null && toks.length < 400) {
      const k = wordKey(m[0]);
      if (k) toks.push({ k, end: m.index + m[0].length });
    }
    const tail = answerTailEcho(raw, toks.map((t) => t.k), spoken);
    if (tail !== null) return tail;
    if (toks.length < MIN_ECHO_WORDS) return raw.trim();
    let bestLen = 0;
    for (const sp of spoken.slice(0, MAX_SPOKEN)) {
      if (typeof sp !== 'string') continue;
      const sw = sp.split(/\s+/).map(wordKey).filter(Boolean).slice(0, MAX_SPOKEN_WORDS);
      if (sw.length < MIN_ECHO_WORDS) continue;
      const keys = toks.slice(0, Math.min(toks.length, sw.length * 2)).map((t) => t.k);
      const rows = alignCost(keys, sw);
      for (let i = MIN_ECHO_WORDS; i <= keys.length; i++) {
        const best = Math.min(...rows[i]);
        if (i > bestLen && best <= Math.max(1, Math.floor(i / 4)) && i - best >= MIN_ECHO_WORDS) bestLen = i;
      }
    }
    if (!bestLen) return raw.trim();
    return raw.slice(toks[bestLen - 1].end).trim();
  } catch {
    return typeof text === 'string' ? text.trim() : '';
  }
}

/**
 * Free-start word edit distance: rows[i][j] = cost of text prefix i against a
 * spoken window ending at j (the window may start anywhere).
 * @param {string[]} textTokens
 * @param {string[]} spokenTokens
 * @returns {number[][]}
 */
function alignCost(textTokens, spokenTokens) {
  const rows = [new Array(spokenTokens.length + 1).fill(0)];
  for (let i = 1; i <= textTokens.length; i++) {
    const prev = rows[i - 1];
    const cur = new Array(spokenTokens.length + 1);
    cur[0] = i;
    for (let j = 1; j <= spokenTokens.length; j++) {
      const sub = prev[j - 1] + (textTokens[i - 1] === spokenTokens[j - 1] ? 0 : 1);
      cur[j] = Math.min(sub, prev[j] + 1, cur[j - 1] + 1);
    }
    rows.push(cur);
  }
  return rows;
}

/**
 * Answer-tail step of stripEcho: when the last segment is a confirm/deny word,
 * decide whether it is part of the echo ('') or the owner's own answer (its
 * trimmed text). Returns null to fall through to the plain prefix match.
 * @param {string} raw
 * @param {string[]} keys wordKey tokens of raw
 * @param {string[]} spoken
 * @returns {string | null}
 */
function answerTailEcho(raw, keys, spoken) {
  const segs = raw.split(/[.!?,;]/).filter((s) => normalize(s));
  if (!segs.length) return null;
  const lastSeg = segs[segs.length - 1];
  const ln = normalize(lastSeg);
  if (!CONFIRM_WORDS.includes(ln) && !DENY_WORDS.includes(ln)) return null;
  const A = lastSeg.split(/\s+/).map(wordKey).filter(Boolean);
  const k = A.length;
  const n = keys.length;
  if (!k || n <= k) return null;
  const P = keys.slice(0, n - k);
  // A short prefix may carry one misheard word when the whole text is >= 3 words.
  const budget = P.length < MIN_ECHO_WORDS ? (n >= MIN_ECHO_WORDS ? 1 : 0) : Math.max(1, Math.floor(P.length / 4));
  let prefixEcho = false;
  for (const sp of spoken.slice(0, MAX_SPOKEN)) {
    if (typeof sp !== 'string') continue;
    const sw = sp.split(/\s+/).map(wordKey).filter(Boolean).slice(0, MAX_SPOKEN_WORDS);
    if (!sw.length) continue;
    const rows = alignCost(P, sw);
    const prev = rows[P.length];
    const short = P.length === 1 ? new Array(sw.length + 1).fill(0) : rows[P.length - 1];
    const lastP = P[P.length - 1];
    for (let j = 1; j <= sw.length; j++) {
      // Echo: P's last token lands exactly on sw[j-1] (the budget may not
      // delete it to pull the answer word into the window), then A follows.
      if (sw[j - 1] === lastP && short[j - 1] <= budget &&
          j + k <= sw.length && A.every((a, x) => sw[j + x] === a)) return '';
      const cost = prev[j];
      if (cost > budget) continue;
      if (P.length >= MIN_ECHO_WORDS && P.length - cost >= MIN_ECHO_WORDS) prefixEcho = true;
    }
  }
  return prefixEcho ? lastSeg.trim() : null;
}

/**
 * Read a confirm/deny said as the last sentence.
 * @param {string} text
 * @returns {'confirm' | 'deny' | null}
 */
function answerTail(text) {
  try {
    if (typeof text !== 'string') return null;
    const segs = text.slice(0, MAX_LEN).split(/[.!?,;]/).map(normalize).filter(Boolean);
    if (!segs.length) return null;
    const last = segs[segs.length - 1];
    if (CONFIRM_WORDS.includes(last)) return 'confirm';
    if (DENY_WORDS.includes(last)) return 'deny';
    return null;
  } catch {
    return null;
  }
}

module.exports = { parseTurn, stripEcho, answerTail, STOP_WORDS, CONFIRM_WORDS, DENY_WORDS };
