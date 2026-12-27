'use strict';
/**
 * waitLimit — the two optional PRD fields that go with `preflight`:
 *   waitsFor   one plain line saying what the job waits for
 *   waitUntil  the last date (YYYY-MM-DD, this machine's local time) it may wait
 *
 * One validator for createPrd and remote.updatePrd, so they never disagree.
 * The past / too-far date rules apply only when a value is being set; a stored
 * date is read with isCalendarDate, whatever day it is.
 *
 * No requires here: prdFrontmatter.cjs loads this file.
 */

const WAITS_FOR_MAX_CHARS = 200;
const WAIT_UNTIL_MAX_DAYS = 180;
const DEFAULT_WAIT_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

/** @returns {[number, number, number]|null} year, month index, day of a real YYYY-MM-DD date. */
function dateParts(value) {
  const m = typeof value === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null;
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])];
  const date = new Date(y, mo, d);
  return date.getFullYear() === y && date.getMonth() === mo && date.getDate() === d ? [y, mo, d] : null;
}

const isCalendarDate = (value) => dateParts(value) !== null;

/**
 * @param {unknown} value
 * @returns {string|null} trimmed line, or null when empty/absent.
 * @throws {Error} for a non-string, multi-line or over-long value.
 */
function normalizeWaitsFor(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new Error('waitsFor must be a string.');
  const line = value.trim();
  if (!line) return null;
  // U+2028/U+2029 too: the line regexes that read frontmatter stop at them.
  if (/[\r\n\u2028\u2029]/.test(line)) throw new Error('waitsFor must be one line (no newline).');
  if (line.length > WAITS_FOR_MAX_CHARS) {
    throw new Error(`waitsFor must be at most ${WAITS_FOR_MAX_CHARS} characters (got ${line.length}).`);
  }
  return line;
}

/**
 * @param {unknown} value
 * @param {number} [now] epoch ms
 * @returns {string|null} the date, or null when empty/absent.
 * @throws {Error} for anything but a real date from today to 180 days ahead.
 */
function normalizeWaitUntil(value, now = Date.now()) {
  if (value === undefined || value === null) return null;
  const text = typeof value === 'string' ? value.trim() : value;
  if (text === '') return null;
  const parts = dateParts(text);
  if (!parts) throw new Error('waitUntil must be a real date in the form YYYY-MM-DD.');
  const day = new Date(...parts).getTime();
  const today = new Date(now);
  const [y, m, d] = [today.getFullYear(), today.getMonth(), today.getDate()];
  if (day < new Date(y, m, d).getTime()) throw new Error(`waitUntil ${text} is in the past.`);
  if (day > new Date(y, m, d + WAIT_UNTIL_MAX_DAYS).getTime()) {
    throw new Error(`waitUntil ${text} is too far ahead: at most ${WAIT_UNTIL_MAX_DAYS} days from today.`);
  }
  return text;
}

/**
 * Check both fields together, including that a value has a preflight to go with.
 * A null result means "no key": the field was absent or blank.
 * @param {{ preflight?: unknown, waitsFor?: unknown, waitUntil?: unknown }} fields
 * @param {number} [now] epoch ms
 * @returns {{ ok: true, waitsFor: string|null, waitUntil: string|null } | { ok: false, error: string }}
 */
function normalizeWaitFields(fields, now = Date.now()) {
  try {
    const waitsFor = normalizeWaitsFor(fields.waitsFor);
    const waitUntil = normalizeWaitUntil(fields.waitUntil, now);
    const set = waitsFor ? 'waitsFor' : waitUntil ? 'waitUntil' : null;
    if (set && !hasPreflight(fields.preflight)) {
      throw new Error(`${set} needs a preflight: it describes the wait for that command to pass.`);
    }
    return { ok: true, waitsFor, waitUntil };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function hasPreflight(preflight) {
  return typeof preflight === 'string' && preflight.trim() !== '';
}

/**
 * The last moment a queue row may wait: the end of its waitUntil day in local
 * time, else 30 days after its hold's waitFrom (a hold with none: its since),
 * else null (not held, no date).
 * @param {{ waitUntil?: unknown, preflightHold?: { since?: string, waitFrom?: string }|null }|null|undefined} row
 * @returns {number|null} epoch ms
 */
function lastWaitAt(row) {
  const parts = dateParts(row?.waitUntil);
  if (parts) return new Date(...parts, 23, 59, 59, 999).getTime();
  const hold = row?.preflightHold;
  const from = [hold?.waitFrom, hold?.since].map((at) => Date.parse(at ?? '')).find(Number.isFinite);
  return from === undefined ? null : from + DEFAULT_WAIT_DAYS * DAY_MS;
}

/** Whether the row names a last date and that day is over. */
function isWaitUntilPast(row, now = Date.now()) {
  return isCalendarDate(row?.waitUntil) && lastWaitAt(row) < now;
}

/** The error of a row stopped at its last date. `lastAt` is its lastWaitAt. */
function waitExpiredError({ lastAt, waitsFor, command }) {
  const d = new Date(lastAt);
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return `waited until ${day}, but the precondition never came true: ${waitsFor || command}`;
}

module.exports = {
  normalizeWaitsFor,
  normalizeWaitUntil,
  normalizeWaitFields,
  hasPreflight,
  isCalendarDate,
  lastWaitAt,
  isWaitUntilPast,
  waitExpiredError,
  DEFAULT_WAIT_DAYS,
};
