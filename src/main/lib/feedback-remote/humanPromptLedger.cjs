'use strict';

/**
 * humanPromptLedger.cjs — in-memory record of prompts a HUMAN typed into each
 * chat claude session, keyed by claudeSessionId.
 *
 * Why it exists. The cross-project feedback conduit (crossProjectFeedback.cjs)
 * may auto-approve a receiving-project session only when the human explicitly
 * asked for it. An agent's say-so is not evidence of that. This ledger is the
 * ONLY evidence that a human — not an agent, not an external/Web Remote
 * injection, not an inbound proposal's agent-written opening prompt — typed a
 * given prompt. Callers record only prompts that arrived from the human's own
 * chat input, then ask `findHumanPromptContaining` whether a quoted request
 * really appears in one.
 *
 * In-memory by design. Losing the ledger on restart only degrades auto-approve
 * back to the ordinary 'proposed' path — it fails closed, so nothing is
 * persisted to disk.
 *
 * Two lists per session. `prompts` holds human-typed text and is the only list
 * findHumanPromptContaining searches. `questions` holds Needs-you question-card
 * replies ({ question, answer }) recorded by recordQuestionReply: the question
 * text is AGENT-written, so it is never put in `prompts`; only the human's
 * answer texts / delegate notes are. findAffirmedQuestion searches `questions`
 * for a question the human answered affirmatively (isAffirmativeAnswer) or
 * approved with the card's Approve button and no note (a note may qualify the yes).
 *
 * findHumanWords is the one lookup for "what did the human really say": it
 * searches prompts, card answers and the card's Approve / You decide buttons at
 * any length, and returns { text, at, via, key, question?, replyTo? }. It proves
 * WHO spoke (never agent text) and leaves WHAT they meant to the agent: no
 * keywords or negation lists, only a bare refusal ('no', 'not now') is ignored.
 *
 * Bounds (each list): 10 entries per session, 24h TTL, 200 sessions (least-recently-
 * recorded evicted), 20000 chars per stored prompt. Pure Node, no Electron.
 */

const MIN_QUOTE_CHARS = 20;
const MAX_PER_SESSION = 10;
const TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 200;
const MAX_TEXT_CHARS = 20000;
/** Opt-in short whole-message floor (agentOps only): >= 8 chars, >= 2 words. */
const MIN_SHORT_WHOLE_CHARS = 8;
const DEDUPE_MS = 1000;

/** @typedef {{ text: string, norm: string, at: number, replyTo?: string, queued?: boolean }} PromptEntry */
/** @typedef {{ question: string, answer: { kind: 'answer', text: string } | { kind: 'delegate', note?: string } | { kind: 'approve', note?: string }, norm: string, at: number }} QuestionEntry */
/** @type {Map<string, { prompts: PromptEntry[], questions: QuestionEntry[] }>} */
const ledger = new Map();

/** @param {string} s */
function normalize(s) {
  return s.replace(/\s+/g, ' ').trim().toLowerCase();
}

/** @param {string} id @param {number} now */
function touchSession(id, now) {
  const prior = ledger.get(id) || { prompts: [], questions: [] };
  const rec = {
    prompts: prior.prompts.filter((e) => now - e.at <= TTL_MS),
    questions: prior.questions.filter((e) => now - e.at <= TTL_MS),
  };
  // Re-insert so Map order is least-recently-recorded first.
  ledger.delete(id);
  ledger.set(id, rec);
  while (ledger.size > MAX_SESSIONS) {
    const oldest = ledger.keys().next().value;
    if (oldest === undefined) break;
    ledger.delete(oldest);
  }
  return rec;
}

/** @param {PromptEntry[]} list @param {string} text @param {number} now @param {unknown} [replyTo] @param {boolean} [queued] */
function pushPrompt(list, text, now, replyTo, queued = false) {
  const stored = text.slice(0, MAX_TEXT_CHARS);
  const norm = normalize(stored);
  // A delivery of a prompt recorded at enqueue time (queued, not yet delivered)
  // is the same prompt at any delay: clear the flag, don't re-record. The flag
  // lasts until delivery or removeQueuedPrompt, capped by the entry's TTL_MS.
  if (!queued) {
    const pending = list.find((e) => e.queued && e.norm === norm);
    if (pending) {
      delete pending.queued;
      if (!pending.replyTo && typeof replyTo === 'string' && replyTo.trim()) pending.replyTo = replyTo.slice(-MAX_TEXT_CHARS);
      return;
    }
  }
  // Identical text within DEDUPE_MS (queued-at-enqueue record + delivery) is one prompt.
  const last = list[list.length - 1];
  if (last && last.norm === norm && Math.abs(now - last.at) <= DEDUPE_MS) {
    if (!last.replyTo && typeof replyTo === 'string' && replyTo.trim()) last.replyTo = replyTo.slice(-MAX_TEXT_CHARS);
    return;
  }
  /** @type {PromptEntry} */
  const entry = { text: stored, norm, at: now };
  // replyTo is AGENT text (the turn the human replied to): kept only to locate
  // what a consent reply refers to; never searched as the human's words.
  if (typeof replyTo === 'string' && replyTo.trim()) entry.replyTo = replyTo.slice(-MAX_TEXT_CHARS);
  if (queued) entry.queued = true;
  list.push(entry);
  while (list.length > MAX_PER_SESSION) list.shift();
}

/**
 * @param {unknown} claudeSessionId
 * @param {unknown} text
 * @param {number} [now]
 * @param {unknown} [replyTo] final assistant text of the turn right before this prompt
 * @param {{ queued?: boolean }} [opts] queued: recorded at enqueue time; the
 *   next non-queued record of the same text (its delivery) is deduped into it.
 */
function recordHumanPrompt(claudeSessionId, text, now = Date.now(), replyTo = undefined, opts = {}) {
  try {
    if (typeof claudeSessionId !== 'string' || !claudeSessionId) return;
    if (typeof text !== 'string' || !text.trim()) return;
    pushPrompt(touchSession(claudeSessionId, now).prompts, text, now, replyTo, !!(opts && opts.queued));
  } catch {
    /* never throws */
  }
}

/**
 * Record a Needs-you question-card reply. answers[i] answers questions[i]:
 * { kind:'answer', text }, { kind:'delegate', note? } or { kind:'approve', note? }. Malformed input is
 * ignored whole; never throws.
 * @param {unknown} claudeSessionId
 * @param {unknown} reply
 * @param {number} [now]
 */
function recordQuestionReply(claudeSessionId, reply, now = Date.now()) {
  try {
    if (typeof claudeSessionId !== 'string' || !claudeSessionId) return;
    if (!reply || typeof reply !== 'object') return;
    const { questions, answers } = /** @type {{ questions?: unknown, answers?: unknown }} */ (reply);
    if (!Array.isArray(questions) || !Array.isArray(answers)) return;
    if (questions.length === 0 || questions.length !== answers.length) return;
    /** @type {Array<{ question: string, answer: QuestionEntry['answer'] }>} */
    const pairs = [];
    for (let i = 0; i < questions.length; i++) {
      const q = questions[i];
      const a = answers[i];
      if (typeof q !== 'string' || !q.trim() || !a || typeof a !== 'object') return;
      if (a.kind === 'answer') {
        if (typeof a.text !== 'string') return;
        pairs.push({ question: q.slice(0, MAX_TEXT_CHARS), answer: { kind: 'answer', text: a.text.slice(0, MAX_TEXT_CHARS) } });
      } else if (a.kind === 'delegate' || a.kind === 'approve') {
        if (a.note !== undefined && typeof a.note !== 'string') return;
        pairs.push({
          question: q.slice(0, MAX_TEXT_CHARS),
          answer: a.note === undefined ? { kind: a.kind } : { kind: a.kind, note: a.note.slice(0, MAX_TEXT_CHARS) },
        });
      } else return;
    }
    const rec = touchSession(claudeSessionId, now);
    for (const p of pairs) {
      const human = p.answer.kind === 'answer' ? p.answer.text : p.answer.note;
      if (typeof human === 'string' && human.trim()) pushPrompt(rec.prompts, human, now);
      rec.questions.push({ question: p.question, answer: p.answer, norm: normalize(p.question), at: now });
      while (rec.questions.length > MAX_PER_SESSION) rec.questions.shift();
    }
  } catch {
    /* never throws */
  }
}

const AFFIRM_RE = /^(?:yes|y|yep|yeah|yup|ok|okay|sure|approved|approve|do it|go ahead|go for it)(?:,? please)?(?:,? (?:turn it on|go ahead|do it))?(?:,? please)?$/;

/**
 * True only when the WHOLE answer is a bare affirmation. Conservative: any
 * qualifier ('but', 'only', 'after', 'not', …) makes it false.
 * @param {unknown} text
 */
function isAffirmativeAnswer(text) {
  if (typeof text !== 'string' || text.length > 60) return false;
  const t = normalize(text).replace(/[.!\s]+$/, '');
  return AFFIRM_RE.test(t);
}

/**
 * @param {unknown} claudeSessionId
 * @param {unknown} quote
 * @param {number} [now]
 * @returns {{ question: string, answer: string, at: number } | null}
 */
function findAffirmedQuestion(claudeSessionId, quote, now = Date.now()) {
  try {
    if (typeof claudeSessionId !== 'string' || typeof quote !== 'string') return null;
    const q = normalize(quote);
    if (q.length < MIN_QUOTE_CHARS) return null;
    const rec = ledger.get(claudeSessionId);
    if (!rec) return null;
    const list = rec.questions;
    for (let i = list.length - 1; i >= 0; i--) {
      const e = list[i];
      if (now - e.at > TTL_MS || !e.norm.includes(q)) continue;
      if (e.answer.kind === 'answer' && isAffirmativeAnswer(e.answer.text)) {
        return { question: e.question, answer: e.answer.text, at: e.at };
      }
      if (e.answer.kind === 'approve' && !(e.answer.note || '').trim()) {
        return { question: e.question, answer: 'Approved', at: e.at };
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * @param {unknown} claudeSessionId
 * @param {unknown} quote
 * @param {number} [now]
 * @param {{ allowShortWhole?: boolean }} [opts] allowShortWhole (agentOps only):
 *   a quote under MIN_QUOTE_CHARS matches only an exact WHOLE prompt of
 *   >= MIN_SHORT_WHOLE_CHARS chars and >= 2 words.
 * @returns {{ text: string, at: number } | null}
 */
function findHumanPromptContaining(claudeSessionId, quote, now = Date.now(), opts = {}) {
  try {
    if (typeof claudeSessionId !== 'string' || typeof quote !== 'string') return null;
    const q = normalize(quote);
    const short = q.length < MIN_QUOTE_CHARS;
    if (short && !(opts && opts.allowShortWhole === true
      && q.length >= MIN_SHORT_WHOLE_CHARS && q.split(' ').length >= 2)) return null;
    const rec = ledger.get(claudeSessionId);
    if (!rec) return null;
    const live = rec.prompts.filter((e) => now - e.at <= TTL_MS);
    rec.prompts = live;
    rec.questions = rec.questions.filter((e) => now - e.at <= TTL_MS);
    if (live.length === 0 && rec.questions.length === 0) ledger.delete(claudeSessionId);
    for (let i = live.length - 1; i >= 0; i--) {
      const n = live[i].norm;
      const hit = short ? (n === q || n.replace(/[.!?\s]+$/, '') === q) : n.includes(q);
      if (hit) return { text: live[i].text, at: live[i].at };
    }
    return null;
  } catch {
    return null;
  }
}

/** Same strings as src/renderer/lib/questionReply.ts (a test keeps them equal). */
const CHOICE_TEXT = {
  delegate: 'You decide — make the call you judge best and tell me what you chose.',
  approve: 'Approved. Go ahead with what you proposed.',
};
const RECENT_MESSAGES = 3;
const BARE_REFUSALS = new Set(['no', 'nope', 'nah', 'no thanks', 'no thank you', "don't", 'do not', 'not now', 'not yet']);

/** @param {unknown} text */
function isBareRefusal(text) {
  if (typeof text !== 'string') return false;
  const t = normalize(text).replace(/[’‘`]/g, "'").replace(/[^\p{L}\p{N}']+$/u, '');
  return BARE_REFUSALS.has(t);
}

/** @param {string} s */
function stripWords(s) {
  let t = normalize(s);
  const m = /^(["'“‘”’])(.*)(["'”’“‘])$/.exec(t);
  if (m) t = m[2].trim();
  return t.replace(/[.!?\s]+$/, '');
}

/**
 * Find what the human really said, at any length. Proves WHO spoke; the agent
 * interprets WHAT they meant. Never throws.
 * @param {unknown} claudeSessionId
 * @param {unknown} quote
 * @param {number} [now]
 * @returns {{ text: string, at: number, via: 'prompt'|'answer'|'approve'|'delegate', key: string, question?: string, replyTo?: string } | null}
 */
function findHumanWords(claudeSessionId, quote, now = Date.now()) {
  try {
    if (typeof claudeSessionId !== 'string' || !claudeSessionId || typeof quote !== 'string') return null;
    const q = stripWords(quote);
    if (!q || !/[\p{L}\p{N}]/u.test(q)) return null;
    const rec = ledger.get(claudeSessionId);
    if (!rec) return null;
    const prompts = rec.prompts.filter((e) => now - e.at <= TTL_MS);
    const questions = rec.questions.filter((e) => now - e.at <= TTL_MS);
    const recentAts = new Set([...new Set([...prompts, ...questions].map((e) => e.at))].sort((a, b) => b - a).slice(0, RECENT_MESSAGES));
    const long = q.length >= MIN_QUOTE_CHARS;
    const mk = (at, id) => `${claudeSessionId}|${at}|${id}`;
    const choiceNorm = { delegate: stripWords(CHOICE_TEXT.delegate), approve: stripWords(CHOICE_TEXT.approve) };

    for (let i = prompts.length - 1; i >= 0; i--) {
      const e = prompts[i];
      if (isBareRefusal(e.text)) continue;
      const m = stripWords(e.text);
      const kind = ['approve', 'delegate'].find((k) => m === choiceNorm[k] || m.startsWith(`${choiceNorm[k]}. my note:`) || m.startsWith(`${choiceNorm[k]} my note:`));
      const hit = long ? m.includes(q) : m === q;
      if (!hit) continue;
      if ((kind || !long) && !recentAts.has(e.at)) continue;
      const qe = questions.find((x) => x.at === e.at && (x.answer.kind === 'answer'
        ? normalize(x.answer.text) === e.norm : normalize(x.answer.note || '') === e.norm));
      if (qe) {
        return { text: e.text, at: e.at, via: qe.answer.kind, key: mk(e.at, qe.question), question: qe.question };
      }
      const out = { text: e.text, at: e.at, via: kind || 'prompt', key: mk(e.at, e.text) };
      if (e.replyTo) out.replyTo = e.replyTo;
      return out;
    }

    for (let i = questions.length - 1; i >= 0; i--) {
      const e = questions[i];
      const a = e.answer;
      if (a.kind === 'approve' || a.kind === 'delegate') {
        const note = (a.note || '').trim();
        const btn = choiceNorm[a.kind];
        const withNote = note ? stripWords(`${CHOICE_TEXT[a.kind]} My note: ${note}`) : null;
        const buttonHit = q === btn || (long && btn.includes(q)) || (withNote !== null && q === withNote);
        const questionHit = long && e.norm.includes(q);
        if (!(buttonHit && recentAts.has(e.at)) && !questionHit) continue;
        return {
          text: note ? `${CHOICE_TEXT[a.kind]} My note: ${note}` : CHOICE_TEXT[a.kind],
          at: e.at, via: a.kind, key: mk(e.at, e.question), question: e.question,
        };
      }
      if (long && e.norm.includes(q) && a.text.trim() && !isBareRefusal(a.text)) {
        return { text: a.text, at: e.at, via: 'answer', key: mk(e.at, e.question), question: e.question };
      }
    }
    return null;
  } catch {
    return null;
  }
}

const CONSENT_MAX_CHARS = 200;
const CONSENT_RE = /^(?:you do it|do it|go ahead|please do|approved|okay|ok|yes|sure)(?![a-z0-9'])/;

/**
 * A consent reply: a live human prompt with a replyTo, at most 200 chars,
 * starting on a word boundary with a consent phrase and carrying no
 * negation/deferral token anywhere. The quote must be the whole normalized
 * prompt, or a >= MIN_QUOTE_CHARS substring of its first sentence.
 * @param {unknown} claudeSessionId
 * @param {unknown} quote
 * @param {number} [now]
 * @returns {{ text: string, replyTo: string, at: number } | null}
 */
function findConsentReply(claudeSessionId, quote, now = Date.now()) {
  try {
    if (typeof claudeSessionId !== 'string' || typeof quote !== 'string') return null;
    const q = normalize(quote);
    if (!q) return null;
    const rec = ledger.get(claudeSessionId);
    if (!rec) return null;
    const { NEGATION_RE, sentenceSpans } = require('./humanQuoteSentences.cjs');
    for (let i = rec.prompts.length - 1; i >= 0; i--) {
      const e = rec.prompts[i];
      if (now - e.at > TTL_MS || !e.replyTo || e.text.length > CONSENT_MAX_CHARS) continue;
      const p = e.norm.replace(/[’‘`]/g, "'");
      if (!CONSENT_RE.test(p) || NEGATION_RE.test(p)) continue;
      const whole = q === e.norm || q === e.norm.replace(/[.!\s]+$/, '');
      let ok = whole;
      if (!ok && q.length >= MIN_QUOTE_CHARS) {
        const first = sentenceSpans(e.text)[0];
        ok = !!first && first.body.includes(q);
      }
      if (ok) return { text: e.text, replyTo: e.replyTo, at: e.at };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * The renderer removed a queued (undelivered) prompt: clear its queued flag so
 * a later fresh send of the same text records a new entry. The entry itself
 * stays — the human did type it. Never throws.
 * @param {unknown} claudeSessionId @param {unknown} text
 */
function removeQueuedPrompt(claudeSessionId, text) {
  try {
    if (typeof claudeSessionId !== 'string' || typeof text !== 'string') return;
    const rec = ledger.get(claudeSessionId);
    if (!rec) return;
    const norm = normalize(text.slice(0, MAX_TEXT_CHARS));
    for (const e of rec.prompts) if (e.queued && e.norm === norm) delete e.queued;
  } catch {
    /* never throws */
  }
}

/** @param {string} claudeSessionId -> number of prompt entries (tests only). */
function __entryCountForTest(claudeSessionId) {
  const rec = ledger.get(claudeSessionId);
  return rec ? rec.prompts.length : 0;
}

function _resetForTests() {
  ledger.clear();
}

module.exports = {
  recordHumanPrompt,
  findHumanPromptContaining,
  findHumanWords,
  isBareRefusal,
  CHOICE_TEXT,
  recordQuestionReply,
  findAffirmedQuestion,
  isAffirmativeAnswer,
  findConsentReply,
  normalize,
  MIN_QUOTE_CHARS,
  MIN_SHORT_WHOLE_CHARS,
  MAX_TEXT_CHARS,
  removeQueuedPrompt,
  __entryCountForTest,
  _resetForTests,
};
