'use strict';

/**
 * missionLoop.cjs — drives a mission's rounds in order. Everything that touches
 * a process, git or the queue is passed in, so the loop runs without a session;
 * git, isCancelled and onProgress may be async.
 * The record is written before the next maker round starts, so a crash loses at
 * most the round in progress. Round statuses: 'scored', 'judge-failed',
 * 'no-evidence', 'judge-pending' (judged first by the next dispatch) and
 * 'commit-missing' (set by the scheduler on a restart: counted, never the best).
 * A tied 'scored' round without `beatsBest` still owes its comparison, which the next dispatch
 * makes first; `comparisonFailed` = it was tried and gave no answer, so the older round stays best.
 * `state` = the stored record a restart goes on from. A run with `notStarted`
 * never got a turn, so it does not use up a round.
 * An outage or an outside kill pauses the mission as 'interrupted'. The result's
 * `interrupted` ({ networkError, exitCode? }) is what the scheduler's retry rule reads;
 * `opts.isTransientKill(run)` = that rule's answer for an exit 143 or 137.
 * Any other failed maker run (time limit, idle watchdog, memory cap, crash) ends the mission
 * on its best round. With no scored round there is nothing to end on: it pauses as
 * 'maker-failed', and the result's `makerStopped` says how that run ended.
 *
 * `opts.missionFolder` = the worktree's `.sm-mission`, which holds evidenceDir, notesPath
 * and split.json. The maker can swap it for a link, so store.openMissionFolder makes it
 * a real folder again before the loop clears or reads anything in it.
 *
 * Splits: a maker may leave a request to hand parts of its work to child missions.
 * `opts.split` = { clear(), take() -> null | { request } | { error },
 *   apply({ n, request, rounds, roundLimit }) -> { ok: true, requestHash, slugs,
 *   children, parentRounds } | { ok: false, reason } }; a throw from apply means
 * "not settled, ask again next dispatch". The loop then ends as 'waiting'. Record:
 *   pendingSplit { n, request | error }  asked in round n, not handled yet
 *   splitNote                            why the last request was refused, for the next prompt
 *   roundLimit                           total rounds allowed; the brief's maxRounds until a split
 *   waits [{ state: 'waiting' | 'done', afterRound, requestHash, slugs, children, ... }]
 *     one per split, newest last; 'waiting' on the newest is the waiting marker.
 * After a split only the rounds that follow it count for the stop rules and the best.
 */

const fs = require('node:fs');
const { bestRound, nextStep, needsComparison } = require('./missionRounds.cjs');

const KILL_CODES = new Set([143, 137]);
const errText = (e) => (e && e.message ? e.message : String(e));

/** The rounds after the latest split; all of them without one. */
function roundsSinceSplit(rounds, waits) {
  const from = waits?.at(-1)?.afterRound ?? 0;
  return from ? rounds.filter((r) => r.n > from) : rounds;
}

/** The best round after the latest split; when none was scored there, the best one before it. */
function bestMissionRound(rounds, waits = []) {
  const best = bestRound(roundsSinceSplit(rounds, waits));
  if (best || !waits?.length) return best;
  const { afterRound } = waits.at(-1);
  return bestMissionRound(rounds.filter((r) => r.n <= afterRound), waits.slice(0, -1));
}

function emptyDir(dir) {
  if (typeof dir !== 'string' || !dir) return;
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
}

/** Why evidence files were skipped, counted per reason; the first few reasons are enough. */
function skippedText(skipped) {
  const counts = new Map();
  for (const { reason } of skipped) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  const reasons = [...counts].map(([reason, count]) => `${count} × ${reason}`);
  const more = reasons.length > 5 ? `; and ${reasons.length - 5} more reason(s)` : '';
  return `${skipped.length} evidence file(s) skipped: ${reasons.slice(0, 5).join('; ')}${more}`;
}

async function runMissionLoop(opts) {
  const { job, brief, projectCwd, evidenceDir, notesPath, state, store, git, judge } = opts;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const progress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  const cancelled = async () => (typeof opts.isCancelled === 'function' ? Boolean(await opts.isCancelled()) : false);
  const rounds = Array.isArray(state?.rounds) ? state.rounds.map((r) => ({ ...r })) : [];
  let sessionId = state?.sessionId ?? null;
  let lastRun = null;
  const waits = Array.isArray(state?.waits) ? state.waits.map((w) => ({ ...w })) : [];
  let roundLimit = state?.roundLimit ?? brief.maxRounds;
  let pendingSplit = state?.pendingSplit ?? null;
  let splitNote = state?.splitNote ?? null;
  const best = () => bestMissionRound(rounds, waits);

  const openFolder = (n) => {
    if (!opts.missionFolder) return;
    const was = store.openMissionFolder(opts.missionFolder);
    if (was) log(`round ${n}: .sm-mission was ${was}; replaced with an empty folder, nothing was read through it`);
  };

  /** nextStep over the rounds since the split; the round limit counts all rounds. */
  const step = () => {
    const next = nextStep({ ...brief, maxRounds: Infinity }, roundsSinceSplit(rounds, waits));
    if (next.reason !== 'passed' && rounds.length >= roundLimit) return { action: 'stop', reason: 'max-rounds' };
    return next;
  };

  const save = (status, stopReason = null) => {
    try {
      store.writeMission(projectCwd, {
        slug: job.slug, epicId: job.epicId, brief: state?.brief ?? brief, sessionId,
        forkSha: state?.forkSha ?? null, status, stopReason, bestRound: best()?.n ?? null,
        rounds: rounds.map((r) => ({ ...r })), note: state?.note ?? null,
        roundBudget: state?.roundBudget, roundsSpent: state?.roundsSpent, roundLimit, pendingSplit, splitNote, waits,
      });
    } catch (e) { log(`mission record not written: ${errText(e)}`); }
  };

  // The pin comes first: a stored round's commit must outlive the worktree and its branch.
  const storeRound = async (round, asked) => {
    if (opts.runId) round.runId = opts.runId;
    if (state?.forkSha) round.forkSha = state.forkSha;
    pendingSplit = asked ? { n: round.n, ...asked } : null;
    splitNote = null;
    if (round.sha) {
      try { await git.pin(`refs/sm-mission/${job.slug}/round-${round.n}`, round.sha); } catch (e) { log(`pin of round ${round.n} failed: ${errText(e)}`); }
    }
    rounds.push(round);
    save('running');
  };

  // Not finished: the record stays 'running' so the next dispatch goes on.
  const pause = (stopReason, error, extra = {}) => {
    save('running', stopReason);
    return { ok: false, status: 'running', stopReason, bestRound: best(), lastRun, error, land: false, ...extra };
  };

  // Settles the split the newest round asked for. Returns a result that ends this dispatch, or null to go on.
  async function trySplit() {
    const round = rounds.at(-1);
    if (!pendingSplit || !round) return null;
    const drop = (note = null) => { pendingSplit = null; splitNote = note; save('running'); return null; };
    const { n, request, error } = pendingSplit;
    const counts = n === round.n && (round.status === 'scored' || round.status === 'no-evidence');
    if (!counts || round.passed || rounds.length >= roundLimit) return drop();
    if (error) return drop(error);
    if (await cancelled()) return pause('cancelled', 'cancelled');
    let res;
    try { res = await opts.split.apply({ n, request, rounds: rounds.map((r) => ({ ...r })), roundLimit }); } catch (e) {
      return pause('split-unfinished', `the split of round ${n} is not settled: ${errText(e)}`);
    }
    if (!res.ok) {
      log(`split refused after round ${n}: ${res.reason}`);
      return drop(res.reason);
    }
    waits.push({
      state: 'waiting', since: new Date().toISOString(), afterRound: n, requestHash: res.requestHash,
      slugs: res.slugs, children: res.children, linked: false, failures: 0,
    });
    roundLimit = rounds.length + res.parentRounds;
    pendingSplit = null;
    splitNote = null;
    save('running');
    log(`split after round ${n}: waiting for ${res.slugs.join(', ')}; ${res.parentRounds} round(s) left after that`);
    return { ok: false, status: 'waiting', stopReason: 'split', bestRound: best(), lastRun, land: false };
  }

  // A maker run failed: end on the best round, or pause when no round is scored yet.
  const makerFailed = (error, run) => {
    if (best()) return finish('maker-failed', error);
    const { exitCode, killedByWatchdog, budgetKillReason, memoryCapReason } = run ?? {};
    return pause('maker-failed', error, { makerStopped: { exitCode, killedByWatchdog, budgetKillReason, memoryCapReason } });
  };

  async function finish(stopReason, failure) {
    const kept = best();
    let land = false;
    let error;
    if (kept) {
      let head = null;
      try { head = await git.head(); } catch (e) { error = `cannot read HEAD: ${errText(e)}`; }
      if (!error && head !== kept.sha) {
        let clean = false;
        try { clean = Boolean(await git.isClean()); } catch { clean = false; }
        if (!clean) {
          error = 'work tree has uncommitted changes; left as it is, not reset to the best round';
          log(error);
        } else {
          try { await git.resetTo(kept.sha); } catch (e) { error = `reset to best round failed: ${errText(e)}`; }
        }
      }
      land = !error;
    }
    let ok = Boolean(kept) && !error;
    let status = kept?.passed && ok ? 'passed' : 'stopped';
    if (!kept) {
      ok = false;
      error = failure || `mission loop ended with no scored round (${stopReason})`;
      status = 'failed';
    } else if (error) status = 'failed';
    save(status, stopReason);
    return { ok, status, stopReason, bestRound: kept, lastRun, error, land: ok && land };
  }

  // Judge round n (record already holds it as 'judge-pending'). Returns a final result or null to go on.
  async function judgeRound(round) {
    const unjudged = { ...round };
    // Cancelled while judged: the round stays as it was, judged first when the job runs again.
    const cancelJudging = () => {
      rounds[rounds.indexOf(round)] = unjudged;
      return pause('cancelled', 'cancelled');
    };
    let res;
    try { res = await judge({ brief, n: round.n, projectCwd, epicId: job.epicId, slug: job.slug }); } catch (e) { res = { ok: false, error: errText(e) }; }
    if (res?.cancelled || await cancelled()) return cancelJudging();
    if (res?.retryLater) {
      log(`judge rate limited on round ${round.n}; it is judged first next dispatch`);
      return pause('rate-limited', res.error || 'judge rate limited');
    }
    if (res?.networkError) {
      log(`network error while round ${round.n} was judged; it is judged first next dispatch`);
      return pause('interrupted', res.error || 'judge network error', { interrupted: { networkError: true } });
    }
    if (!res?.ok) {
      round.status = 'judge-failed';
      round.error = res?.error || 'judge failed';
      save('running');
      return finish('judge-failed', round.error);
    }
    Object.assign(round, { status: 'scored', ...res.scored, fixes: res.fixes || [] });
    return settleRound(round, cancelJudging);
  }

  // Compare a scored round with the best one before it when the two tie, then store it. Returns as judgeRound.
  async function settleRound(round, onCancel) {
    const since = roundsSinceSplit(rounds, waits);
    if (needsComparison(brief, since)) {
      const before = bestRound(since.slice(0, since.indexOf(round)));
      const done = rounds.filter((r) => r.beatsBest !== undefined).length;
      const order = done % 2 === 0 ? ['new', 'best'] : ['best', 'new'];
      let cmp;
      try {
        cmp = await opts.compare({ brief, projectCwd, n: round.n, newRound: round.n, bestRound: before.n, order });
      } catch (e) { cmp = { ok: false, error: errText(e) }; }
      if (cmp?.cancelled || await cancelled()) return onCancel();
      if (cmp?.networkError) {
        log(`network error while round ${round.n} was compared with round ${before.n}; they are compared first next dispatch`);
        return pause('interrupted', cmp.error || 'comparison network error', { interrupted: { networkError: true } });
      }
      if (cmp?.ok && (cmp.closer === 'new' || cmp.closer === 'best')) round.beatsBest = cmp.closer === 'new';
      else {
        round.comparisonFailed = true;
        log(`comparison failed: ${cmp?.error || 'no answer'}`);
      }
    }
    save('running');
    await progress({ round: round.n, rounds: rounds.length, total: round.total ?? null, passed: Boolean(round.passed), best: best()?.n ?? null });
    return null;
  }

  // A round whose judging was rate limited goes first, with no new maker run.
  const pending = rounds.find((r) => r.status === 'judge-pending');
  if (pending) {
    const res = await judgeRound(pending);
    if (res) return res;
  }
  // So does a tie whose comparison a network error stopped: no stop rule may count that round before it.
  const newest = rounds.at(-1);
  if (newest?.status === 'scored' && newest.beatsBest === undefined && !newest.comparisonFailed
    && needsComparison(brief, roundsSinceSplit(rounds, waits))) {
    const res = await settleRound(newest, () => pause('cancelled', 'cancelled'));
    if (res) return res;
  }
  // A request kept from an earlier dispatch comes before any stop rule.
  const kept = await trySplit();
  if (kept) return kept;
  const first = step();
  if (first.action === 'stop') return finish(first.reason);

  for (;;) {
    if (await cancelled()) return pause('cancelled', 'cancelled');
    const n = (rounds.at(-1)?.n ?? 0) + 1;
    let headBefore = rounds.at(-1)?.sha ?? state?.forkSha ?? null;
    let run;
    try { openFolder(n); } catch (e) {
      const why = `round ${n} refused: .sm-mission cannot be made a real folder: ${errText(e)}`;
      log(why);
      return makerFailed(why, null);
    }
    try { emptyDir(evidenceDir); } catch (e) { log(`evidence folder not emptied: ${errText(e)}`); }
    try { opts.split?.clear(); } catch (e) { log(`old split request not deleted: ${errText(e)}`); }
    try { headBefore = await git.head(); } catch { /* keep the stored value */ }
    try {
      run = await opts.runMaker({ round: n, rounds: rounds.map((r) => ({ ...r })), best: best(), roundLimit, splitNote });
    } catch (e) { run = { exitCode: 1, error: errText(e) }; }
    lastRun = run;
    if (run?.notStarted) return pause('not-started', run.error || 'the maker never started');
    if (run?.sessionId) sessionId = run.sessionId;
    if (run?.rateLimited) return pause('rate-limited', 'rate limited');
    if (await cancelled()) return pause('cancelled', 'cancelled');
    if (run?.networkError) {
      return pause('interrupted', `network error in the maker run of round ${n}`, { interrupted: { networkError: true } });
    }
    if (KILL_CODES.has(run?.exitCode) && opts.isTransientKill?.(run)) {
      return pause('interrupted', run.error || `maker run of round ${n} was killed (exit ${run.exitCode})`, { interrupted: { networkError: false, exitCode: run.exitCode } });
    }
    if (!run || run.exitCode !== 0 || run.error) {
      return makerFailed(`maker run failed: ${run?.error || `exit ${run?.exitCode}`}`, run);
    }

    // When this fails, the readers below refuse the folder themselves.
    try { openFolder(n); } catch (e) { log(`round ${n}: .sm-mission cannot be made a real folder: ${errText(e)}`); }
    try {
      const notes = store.saveNotes({ cwd: projectCwd, epicId: job.epicId, slug: job.slug, n, notesFile: notesPath });
      if (notes?.reason) log(`round ${n} notes not saved: ${notes.reason}`);
      if (notes?.cutFrom) log(`round ${n} notes were too long (${notes.cutFrom} bytes); only their end was saved`);
    } catch (e) { log(`notes not saved: ${errText(e)}`); }

    let asked = null;
    try { asked = opts.split?.take() ?? null; } catch (e) { log(`split request not read: ${errText(e)}`); }

    let sha = null;
    try { sha = await git.head(); } catch { /* none */ }
    const committed = Boolean(sha) && sha !== headBefore;
    let files = 0;
    if (committed) {
      try {
        const evidence = store.collectEvidence({ cwd: projectCwd, epicId: job.epicId, slug: job.slug, n, evidenceDir });
        files = evidence.files;
        if (evidence.skipped?.length) log(`round ${n}: ${skippedText(evidence.skipped)}`);
      } catch (e) { log(`evidence not collected: ${errText(e)}`); }
    }
    if (!committed || files === 0) {
      const round = { n, status: 'no-evidence', sha: committed ? sha : null };
      const twice = roundsSinceSplit(rounds, waits).at(-1)?.status === 'no-evidence';
      await storeRound(round, asked);
      await progress({ round: n, rounds: rounds.length, total: null, passed: false, best: best()?.n ?? null });
      const res = await trySplit();
      if (res) return res;
      if (twice) return finish('no-evidence', 'two rounds in a row left no commit or no evidence');
    } else {
      const round = { n, status: 'judge-pending', sha };
      await storeRound(round, asked);
      const res = await judgeRound(round) ?? await trySplit();
      if (res) return res;
    }
    const next = step();
    if (next.action === 'stop') return finish(next.reason);
    if (await cancelled()) return pause('cancelled', 'cancelled');
  }
}

module.exports = { runMissionLoop, bestMissionRound, roundsSinceSplit };
