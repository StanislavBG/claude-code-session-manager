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

module.exports = { parseTurn, STOP_WORDS, CONFIRM_WORDS, DENY_WORDS };
