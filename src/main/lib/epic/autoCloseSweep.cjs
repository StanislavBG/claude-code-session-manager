'use strict';

/**
 * autoCloseSweep.cjs — one pass over every session that has a waiting check:
 * gather the facts for autoCloseDecision.cjs and ask the window to complete
 * those that may close.
 *
 * Candidates come only from the queue rows (outsideWaits.cjs), so a project
 * with no waiting row is never read. The window owns the completion and may
 * refuse (busy chat, a merge that fails), so a sent request proves nothing:
 * the session is asked again after REASK_MS while it stays open.
 *
 * A reader that throws leaves its session open. Why a session stays open is
 * returned, and logged when the reason changes. The scheduler and the chat come
 * in as injected functions; every other reader is in `defaultReaders` and can
 * be replaced through `deps.readers`.
 */

const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { decideAutoClose } = require('./autoCloseDecision.cjs');
const { selectOutsideWaits, onlyOutsideWaitsLeft } = require('./outsideWaits.cjs');
const { evaluateEpicSettle } = require('./epicSettle.cjs');
const { bareSlug } = require('../prd/depSlugResolve.cjs');
const { isNonClaudeAgentCli } = require('../agent-cli/agentCliEvents.cjs');

const AGENT_REQUEST_CHANNEL = 'promptSessions:agentRequest';
const REASK_MS = 6 * 60 * 60 * 1000;
const MAX_REQUESTS_PER_PASS = 3;
const DEFAULT_IDLE_MINUTES = 30;
/** The event-log line of a reopen is written apart from its notice, so it may carry a slightly later time. */
const SAME_REOPEN_MS = 10_000;

/** `cwd\0epicId` -> time of the last request. In memory only: a restart may ask once more. */
const askedAt = new Map();
/** `cwd\0epicId` -> the last logged reason for staying open. In memory only. */
const loggedReasons = new Map();
let running = false;

const isObj = (v) => v != null && typeof v === 'object';
const ms = (at) => (typeof at === 'string' ? Date.parse(at) : NaN);

/** Newest readable time in `list` (ISO strings), or null. */
function newestTime(list) {
  const times = list.map(ms).filter(Number.isFinite);
  return times.length > 0 ? times.reduce((a, b) => Math.max(a, b)) : null;
}

/** Top folder of the checkout that holds `dir`; git reports paths from there. */
async function checkoutTop(dir) {
  const out = await require('../git/gitExec.cjs').execGit(dir, ['rev-parse', '--show-toplevel']);
  return out.replace(/\r?\n$/, '');
}

/** The status entries as { code, path }. Throws on one it cannot read. */
async function statusEntries(top) {
  const out = await require('../git/gitExec.cjs').execGit(
    top, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { maxBuffer: 16 * 1024 * 1024 });
  const fields = out.split('\0');
  if (fields.pop() !== '') throw new Error('git status output is cut off');
  const entries = [];
  for (let i = 0; i < fields.length; i += 1) {
    const m = /^([ MTADRCU?!]{2}) ([^]+)$/.exec(fields[i]);
    if (!m) throw new Error(`cannot read the git status line ${JSON.stringify(fields[i])}`);
    entries.push({ code: m[1], path: m[2] });
    if (/[RC]/.test(m[1])) i += 1; // the next field is the old path
  }
  return entries;
}

/** The `paths` that match an ignore rule, tracked or not. Rejects on a git error. */
function pathsMatchingIgnoreRules(top, paths) {
  return new Promise((resolve, reject) => {
    // Not execGit: `-z` needs the paths on stdin. Exit 1 = no path matches.
    const cp = spawn('git', ['check-ignore', '--no-index', '-z', '--stdin'], { cwd: top, timeout: 20_000, windowsHide: true });
    let out = '';
    let err = '';
    cp.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
    cp.stderr.setEncoding('utf8').on('data', (d) => { err += d; });
    cp.on('error', reject);
    cp.on('close', (code) => {
      if (code === 0 || code === 1) resolve(new Set(out.split('\0').filter(Boolean)));
      else reject(new Error(`git check-ignore failed (${code}): ${err.trim()}`));
    });
    cp.stdin.on('error', () => {}); // git left early; its exit code tells
    cp.stdin.end(`${paths.join('\0')}\0`);
  });
}

/** The carried paths that still equal the main checkout, spelled as git status -z does. */
async function untouchedCarriedPaths({ cwd, top, carriedPaths }) {
  const { unchangedCarriedPaths, unquotePorcelainPath } = require('../git/gitWorktree.cjs');
  // They were stored from `git diff --name-only`, which quotes non-ASCII names.
  const paths = carriedPaths.map(unquotePorcelainPath);
  return new Set(await unchangedCarriedPaths({ cwd: await checkoutTop(cwd), dir: top, paths }));
}

// Required lazily: several of these modules pull in much of the main process.
const defaultReaders = {
  index: (cwd) => require('./epicMint.cjs').readActiveIndex(cwd),
  record: (cwd, opts) => require('./epicOutsideRead.cjs').getEpicRecord(cwd, opts),
  links: (cwd, epicId) => require('./epicOutsideRead.cjs').readEpicPrdLinks(cwd, epicId),
  awaitingInput: (cwd) => require('../../exchanges.cjs').awaitingInputSessions(cwd),

  async openNotes(epicId) {
    const items = await require('../feedback-remote/needsYouStore.cjs').listNeedsYou({ status: 'open' });
    return items.filter((it) => it.epicId === epicId).length;
  },

  /** Held turns, a report with a fresh job, and a result not judged and told yet. */
  reportsInFlight(epicId, claudeSessionId, cwd) {
    const held = require('../scheduler/heldSchedulerTurns.cjs').entriesFor(epicId).length;
    return held
      + (require('./chatReportStore.cjs').findOpenForSession(claudeSessionId) ? 1 : 0)
      + (require('./pendingSettles.cjs').has({ cwd, epicId }) ? 1 : 0);
  },

  /** Same rule as the Complete button's warning (useCompleteSession.tsx). */
  async waitingScripts(cwd, epicId) {
    const ipc = require('../project-pages/videoReviewIpc.cjs');
    const deps = ipc.getRegisteredDeps();
    if (!deps) throw new Error('the video reviews are not ready');
    const rows = await ipc.listReviews(deps, cwd);
    return rows.filter((r) => r.status === 'waiting' && r.dispatch?.epicId === epicId && r.autoApproves !== true).length;
  },

  transcriptMtime(cwd, session) {
    const { resolveEpicTranscriptPath } = require('./epicTranscriptPath.cjs');
    const hit = resolveEpicTranscriptPath({ cwd, claudeSessionId: session.claudeSessionId, session });
    return hit.existsAnywhere && hit.path ? fs.statSync(hit.path).mtimeMs : null;
  },

  async statusChanges(cwd, epicId) {
    const { readEpicEvents } = require('./epicEventLog.cjs');
    const out = [];
    let after = 0;
    for (;;) {
      const page = await readEpicEvents(cwd, epicId, { after, limit: 1000, kinds: ['epic.status_changed'] });
      out.push(...page.events);
      if (!page.hasMore) return out;
      after = page.cursor;
    }
  },

  /**
   * True when a close would lose no work. Closing merges commits only, so two
   * changes do not count: a deleted file that the ignore rules match, and a
   * file carried over from the main checkout that still equals it there.
   */
  async worktreeClean(session, cwd) {
    const wt = session.worktree;
    if (wt?.status === 'needs_merge_resolution') return false;
    if (wt?.status !== 'active') return true;
    const top = await checkoutTop(wt.dir);
    let left = await statusEntries(top);
    if (left.some((e) => /[RCU]|AA|DD/.test(e.code))) return false; // renamed or conflicted

    if (left.length > 0 && wt.carriedPaths?.length > 0) {
      const untouched = await untouchedCarriedPaths({ cwd, top, carriedPaths: wt.carriedPaths });
      // Two different letters: the index holds content that the file on disk does not.
      left = left.filter((e) => !(untouched.has(e.path) && (e.code === '??' || e.code.includes(' '))));
    }
    if (left.length === 0) return true;
    if (left.some((e) => e.code !== ' D' && e.code !== 'D ')) return false;
    const ignored = await pathsMatchingIgnoreRules(top, left.map((e) => e.path));
    return left.every((e) => ignored.has(e.path));
  },
};

/** When the session was last reopened, and by whom. */
function lastReopen(events, statusChanges) {
  let notice = null;
  for (const e of events) {
    if (e.notice !== 'session-reopened' || !Number.isFinite(ms(e.at))) continue;
    if (!notice || ms(e.at) >= notice.at) notice = { at: ms(e.at), by: e.reopenedBy ?? null };
  }
  const changedAt = newestTime(statusChanges.filter((c) => c.from === 'completed' && c.to === 'active').map((c) => c.time));
  // A change with no notice of its own is the Reopen button.
  if (changedAt !== null && (!notice || changedAt > notice.at + SAME_REOPEN_MS)) return { at: changedAt, by: 'user' };
  return notice ?? { at: null, by: null };
}

/**
 * The chain without the owner's own verdicts and without the results they
 * judged: the owner has seen those, so no digest has to deliver them. Leaving
 * out the verdict alone would turn its result into unchecked news.
 */
function withoutOwnerJudged(events) {
  const isVerdict = (e) => e.validation === 'verified' || e.validation === 'refuted';
  const judgedAt = new Map();
  for (const e of events) {
    if (!isVerdict(e) || e.validator !== 'owner' || typeof e.prdSlug !== 'string') continue;
    const slug = bareSlug(e.prdSlug);
    judgedAt.set(slug, Math.max(judgedAt.get(slug) ?? -Infinity, ms(e.at)));
  }
  return events.filter((e) => {
    if (isVerdict(e)) return e.validator !== 'owner';
    if (e.validation !== 'unvalidated' || typeof e.prdSlug !== 'string') return true;
    return !(ms(e.at) <= judgedAt.get(bareSlug(e.prdSlug)));
  });
}

function areResultsDelivered({ epicId, cwd, events, jobs, now }) {
  const settle = evaluateEpicSettle({ epicId, cwd, events: withoutOwnerJudged(events), jobs, now });
  if (!settle.hasContent) return true;
  const digest = events.findLast((e) => e.outcome === 'digest');
  return digest != null && digest.digestKey === settle.digestKey;
}

/** Slugs of the session's finished PRDs: its queue rows, and check-ins of PRDs whose row is gone. */
function finishedSlugs(rows, events) {
  const status = new Map();
  for (const e of events) {
    if (e.kind === 'response' && e.validation === 'unvalidated' && typeof e.prdSlug === 'string') {
      status.set(bareSlug(e.prdSlug), e.outcome);
    }
  }
  for (const r of rows) status.set(bareSlug(String(r.slug)), r.status);
  return [...status].filter(([slug, s]) => slug && s === 'completed').map(([slug]) => slug);
}

const isValidatorRow = (row) => row.agentType === 'validator' || bareSlug(String(row.slug)).startsWith('validate-');

/** One entry per session with a waiting row: { cwd, epicId, waits }. */
function candidatesOf(jobs) {
  const byKey = new Map();
  for (const w of selectOutsideWaits({ jobs })) {
    if (!w.epicId || !w.cwd) continue;
    const key = `${w.cwd}\0${w.epicId}`;
    if (!byKey.has(key)) byKey.set(key, { key, cwd: w.cwd, epicId: w.epicId, waits: [] });
    byKey.get(key).waits.push(w);
  }
  return [...byKey.values()].filter(({ cwd, epicId }) => onlyOutsideWaitsLeft({ jobs, epicId, cwd }));
}

/**
 * { request } to send for one candidate, { kept: reason } when it stays open,
 * or null when it is not judged (not active, or asked a short time ago).
 */
async function judge({ key, cwd, epicId, waits }, { jobs, now, idleMs, isTabBusy, readers }) {
  const index = await readers.index(cwd);
  const session = index.sessions?.[epicId];
  if (!isObj(session) || session.status !== 'active' || !session.claudeSessionId) return null;
  const { claudeSessionId } = session;
  const chain = index.events?.[epicId];
  const events = Array.isArray(chain) ? chain.filter(isObj) : [];

  const reopen = lastReopen(events, await readers.statusChanges(cwd, epicId));
  const asked = askedAt.get(key);
  // A reopen after the request means that the request did close the session.
  if (asked !== undefined && now - asked < REASK_MS && !(reopen.at > asked)) return null;

  const waitingRows = new Set(waits.map((w) => w.row));
  const ownRows = jobs.filter((r) => r && (r.epicId || r.sourcePromptId) === epicId && r.cwd === cwd);
  const otherCli = isNonClaudeAgentCli(session.agentCli);
  const [record, links, awaiting, openNotes, reportsInFlight, waitingScripts, activityAt, worktreeClean, chatBusy] = await Promise.all([
    (async () => readers.record(cwd, { id: epicId, isTabBusy, listJobs: () => jobs.filter((r) => !waitingRows.has(r)) }))(),
    (async () => readers.links(cwd, epicId))(),
    (async () => readers.awaitingInput(cwd))(),
    (async () => readers.openNotes(epicId))(),
    (async () => readers.reportsInFlight(epicId, claudeSessionId, cwd))(),
    (async () => readers.waitingScripts(cwd, epicId))(),
    (async () => (otherCli ? newestTime(events.map((e) => e.at)) : readers.transcriptMtime(cwd, session)))(),
    (async () => readers.worktreeClean(session, cwd))(),
    (async () => isTabBusy(epicId))(),
  ]);

  const { close, reason } = decideAutoClose({
    status: session.status,
    onlyOutsideWaits: true,
    record,
    links,
    finished: finishedSlugs(ownRows, events),
    waitingValidators: waits.filter((w) => isValidatorRow(w.row)).map((w) => w.slug),
    needsInput: awaiting.has(claudeSessionId),
    openNotes,
    waitingScripts,
    chatBusy,
    reportsInFlight,
    resultsDelivered: areResultsDelivered({ epicId, cwd, events, jobs, now }),
    lastActivityAt: activityAt,
    lastReopenedAt: reopen.at,
    lastReopenedBy: reopen.by,
    lastTurnAt: activityAt,
    lastDigestAt: newestTime(events.filter((e) => e.outcome === 'digest').map((e) => e.at)),
    worktreeClean,
    now,
    idleMs,
  });
  if (!close) return { kept: reason };
  const names = waits.map((w) => w.slug).join(', ');
  return {
    request: {
      action: 'complete-waiting',
      cwd,
      epicId,
      claudeSessionId,
      note: `Closed by itself: only jobs that wait on an outside event are left (${names}). They still run when their wait ends.`,
    },
  };
}

function idleMsOf(env) {
  const raw = env.SM_AUTO_CLOSE_IDLE_MINUTES;
  const minutes = raw == null || String(raw).trim() === '' ? NaN : Number(raw);
  return (Number.isFinite(minutes) && minutes >= 0 ? minutes : DEFAULT_IDLE_MINUTES) * 60_000;
}

async function pass({ loadJobs, sendToRenderer, isTabBusy, now, env, log, readers }) {
  const asked = [];
  const kept = [];
  let jobs;
  let candidates;
  try {
    jobs = (await loadJobs()) || [];
    candidates = candidatesOf(jobs);
  } catch (e) {
    log(`[autoCloseSweep] the queue could not be read: ${e?.message ?? e}`);
    return { asked, kept };
  }
  const at = now();
  for (const [key, t] of askedAt) if (at - t >= REASK_MS) askedAt.delete(key);
  const candidateKeys = new Set(candidates.map((c) => c.key));
  for (const key of loggedReasons.keys()) if (!candidateKeys.has(key)) loggedReasons.delete(key);

  const keep = ({ key, cwd, epicId }, reason) => {
    kept.push({ cwd, epicId, reason });
    if (loggedReasons.get(key) === reason) return;
    loggedReasons.set(key, reason);
    log(`[autoCloseSweep] ${epicId} stays open: ${reason}`);
  };

  for (const candidate of candidates) {
    if (asked.length >= MAX_REQUESTS_PER_PASS) break;
    try {
      const verdict = await judge(candidate, { jobs, now: at, idleMs: idleMsOf(env), isTabBusy, readers });
      if (!verdict) continue;
      if (!verdict.request) {
        keep(candidate, verdict.kept);
      } else if (sendToRenderer(AGENT_REQUEST_CHANNEL, verdict.request) === false) {
        keep(candidate, 'no window took the request to close it');
      } else {
        askedAt.set(candidate.key, at);
        asked.push({ cwd: candidate.cwd, epicId: candidate.epicId });
      }
    } catch (e) {
      keep(candidate, String(e?.message ?? e));
    }
  }
  return { asked, kept };
}

/**
 * Run one pass. Never throws. A call while a pass is running does nothing.
 *
 * @param {{
 *   loadJobs: () => any[] | Promise<any[]>,
 *   sendToRenderer: (channel: string, payload: any) => any,
 *   isTabBusy: (epicId: string) => boolean,
 *   now?: () => number,
 *   env?: Record<string, string | undefined>,
 *   log?: (message: string) => void,
 *   readers?: Partial<typeof defaultReaders>,
 * }} deps
 * @returns {Promise<{ asked: { cwd: string, epicId: string }[], kept: { cwd: string, epicId: string, reason: string }[], skipped?: 'off' | 'running' }>}
 */
async function runAutoCloseSweep(deps) {
  const { now = Date.now, env = process.env, log = console.error, readers = {} } = deps;
  if (env.SM_AUTO_CLOSE === '0') return { asked: [], kept: [], skipped: 'off' };
  if (running) return { asked: [], kept: [], skipped: 'running' };
  running = true;
  try {
    return await pass({ ...deps, now, env, log, readers: { ...defaultReaders, ...readers } });
  } finally {
    running = false;
  }
}

function _resetForTests() {
  askedAt.clear();
  loggedReasons.clear();
  running = false;
}

module.exports = { runAutoCloseSweep, defaultReaders, _resetForTests };
