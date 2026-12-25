'use strict';

/**
 * missionLoop.cjs — drives a mission's rounds in order. Everything that touches
 * a process, git or the queue is passed in, so the loop runs without a session;
 * git, isCancelled and onProgress may be async.
 * The record is written before the next maker round starts, so a crash loses at
 * most the round in progress. Round statuses: 'scored', 'judge-failed',
 * 'no-evidence', 'judge-pending' (judged first by the next dispatch) and
 * 'commit-missing' (set by the scheduler on a restart: counted, never the best).
 * `state` = the stored record a restart goes on from. A run with `notStarted`
 * never got a turn, so it does not use up a round.
 */

const fs = require('node:fs');
const { bestRound, nextStep, needsComparison } = require('./missionRounds.cjs');

const errText = (e) => (e && e.message ? e.message : String(e));

function emptyDir(dir) {
  if (typeof dir !== 'string' || !dir) return;
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
}

async function runMissionLoop(opts) {
  const { job, brief, projectCwd, evidenceDir, notesPath, state, store, git, judge } = opts;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const progress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  const cancelled = async () => (typeof opts.isCancelled === 'function' ? Boolean(await opts.isCancelled()) : false);
  const rounds = Array.isArray(state?.rounds) ? state.rounds.map((r) => ({ ...r })) : [];
  let sessionId = state?.sessionId ?? null;
  let lastRun = null;

  const save = (status, stopReason = null) => {
    const best = bestRound(rounds);
    try {
      store.writeMission(projectCwd, {
        slug: job.slug, epicId: job.epicId, brief: state?.brief ?? brief, sessionId,
        forkSha: state?.forkSha ?? null, status, stopReason, bestRound: best ? best.n : null,
        rounds: rounds.map((r) => ({ ...r })), note: state?.note ?? null,
      });
    } catch (e) { log(`mission record not written: ${errText(e)}`); }
  };

  // The pin comes first: a stored round's commit must outlive the worktree and its branch.
  const storeRound = async (round) => {
    if (opts.runId) round.runId = opts.runId;
    if (round.sha) {
      try { await git.pin(`refs/sm-mission/${job.slug}/round-${round.n}`, round.sha); } catch (e) { log(`pin of round ${round.n} failed: ${errText(e)}`); }
    }
    rounds.push(round);
    save('running');
  };

  // Not finished: the record stays 'running' so the next dispatch goes on.
  const pause = (stopReason, error) => {
    save('running', stopReason);
    return { ok: false, status: 'running', stopReason, bestRound: bestRound(rounds), lastRun, error, land: false };
  };

  async function finish(stopReason, failure) {
    const best = bestRound(rounds);
    let land = false;
    let error;
    if (best) {
      let head = null;
      try { head = await git.head(); } catch (e) { error = `cannot read HEAD: ${errText(e)}`; }
      if (!error && head !== best.sha) {
        let clean = false;
        try { clean = Boolean(await git.isClean()); } catch { clean = false; }
        if (!clean) {
          error = 'work tree has uncommitted changes; left as it is, not reset to the best round';
          log(error);
        } else {
          try { await git.resetTo(best.sha); } catch (e) { error = `reset to best round failed: ${errText(e)}`; }
        }
      }
      land = !error;
    }
    let ok = Boolean(best) && !error;
    let status = best?.passed && ok ? 'passed' : 'stopped';
    if (!best) {
      ok = false;
      error = failure || `mission ended with no scored round (${stopReason})`;
      status = 'failed';
    } else if (error) status = 'failed';
    save(status, stopReason);
    return { ok, status, stopReason, bestRound: best, lastRun, error, land: ok && land };
  }

  // Judge round n (record already holds it as 'judge-pending'). Returns a final result or null to go on.
  async function judgeRound(round) {
    let res;
    try { res = await judge({ brief, n: round.n, projectCwd, epicId: job.epicId, slug: job.slug }); } catch (e) { res = { ok: false, error: errText(e) }; }
    if (res?.retryLater) {
      log(`judge rate limited on round ${round.n}; it is judged first next dispatch`);
      return pause('rate-limited', res.error || 'judge rate limited');
    }
    if (!res?.ok) {
      round.status = 'judge-failed';
      round.error = res?.error || 'judge failed';
      save('running');
      return finish('judge-failed', round.error);
    }
    Object.assign(round, { status: 'scored', ...res.scored, fixes: res.fixes || [] });
    if (needsComparison(brief, rounds)) {
      const idx = rounds.indexOf(round);
      const before = bestRound(rounds.slice(0, idx));
      const done = rounds.filter((r) => r.beatsBest !== undefined).length;
      const order = done % 2 === 0 ? ['new', 'best'] : ['best', 'new'];
      try {
        const cmp = await opts.compare({ brief, projectCwd, n: round.n, newRound: round.n, bestRound: before.n, order });
        if (cmp?.ok && (cmp.closer === 'new' || cmp.closer === 'best')) round.beatsBest = cmp.closer === 'new';
        else log(`comparison failed: ${cmp?.error || 'no answer'}`);
      } catch (e) { log(`comparison failed: ${errText(e)}`); }
    }
    save('running');
    await progress({ round: round.n, rounds: rounds.length, total: round.total ?? null, passed: Boolean(round.passed), best: bestRound(rounds)?.n ?? null });
    return null;
  }

  // A round whose judging was rate limited goes first, with no new maker run.
  const pending = rounds.find((r) => r.status === 'judge-pending');
  if (pending) {
    const res = await judgeRound(pending);
    if (res) return res;
  }
  if (rounds.length > 0 && nextStep(brief, rounds).action === 'stop') {
    return finish(nextStep(brief, rounds).reason);
  }

  for (;;) {
    if (await cancelled()) return pause('cancelled', 'cancelled');
    const n = (rounds.at(-1)?.n ?? 0) + 1;
    let headBefore = rounds.at(-1)?.sha ?? state?.forkSha ?? null;
    let run;
    try { emptyDir(evidenceDir); } catch (e) { log(`evidence folder not emptied: ${errText(e)}`); }
    try { headBefore = await git.head(); } catch { /* keep the stored value */ }
    try {
      run = await opts.runMaker({ round: n, rounds: rounds.map((r) => ({ ...r })), best: bestRound(rounds) });
    } catch (e) { run = { exitCode: 1, error: errText(e) }; }
    lastRun = run;
    if (run?.notStarted) return pause('not-started', run.error || 'the maker never started');
    if (run?.sessionId) sessionId = run.sessionId;
    if (run?.rateLimited) return pause('rate-limited', 'rate limited');
    if (await cancelled()) return pause('cancelled', 'cancelled');
    if (!run || run.exitCode !== 0 || run.error) {
      return finish('maker-failed', `maker run failed: ${run?.error || `exit ${run?.exitCode}`}`);
    }

    try { store.saveNotes({ cwd: projectCwd, epicId: job.epicId, slug: job.slug, n, notesFile: notesPath }); } catch (e) { log(`notes not saved: ${errText(e)}`); }

    let sha = null;
    try { sha = await git.head(); } catch { /* none */ }
    const committed = Boolean(sha) && sha !== headBefore;
    let files = 0;
    if (committed) {
      try { files = store.collectEvidence({ cwd: projectCwd, epicId: job.epicId, slug: job.slug, n, evidenceDir }).files; } catch (e) { log(`evidence not collected: ${errText(e)}`); }
    }
    if (!committed || files === 0) {
      const round = { n, status: 'no-evidence', sha: committed ? sha : null };
      const twice = rounds.at(-1)?.status === 'no-evidence';
      await storeRound(round);
      await progress({ round: n, rounds: rounds.length, total: null, passed: false, best: bestRound(rounds)?.n ?? null });
      if (twice) return finish('no-evidence', 'two rounds in a row left no commit or no evidence');
    } else {
      const round = { n, status: 'judge-pending', sha };
      await storeRound(round);
      const res = await judgeRound(round);
      if (res) return res;
    }
    const step = nextStep(brief, rounds);
    if (step.action === 'stop') return finish(step.reason);
    if (await cancelled()) return pause('cancelled', 'cancelled');
  }
}

module.exports = { runMissionLoop };
