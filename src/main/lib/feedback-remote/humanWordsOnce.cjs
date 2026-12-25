// @ts-check
'use strict';

// humanPromptLedger.cjs proves WHO spoke; this helper limits one human message
// to ONE change. State is in memory only; no I/O, no await between check and record.

const HUMAN_WORDS_NOT_FOUND = 'the quoted words were not found among what the human said in this chat in the last 24 hours '
  + '(an app restart clears that record). Any wording counts: quote their message, or their answer to a question card, '
  + 'exactly as they gave it. If it is gone, ask your question again and quote the new answer';
const REQUEST_ALREADY_USED = 'this human message already authorized one change; send all values in one call, '
  + 'or ask the human a new question and quote the new answer';
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * @param {{ ttlMs?: number }} [opts]
 */
function createHumanWordsOnce(opts) {
  const ttlMs = opts && typeof opts.ttlMs === 'number' ? opts.ttlMs : DEFAULT_TTL_MS;
  /** @type {Map<string, number>} */
  const used = new Map();
  return {
    /** @param {string} key @param {number} now @returns {boolean} true when the key was free and is now held */
    reserve(key, now) {
      for (const [k, at] of used) if (now - at > ttlMs) used.delete(k);
      if (used.has(key)) return false;
      used.set(key, now);
      return true;
    },
    /** @param {string} key */
    release(key) { used.delete(key); },
    /** @param {string} key @param {number} now */
    touch(key, now) { used.set(key, now); },
  };
}

module.exports = { createHumanWordsOnce, HUMAN_WORDS_NOT_FOUND, REQUEST_ALREADY_USED };
