// @ts-check
'use strict';

/**
 * Route-neutral sentence helpers shared by the human-quote checks
 * (scheduler/slotsRoute.cjs, scheduler/usageHoldRoute.cjs). Each route keeps
 * its own word rules; only sentence splitting and quote location live here.
 */

/** @typedef {{ body: string, start: number, end: number, term: string }} SentenceSpan */

/**
 * Sentence spans of `text`: split on . ! ? ; and line breaks, the terminator
 * kept with its sentence; a decimal ("14.5") is not split. Returns the
 * lowercased, whitespace-collapsed body (decimals masked '#'), its trimmed
 * [start, end) in `text`, and the terminator ('' at the end of the text).
 * @param {string} text
 * @returns {SentenceSpan[]}
 */
function sentenceSpans(text) {
  // Same-length mask keeps indices aligned with `text`.
  const masked = text.toLowerCase().replace(/(\d)[.,](?=\d)/g, '$1#');
  /** @type {SentenceSpan[]} */
  const out = [];
  const sentence = /([^.!?;\r\n]*)([.!?;\r\n]|$)/g;
  let m;
  while ((m = sentence.exec(masked)) !== null) {
    const raw = m[1];
    const lead = raw.length - raw.replace(/^\s+/, '').length;
    const trail = raw.length - raw.replace(/\s+$/, '').length;
    const start = m.index + lead;
    const end = m.index + raw.length - trail;
    if (end > start) out.push({ body: raw.replace(/\s+/g, ' ').trim(), start, end, term: m[2] });
    if (m[2] === '') break; // end of the text
    if (m[0] === '') sentence.lastIndex++;
  }
  return out;
}

/** True when the sentence is a question (ended by '?'). @param {{ term: string }} s */
function isQuestion(s) {
  return s.term === '?';
}

/**
 * For each occurrence of `quote` in `promptText` (located the way
 * humanPromptLedger matches: lowercased, whitespace collapsed), the prompt
 * sentences that contain the quote or lie wholly inside it. A sentence the
 * quote only partly overlaps is never included. Empty when not found.
 * @param {string} promptText
 * @param {string} quote
 * @returns {SentenceSpan[][]}
 */
function sentencesAtQuote(promptText, quote) {
  const q = quote.replace(/\s+/g, ' ').trim().toLowerCase();
  if (!q) return [];
  const lower = promptText.toLowerCase();
  let norm = '';
  /** @type {number[]} */
  const map = [];
  for (let i = 0; i < lower.length; i++) {
    if (/\s/.test(lower[i])) {
      if (norm.length && norm[norm.length - 1] !== ' ') { norm += ' '; map.push(i); }
    } else { norm += lower[i]; map.push(i); }
  }
  const sentences = sentenceSpans(promptText);
  /** @type {SentenceSpan[][]} */
  const out = [];
  for (let at = norm.indexOf(q); at !== -1; at = norm.indexOf(q, at + 1)) {
    const qs = map[at];
    const qe = map[at + q.length - 1] + 1;
    out.push(sentences.filter((s) => (s.start <= qs && qe <= s.end) || (qs <= s.start && s.end <= qe)));
  }
  return out;
}

/**
 * Negation/deferral tokens: any match means a text is not plain consent.
 * Word-bounded; "n't" matches as a suffix. Callers lowercase and fold curly
 * quotes to "'" first. Shared by taskSwitchRoute and humanPromptLedger.
 */
const NEGATION_RE = /(^|[^a-z0-9])(no|not|never|later|wait|hold|cancel|pause|instead|unless|but|only|after)($|[^a-z0-9])|n't/;

module.exports = { sentenceSpans, isQuestion, sentencesAtQuote, NEGATION_RE };
