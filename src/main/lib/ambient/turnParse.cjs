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
    if (toks.length < MIN_ECHO_WORDS) return raw.trim();
    let bestLen = 0;
    for (const sp of spoken.slice(0, MAX_SPOKEN)) {
      if (typeof sp !== 'string') continue;
      const sw = sp.split(/\s+/).map(wordKey).filter(Boolean).slice(0, MAX_SPOKEN_WORDS);
      if (sw.length < MIN_ECHO_WORDS) continue;
      const maxI = Math.min(toks.length, sw.length * 2);
      // D[i][j]: text prefix i vs spoken window ending at j, free start.
      let prev = new Array(sw.length + 1).fill(0);
      for (let i = 1; i <= maxI; i++) {
        const cur = new Array(sw.length + 1);
        cur[0] = i;
        let best = cur[0];
        for (let j = 1; j <= sw.length; j++) {
          const sub = prev[j - 1] + (toks[i - 1].k === sw[j - 1] ? 0 : 1);
          cur[j] = Math.min(sub, prev[j] + 1, cur[j - 1] + 1);
          if (cur[j] < best) best = cur[j];
        }
        if (i >= MIN_ECHO_WORDS && i > bestLen && best <= Math.max(1, Math.floor(i / 4)) && i - best >= MIN_ECHO_WORDS) {
          bestLen = i;
        }
        prev = cur;
      }
    }
    if (!bestLen) return raw.trim();
    return raw.slice(toks[bestLen - 1].end).trim();
  } catch {
    return typeof text === 'string' ? text.trim() : '';
  }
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
