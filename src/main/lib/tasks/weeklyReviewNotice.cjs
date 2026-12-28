'use strict';

/**
 * weeklyReviewNotice.cjs — bring a project's Needs you items in line with its
 * weekly-review Tasks.
 *
 * Works only from the ledger attempts and the stored items, never from what a
 * running call remembers, so a review that finished while the app was closed or
 * the list was full is posted by the next call. A review whose fixes were all
 * applied leaves no item.
 */

const path = require('node:path');

const DAY_MS = 86_400_000;
// Under needsYouStore RETENTION_MS (14 days): once a closed item is pruned,
// an older Task would look unposted and come back.
const NOTICE_MAX_AGE_MS = 13 * DAY_MS;
// Reviews from before per-project app names: id `memory-consolidation:<date>-<cwdKey>`.
const OLD_APP = 'memory-consolidation';
const APP_MAX = 40;
const TITLE_MAX = 200;
const WHY_MAX = 1000;
const PROJECT_NAME_MAX = 80;

const FAILURE_WORDS = Object.freeze({
  timeout: 'ran out of time',
  interrupted: 'was interrupted',
  incomplete: 'stopped before it finished',
});
const OTHER_FAILURE = 'ended with an error';
const NO_RECORD = 'ended without a record';

function errorText(e) {
  return e instanceof Error ? e.message : String(e);
}

function appName(cwd) {
  return `${OLD_APP}.${path.basename(cwd).replace(/[^A-Za-z0-9._-]+/g, '-')}`.slice(0, APP_MAX);
}

function projectName(cwd) {
  return path.basename(cwd).replace(/\s+/g, ' ').trim().slice(0, PROJECT_NAME_MAX);
}

/** The names every note of this project shares, for a note posted outside syncWeeklyNotices. */
function noticeTarget(cwd, cwdKey) {
  return { app: appName(cwd), project: projectName(cwd), failedGroup: `failed:${cwdKey}` };
}

/** e.g. "Mon, Dec 28, 4:00 PM PST" in the machine's own timezone. */
function localTime(ms) {
  return new Date(ms).toLocaleString('en-US', {
    weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  }).replace(/\s/g, ' ');
}

function namesTask(item, taskId) {
  return item.id.includes(taskId) || item.why.includes(taskId);
}

function endedMs(attempt) {
  const ms = Date.parse(attempt.finalTask.endedAt);
  return Number.isFinite(ms) ? ms : attempt.startedMs;
}

function isUsable(record) {
  return !!record && (!!record.result || (typeof record.proposal === 'string' && record.proposal.trim() !== ''));
}

const TO_ACT = "To act: press Review MD network with Mode 'Weekly consolidation', then accept or reject each change that is still open.";
const NOTHING_CHANGED = 'Nothing was changed.';
const PATH_NOTE = 'Memory files from before the fixes are in';

const count = (/** @type {number} */ n, /** @type {string} */ one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const cut = (/** @type {string} */ s, /** @type {number} */ max) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** True when the outcome of the edit list leaves something for the owner. No outcome: an older record, always shown. */
function needsAttention(result) {
  if (!result) return true;
  if (result.state === 'switch_off') return result.waiting > 0;
  if (result.state !== 'done') return true;
  const { before } = result.checks || {};
  return result.needsOwner.length > 0 || result.notApplied.length > 0
    || ['undone', 'failed'].includes(result.status) || (!!before && before.status === 'red');
}

/** What went wrong, without the check output between the first line and the restore notes. */
function failureText(failure) {
  const [first, ...rest] = String(failure || 'unknown reason').split('\n');
  const notes = rest.filter((l) => /^(Changed by someone else|Could not be restored)/.test(l));
  return [cut(first, 200), ...notes.map((l) => cut(l, 160))].join('\n');
}

/** Title words, the lines that must be readable, and the lists that may be cut. */
function outcomeText(result) {
  if (result.state === 'malformed') {
    return { words: 'its fixes could not be read', lines: [`The edit list of the weekly review could not be read: ${cut(String(result.error), 300)}. ${NOTHING_CHANGED}`], lists: [] };
  }
  if (result.state === 'cut_off') {
    return { words: 'its answer was cut off', lines: [`The answer of the weekly review was larger than the 1 MiB that is stored, so it was cut off. ${NOTHING_CHANGED}`], lists: [] };
  }
  if (result.state === 'switch_off') {
    return { words: 'its fixes were not applied', lines: [`'Scripts may run Tasks' was turned off during the weekly review, so its fixes (${result.waiting}) were not applied and will not be. ${NOTHING_CHANGED}`], lists: [] };
  }
  if (result.state !== 'done') {
    return {
      words: 'the app stopped while applying its fixes',
      lines: [
        'The app stopped while it applied the fixes of the weekly review. Some may be in place, and they are not tried again. Check git status and git log in the project.',
        `${PATH_NOTE} the newest folder of ${result.backupDir}`,
      ],
      lists: [],
    };
  }

  const { applied, needsOwner, notApplied, commit, backupDir, status } = result;
  const { before } = result.checks || {};
  const words = `${count(applied.length, 'fix', 'fixes')} applied, ${count(needsOwner.length, 'idea waits', 'ideas wait')} for you${notApplied.length ? `, ${notApplied.length} not applied` : ''}`;
  return {
    words: status === 'undone' ? `its fixes were undone, ${count(needsOwner.length, 'idea waits', 'ideas wait')} for you` : words,
    lines: [
      `${words}.`,
      ...(commit ? [`Commit ${commit}. To undo it: git revert ${commit}`] : []),
      ...(backupDir ? [`${PATH_NOTE} ${backupDir}`] : []),
      ...(status === 'undone' ? [`The fixes were undone: ${failureText(result.failure)}`] : []),
      ...(status === 'failed' ? [`Applying failed: ${failureText(result.failure)}`] : []),
      ...(before && before.status === 'red' ? [`The doc checks were already failing before the fixes: ${cut(String(before.command || before.tail || 'unknown command'), 150)}`] : []),
      ...(result.memoryUnknown ? ["The project's memory folder is not known, so no memory file was changed."] : []),
    ],
    lists: [
      ...(needsOwner.length ? [`Waiting for you: ${needsOwner.join(', ')}`] : []),
      ...(notApplied.length ? ['Not applied:', ...notApplied.map((/** @type {any} */ n) => `- ${n.id}: ${cut(n.reason, 160)}`)] : []),
    ],
  };
}

function reviewItem({ cwd, cwdKey, taskId, totals, result }) {
  const names = { app: appName(cwd), id: `memory-consolidation:${cwdKey}:review:${taskId}`, group: `review:${cwdKey}` };
  if (result) {
    const { words, lines, lists } = outcomeText(result);
    return {
      ...names,
      title: `MD network weekly review for ${projectName(cwd)}: ${words}`.slice(0, TITLE_MAX),
      why: cut([
        ...lines, TO_ACT, `The full record is in Task ${taskId} (Session Manager project, Scheduler → Tasks, or task_get).`, ...lists,
      ].join('\n'), WHY_MAX),
      cwd,
    };
  }
  const counts = totals ? `${totals.adds} adds, ${totals.merges} merges, ${totals.removals} removals` : 'counts not stated';
  return {
    ...names,
    title: `MD network weekly review for ${projectName(cwd)}: ${counts}`.slice(0, TITLE_MAX),
    why: [
      `Weekly md-network consolidation proposes ${counts}. Nothing was changed.`,
      "To act: press Review MD network with Mode 'Weekly consolidation', then accept or reject each change.",
      `The full record is in Task ${taskId} in the Session Manager project's Tasks (Scheduler → Tasks there, or task_get).`,
    ].join('\n').slice(0, WHY_MAX),
    cwd,
  };
}

/** Never names the Task id: an item that does counts as that Task's posted review. */
function failureItem({ cwd, cwdKey, attempt, words, next }) {
  return {
    app: appName(cwd),
    id: `memory-consolidation:${cwdKey}:failed:${attempt.attemptMs}`,
    group: `failed:${cwdKey}`,
    title: `MD network weekly review for ${projectName(cwd)} ${words}`.slice(0, TITLE_MAX),
    why: [
      `The weekly review that started ${localTime(attempt.startedMs)} ${words}. Nothing was changed.`,
      next,
      "Its Task is in the Session Manager project's Tasks (Scheduler → Tasks there).",
    ].join('\n').slice(0, WHY_MAX),
    cwd,
  };
}

/**
 * @param {{
 *   cwd: string, cwdKey: string,
 *   attempts: Array<any>,
 *   nextTryMs: number|null, nowMs: number,
 *   getRecord: (finalTask: any) => Promise<{ proposal: string, totals: { adds: number, merges: number, removals: number }|null, result?: any }|null>,
 *   listNeedsYou: (filter?: any) => Promise<any[]>,
 *   adminPost: (path: string, body: any) => Promise<{ status: number, body: any }>,
 * }} o attempts = weeklyCadence groupAttempts, newest first. `result` = what became of
 *   the record's edit list ({ state, ...ApplyResult } from memoryConsolidation.cjs); absent
 *   for a record that had none.
 * @returns {Promise<{ ok: boolean, posted: 'review'|'failure'|null, error?: string }>}
 *   Never throws; after ok:false the next call tries again.
 */
async function syncWeeklyNotices({ cwd, cwdKey, attempts, nextTryMs, nowMs, getRecord, listNeedsYou, adminPost }) {
  /** @type {'review'|'failure'|null} */
  let posted = null;
  /** @type {string|null} */
  let error = null;

  /** True when the route accepted it; otherwise keeps the first error. */
  async function send(urlPath, body, okStatuses = []) {
    try {
      const r = await adminPost(urlPath, body);
      if (r && (okStatuses.includes(r.status) || (r.status === 200 && r.body && r.body.ok))) return true;
      error ??= (r && r.body && r.body.error) || `http_${r && r.status}`;
    } catch (e) {
      error ??= errorText(e);
    }
    return false;
  }
  const withdraw = (item) => send('/admin/needs-you/withdraw', { app: item.app, id: item.id }, [404]);

  async function postFailure(items, attempt, words, next) {
    const note = failureItem({ cwd, cwdKey, attempt, words, next });
    if (items.some((it) => it.app === note.app && it.id === note.id)) return;
    if (await send('/admin/needs-you', note)) posted = 'failure';
  }

  async function syncReview(items, attempt, isNewest) {
    const { taskId } = attempt.finalTask;
    const ended = endedMs(attempt);
    const recent = nowMs - ended <= NOTICE_MAX_AGE_MS;
    const alreadyPosted = items.some((it) => namesTask(it, taskId));
    const staleFailures = !isNewest ? [] : items.filter((it) => it.status === 'open' && it.app === appName(cwd)
      && it.group === `failed:${cwdKey}` && Date.parse(it.createdAt) < ended);

    let quiet = false;
    if (!alreadyPosted) {
      if (!recent && staleFailures.length === 0) return;
      const record = await getRecord(attempt.finalTask);
      if (!isUsable(record)) {
        // Behind a newer failed attempt, this note would replace that attempt's note.
        if (isNewest && recent) await postFailure(items, attempt, NO_RECORD, 'The next weekly review runs as usual.');
        return;
      }
      quiet = !needsAttention(record.result);
      if (recent && !quiet) {
        if (!await send('/admin/needs-you', reviewItem({ cwd, cwdKey, taskId, totals: record.totals, result: record.result }))) return;
        posted = 'review';
      }
    }
    const oldReviews = !alreadyPosted && !recent ? [] : items.filter((it) => it.status === 'open' && !namesTask(it, taskId)
      && ((it.app === OLD_APP && it.id.endsWith(`-${cwdKey}`))
        // A posted review replaces the ones of its group by itself.
        || (quiet && it.app === appName(cwd) && it.group === `review:${cwdKey}`)));
    for (const it of [...oldReviews, ...staleFailures]) await withdraw(it);
  }

  try {
    const newest = attempts[0];
    if (!newest || newest.state === 'running') return { ok: true, posted: null };
    const items = await listNeedsYou();

    const lastOk = attempts.find((a) => a.state === 'ok');
    if (lastOk) {
      // Caught here so an unreadable older review never holds back the failure note.
      try { await syncReview(items, lastOk, lastOk === newest); } catch (e) { error ??= errorText(e); }
    }
    if (newest.state === 'failed' && nowMs - newest.startedMs <= NOTICE_MAX_AGE_MS) {
      const words = Object.hasOwn(FAILURE_WORDS, newest.failedStatus) ? FAILURE_WORDS[newest.failedStatus] : OTHER_FAILURE;
      const next = nextTryMs == null ? 'It is tried again later.' : `It is tried again after ${localTime(nextTryMs)}.`;
      await postFailure(items, newest, words, next);
    }
  } catch (e) {
    error ??= errorText(e);
  }
  return error == null ? { ok: true, posted } : { ok: false, posted, error };
}

module.exports = { syncWeeklyNotices, noticeTarget, NOTICE_MAX_AGE_MS, endedMs };
