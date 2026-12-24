// @ts-check
'use strict';

/**
 * scheduler/utilizationHold.cjs — the one rule deciding whether an automatic
 * (non-human) scheduler tick may dispatch. Pure: no I/O, no clock (`now` is a
 * parameter), so every caller (when-available, job-finish, dispatch-loop,
 * slot-release ticks) agrees.
 *
 * Why every window: during a meter outage the top window (a 5-hour session
 * at 97%) can reset while weekly_all in the same payload is still at 92%
 * until Thursday. Reading only the binding window drops the hold at the
 * session reset and the queue dispatches into the weekly limit (Self,
 * 2026-11-23). A window whose reset has passed is skipped — never read as
 * "no hold" for the others.
 */

/**
 * @typedef {{ window: string | null, percent: number | null, resetsAt: string | null }} UsageWindow
 * @typedef {{
 *   percent: number | null,
 *   window: string | null,
 *   resetsAt: string | null,
 *   known: boolean,
 *   windows: UsageWindow[] | null,
 * }} UtilizationReading
 * @typedef {{
 *   reason: 'manual-fire-policy' | 'utilization-held',
 *   window: string | null,
 *   percent: number | null,
 *   threshold: number | null,
 *   baseThreshold?: number | null,
 *   lane?: 'queue' | 'script',
 *   resetsAt: string | null,
 *   detail: string,
 * }} AutoDispatchHold
 */

/**
 * Reset time as ms, or +Infinity when null/unparseable (counts as "resets last").
 * @param {string | null | undefined} resetsAt
 * @returns {number}
 */
function resetMs(resetsAt) {
  const ms = typeof resetsAt === 'string' ? Date.parse(resetsAt) : NaN;
  return Number.isFinite(ms) ? ms : Infinity;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

/**
 * The pro-rated threshold reaches this in a window's final stretch. 99, not
 * 100: automatic work stops one point short of the account limit so
 * interactive chats keep working until the reset (owner's choice, 2026-11-24).
 * A saved 'pause above' at or above it is returned unchanged by the pro-rated
 * and script lanes (nothing left to raise); the queue lane is still paced.
 */
const PRO_RATE_CEILING = 99;
/** Share of a window left at which the threshold reaches the ceiling (last 2 days of a week). */
const PRO_RATE_FULL_FRACTION = 2 / 7;
/** Length of each usage window kind. */
const WINDOW_LENGTH_MS = Object.freeze({ weekly: 7 * DAY_MS, fiveHour: 5 * HOUR_MS });

/**
 * Window length from its name, or null for an unknown window.
 * @param {string | null | undefined} window
 * @returns {number | null}
 */
function windowLengthMs(window) {
  if (typeof window !== 'string') return null;
  if (/weekly|seven_day/i.test(window)) return WINDOW_LENGTH_MS.weekly;
  if (/five_hour|session/i.test(window)) return WINDOW_LENGTH_MS.fiveHour;
  return null;
}

/**
 * Shared guards of proRatedThreshold and scriptReserveThreshold: null (caller
 * returns base unchanged) on a non-finite base, base >= PRO_RATE_CEILING, an
 * unknown window or an unparseable reset; otherwise the window length and reset.
 * @param {unknown} base
 * @param {string | null | undefined} window
 * @param {string | null | undefined} resetsAt
 * @returns {{ length: number, reset: number } | null}
 */
function knownWindow(base, window, resetsAt) {
  if (typeof base !== 'number' || !Number.isFinite(base)) return null;
  if (base >= PRO_RATE_CEILING) return null;
  const length = windowLengthMs(window);
  if (length === null) return null;
  const reset = resetMs(resetsAt);
  if (!Number.isFinite(reset)) return null;
  return { length, reset };
}

/**
 * Effective 'pause above' value for one window: the owner would rather touch
 * the limit than leave credits unspent, so the threshold rises from `base`
 * (whole window left) linearly to PRO_RATE_CEILING once only
 * PRO_RATE_FULL_FRACTION of the window is left. Never below `base`; unknown
 * window, missing/unparseable reset, or non-finite base -> base unchanged.
 * @param {{ base: number, window: string | null | undefined, resetsAt: string | null | undefined, now: number }} args
 * @returns {number}
 */
function proRatedThreshold({ base, window, resetsAt, now }) {
  const known = knownWindow(base, window, resetsAt);
  if (known === null) return base;
  const { length, reset } = known;
  const f = (reset - now) / length;
  if (!Number.isFinite(f)) return base;
  if (f >= 1) return base;
  if (f <= PRO_RATE_FULL_FRACTION) return PRO_RATE_CEILING;
  const value = base + (PRO_RATE_CEILING - base) * (1 - f) / (1 - PRO_RATE_FULL_FRACTION);
  return Math.max(base, value);
}

/** Points of headroom the paced queue lane starts the weekly window with. */
const PACE_SLACK = 15;
/** Reserve band script-started daily jobs keep above the pro-rated 'pause above'. */
const SCRIPT_RESERVE_POINTS = 6;

/**
 * Queue-lane threshold: spreads the weekly budget evenly across the window
 * (PACE_SLACK at the reset, rising linearly to PRO_RATE_CEILING at the next
 * reset), never above proRatedThreshold. Pacing spreads, never lowers, the
 * weekly total. Non-weekly / unknown window or missing reset -> proRated.
 * A base at the ceiling is paced too: 99 is the highest value the app saves,
 * and passing it through made the pro-rate switch do nothing (Self, 2026-12-23).
 * @param {{ base: number, window: string | null | undefined, resetsAt: string | null | undefined, now: number }} args
 * @returns {number}
 */
function pacedThreshold(args) {
  const { base, window, resetsAt, now } = args;
  if (typeof base !== 'number' || !Number.isFinite(base)) return base;
  const proRated = utilizationHold.proRatedThreshold(args);
  if (windowLengthMs(window) !== WINDOW_LENGTH_MS.weekly) return proRated;
  const reset = resetMs(resetsAt);
  if (!Number.isFinite(reset) || reset <= now) return proRated;
  const elapsed = Math.min(1, Math.max(0, 1 - (reset - now) / WINDOW_LENGTH_MS.weekly));
  return Math.min(proRated, PACE_SLACK + (PRO_RATE_CEILING - PACE_SLACK) * elapsed);
}

/**
 * Script-lane threshold (proRate on only): the pro-rated 'pause above' plus a
 * SCRIPT_RESERVE_POINTS band, capped at PRO_RATE_CEILING, so script-started
 * daily jobs keep running after the usage lane pauses. Non-finite base or
 * base >= PRO_RATE_CEILING -> base. Unknown window, null/unparseable reset or a
 * reset in the past -> base (conservative: no band without a known window).
 * @param {{ base: number, window: string | null | undefined, resetsAt: string | null | undefined, now: number }} args
 * @returns {number}
 */
function scriptReserveThreshold(args) {
  const { base, window, resetsAt, now } = args;
  const known = knownWindow(base, window, resetsAt);
  if (known === null || known.reset <= now) return base;
  return Math.min(PRO_RATE_CEILING, utilizationHold.proRatedThreshold(args) + SCRIPT_RESERVE_POINTS);
}

/**
 * The one lane rule. Flat 'pause above' for every lane by default (owner
 * decision 2026-12-11). proRate === true (saved switch utilizationProRate,
 * owner 2026-12-13) brings back per-lane limits: queue paced, script reserve
 * band, others pro-rated, each for its own window and reset.
 * @param {{ base: number, window: string | null | undefined, resetsAt: string | null | undefined, now: number }} args
 * @param {'queue' | 'script' | 'usage' | null | undefined} lane
 * @param {boolean | undefined} proRate
 * @returns {number}
 */
function laneThreshold(args, lane, proRate) {
  if (proRate !== true) return args.base;
  if (lane === 'queue') return utilizationHold.pacedThreshold(args);
  if (lane === 'script') return utilizationHold.scriptReserveThreshold(args);
  return utilizationHold.proRatedThreshold(args);
}

/**
 * The reading's window list, or its binding window when it has none.
 * @param {UtilizationReading} reading
 * @returns {UsageWindow[]}
 */
function readingWindows(reading) {
  return Array.isArray(reading.windows) && reading.windows.length > 0
    ? reading.windows
    : [{ window: reading.window, percent: reading.percent, resetsAt: reading.resetsAt }];
}

/**
 * @param {{
 *   firePolicy: string | null | undefined,
 *   threshold: number | null | undefined,
 *   reading: UtilizationReading | null | undefined,
 *   now: number,
 *   lane?: 'queue' | 'script' | 'usage' | null,
 *   proRate?: boolean,
 * }} args
 * @returns {AutoDispatchHold | null}
 */
function evaluateAutoDispatchHold({ firePolicy, threshold, reading, now, lane, proRate }) {
  if (firePolicy === 'manual') {
    return {
      reason: 'manual-fire-policy',
      window: null,
      percent: null,
      threshold: null,
      resetsAt: null,
      detail: 'fire policy is manual: only Run now dispatches',
    };
  }
  if (reading == null || reading.known !== true) return null;
  if (typeof threshold !== 'number' || !Number.isFinite(threshold)) return null;

  const base = threshold;
  /** @type {{ window: string | null, percent: number, resetsAt: string | null, resetAt: number, limit: number } | null} */
  let pick = null;
  for (const c of readingWindows(reading)) {
    if (!c) continue;
    const percent = c.percent;
    if (typeof percent !== 'number' || !Number.isFinite(percent)) continue;
    const resetAt = resetMs(c.resetsAt);
    if (resetAt <= now) continue; // already reset: its old reading no longer applies
    const limit = laneThreshold({ base, window: c.window, resetsAt: c.resetsAt, now }, lane, proRate);
    if (percent < limit) continue;
    if (pick === null || resetAt > pick.resetAt || (resetAt === pick.resetAt && percent > pick.percent)) {
      pick = { window: c.window ?? null, percent, resetsAt: c.resetsAt ?? null, resetAt, limit };
    }
  }
  if (pick === null) return null;
  const limit = pick.limit;
  let suffix = '';
  if (proRate === true && limit !== base) {
    const shown = Math.round(limit * 10) / 10;
    suffix = lane === 'queue'
      ? ` (paced ${String(shown)}% from base ${String(base)}%)`
      : lane === 'script'
        ? ` (script reserve ${String(shown)}% from base ${String(base)}%)`
        : ` (pro-rated ${String(shown)}% from base ${String(base)}%)`;
  }

  /** @type {AutoDispatchHold} */
  const hold = {
    reason: 'utilization-held',
    window: pick.window,
    percent: pick.percent,
    threshold: limit,
    baseThreshold: threshold,
    resetsAt: pick.resetsAt,
    detail: `${pick.window ?? 'binding'} window at ${String(pick.percent)}% ≥ ${String(Math.round(limit * 10) / 10)}%, resets ${pick.resetsAt ?? 'unknown'}${suffix}`,
  };
  if (lane === 'queue' || lane === 'script') hold.lane = lane;
  return hold;
}

/**
 * @typedef {{ limit: number, window: string | null, percent: number | null, resetsAt: string | null }} LaneLimit
 */

/**
 * The limit one lane is judged at right now, held or not: the holding window's
 * when held, else the live window closest to its own limit (each window has its
 * own when pro-rated). With no live window: the flat base when proRate is off,
 * null when it is on (a pro-rated limit needs a window). limit is rounded to 0.1.
 * @param {{
 *   threshold: number | null | undefined,
 *   reading: UtilizationReading | null | undefined,
 *   now: number,
 *   lane: 'queue' | 'script',
 *   proRate?: boolean,
 * }} args
 * @returns {LaneLimit | null}
 */
function laneLimitInForce({ threshold, reading, now, lane, proRate }) {
  if (typeof threshold !== 'number' || !Number.isFinite(threshold)) return null;
  const hold = evaluateAutoDispatchHold({ firePolicy: null, threshold, reading, now, lane, proRate });
  /** @type {LaneLimit | null} */
  let out = null;
  if (hold && hold.threshold !== null) {
    out = { limit: hold.threshold, window: hold.window, percent: hold.percent, resetsAt: hold.resetsAt };
  } else if (reading != null && reading.known === true) {
    let room = Infinity;
    for (const c of readingWindows(reading)) {
      if (!c || typeof c.percent !== 'number' || !Number.isFinite(c.percent) || resetMs(c.resetsAt) <= now) continue;
      const limit = laneThreshold({ base: threshold, window: c.window, resetsAt: c.resetsAt, now }, lane, proRate);
      if (limit - c.percent >= room) continue;
      room = limit - c.percent;
      out = { limit, window: c.window ?? null, percent: c.percent, resetsAt: c.resetsAt ?? null };
    }
  }
  if (out === null) return proRate === true ? null : { limit: threshold, window: null, percent: null, resetsAt: null };
  return { ...out, limit: Math.round(out.limit * 10) / 10 };
}

const MINUTE_MS = 60_000;

/**
 * Identity of one auto-dispatch hold: reason + window + reset, for the
 * once-per-hold audit keys. The usage API returns a different resets_at string
 * for the same reset on almost every fetch (329 distinct strings for one
 * weekly reset across 640 heartbeat lines, about ±0.5 s either side of the
 * minute), so the reset is rounded to the nearest whole minute. An unparseable
 * resetsAt is used raw ('' when absent) so the key stays stable.
 * @param {{ reason: string, window?: string | null, resetsAt?: string | null }} hold
 * @returns {string}
 */
function holdIdentityKey(hold) {
  const raw = hold.resetsAt ?? '';
  const ms = typeof hold.resetsAt === 'string' ? Date.parse(hold.resetsAt) : NaN;
  const reset = Number.isFinite(ms) ? new Date(Math.round(ms / MINUTE_MS) * MINUTE_MS).toISOString() : raw;
  return `${hold.reason}|${hold.window ?? ''}|${reset}`;
}

const utilizationHold = {
  evaluateAutoDispatchHold,
  laneLimitInForce,
  holdIdentityKey,
  proRatedThreshold,
  pacedThreshold,
  scriptReserveThreshold,
  PACE_SLACK,
  SCRIPT_RESERVE_POINTS,
  PRO_RATE_CEILING,
  PRO_RATE_FULL_FRACTION,
  WINDOW_LENGTH_MS,
};
module.exports = utilizationHold;
