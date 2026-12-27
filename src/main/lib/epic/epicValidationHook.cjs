'use strict';

/**
 * epicValidationHook.cjs — the Epic settle runner: once an Epic has no
 * pending/running PRD it either queues ONE headless sweep validator for
 * unchecked completed PRDs, or sends ONE plan digest into the Epic's chat.
 *
 * WHY validation exists (PRD 986): PRD 972 ran 34 s, made zero edits, exited 0,
 * and the queue recorded `completed` — a job's self-report is never proof.
 *
 * Kill-switch: SM_EPIC_VALIDATION_DISABLE=1 turns the whole runner off.
 * SM_EPIC_SETTLE_SECONDS sets the debounce before a settle run (default 120).
 *
 * A sweep covers what fits one budget; the rest go to the next settle.
 *
 * This module spawns NO process itself: the sweep validator is a PRD queued
 * through the scheduler (which acquires a lib/scheduler/sessionSlots.cjs slot),
 * and the digest goes through the chat queue's pump, which does the same.
 *
 * Join-only: nothing here can create an Epic (epicMint.cjs's SINGLE-CREATOR
 * LAW). A closed Epic is judged too: a clean result is only recorded on its
 * archive, a bad one reopens that same Epic for the normal digest. If neither
 * an active Epic nor a complete archive exists, do nothing.
 */

const fs = require('node:fs');
const path = require('node:path');
const { evaluateEpicSettle } = require('./epicSettle.cjs');
const { buildSweepValidatorInput, isSweepValidatorSlug } = require('./epicSweepValidator.cjs');
const { bareSlug, makeDepResolver } = require('../prd/depSlugResolve.cjs');

/**
 * Default active-index reader: the same on-disk file
 * promptSessionEvents.cjs writes. Read-only here (no lock needed — a torn
 * read degrades to "skip", never to a bad write). Returns null on any
 * error/missing file so callers treat it as "no active Epic".
 */
function defaultReadActiveIndex(cwd) {
  try {
    const { opsPath } = require('../opsOwnership.cjs');
    const p = opsPath(cwd, 'prompt-sessions', 'active-index.json');
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

/** The digest's record-folder lines: absolute main-checkout paths when cwd resolves. */
function recordFolderLines(cwd, epicId) {
  try {
    if (typeof cwd === 'string' && cwd) {
      const { opsPath } = require('../opsOwnership.cjs');
      return [
        `Plan record folder (on disk in the main checkout, not committed): ${opsPath(cwd, 'plan-records', epicId)}${path.sep}`,
        `Legacy validation record folder: ${opsPath(cwd, 'reviews', 'validation', epicId)}${path.sep}`,
      ];
    }
  } catch { /* fall through to the relative form */ }
  return [
    `Plan record folder (relative to the project root): session-manager-operations/plan-records/${epicId}/`,
    `Legacy validation record folder: session-manager-operations/reviews/validation/${epicId}/`,
  ];
}

/**
 * buildSettledDigest — pure builder for the ONE plan-digest prompt.
 * Empty sections are omitted. `notValidatedReason` explains why the
 * settle.uncovered slugs were not sent to a sweep validator. `cwd` is the
 * project root: plan records live on disk in its main checkout
 * (plan-records/<epicId>/, never committed), so the digest names that
 * absolute folder plus the legacy reviews/validation/<epicId>/ one.
 */
const SEVERITY_ORDER = ['Critical', 'Important', 'Minor'];
const MAX_FINDING_LINES = 50;

function severityRank(sev) {
  const i = SEVERITY_ORDER.indexOf(String(sev || ''));
  return i === -1 ? SEVERITY_ORDER.length : i;
}

/** Collapse every whitespace run (newlines, tabs) to one space and trim. */
function oneLine(x) {
  return String(x ?? '').replace(/\s+/g, ' ').trim();
}

const errorLine = (e) => oneLine(e?.message || e);

/**
 * Findings section lines: every finding gets an outcome in the same turn —
 * Minor ones are the ones that get dropped when only verdict slugs are listed.
 * Critical first, then Important, then Minor (stable within a severity).
 */
function findingLines(findings) {
  const list = (Array.isArray(findings) ? findings : []).filter((f) => f && typeof f === 'object');
  if (!list.length) return [];
  const sorted = list
    .map((f, i) => ({ f, i }))
    .sort((a, b) => (severityRank(a.f.severity) - severityRank(b.f.severity)) || (a.i - b.i))
    .map((x) => x.f);
  const shown = sorted.slice(0, MAX_FINDING_LINES);
  const out = [
    '', `Findings (${list.length}) — give each one an outcome in this turn: a fix PRD or a one-line close reason:`,
    ...shown.map((f) => {
      const text = oneLine(f.text);
      const file = oneLine(f.file);
      return `- [${oneLine(f.severity)}] ${oneLine(f.prd)}:${text ? ` ${text}` : ''}${file ? ` (${file})` : ''}`;
    }),
  ];
  if (sorted.length > shown.length) out.push(`- …and ${sorted.length - shown.length} more in the records`);
  return out;
}

/**
 * Flatten verdict records ({ prd, at, findings[] }) to digest findings, keeping
 * only verdicts saved after `sinceMs` (null = keep all). A verdict with no
 * parseable `at` is kept only when there is no previous digest, or with `keepUndated`.
 */
function collectFindings(verdicts, sinceMs, { keepUndated = false } = {}) {
  const out = [];
  for (const v of Array.isArray(verdicts) ? verdicts : []) {
    if (!v || !Array.isArray(v.findings) || !v.findings.length) continue;
    if (sinceMs != null) {
      const t = typeof v.at === 'string' ? Date.parse(v.at) : NaN;
      if (Number.isFinite(t) ? t <= sinceMs : !keepUndated) continue;
    }
    for (const f of v.findings) {
      if (!f || typeof f !== 'object') continue;
      out.push({ prd: v.prd, severity: f.severity, text: f.text, file: f.file });
    }
  }
  return out;
}

function defaultReadVerdictFiles(cwd, epicId) {
  try {
    return require('./epicOutsideRead.cjs').readVerdictFiles(cwd, epicId);
  } catch {
    return [];
  }
}

function defaultReadClosedSession(cwd, epicId) {
  return require('./archivedEpicEvents.cjs').readArchivedEpic(cwd, epicId);
}

const atMs = (at) => (typeof at === 'string' ? Date.parse(at) : NaN);

/** When a parked row was parked (ms), or NaN: the same reading epicSettle.cjs uses for its own news rule. */
function parkedAt(row) {
  const hist = Array.isArray(row?.statusHistory) ? row.statusHistory : [];
  const entry = hist.findLast((h) => h && h.to === row.status);
  return [entry?.at, row?.finishedAt].map(atMs).find(Number.isFinite) ?? NaN;
}

/**
 * The row whose wait ran out and stopped `row` too, or null when `row` waited itself, that
 * row is gone, or the dependencies form a cycle. One stop (stopExpiredWait in scheduler.cjs)
 * gives all its rows the same waitExpiredAt, so an older stop of a dependency does not count.
 */
function expiredWaitRoot(row, resolver) {
  const seen = new Set([row]);
  const stoppedDeps = (r) => (Array.isArray(r.dependsOn) ? r.dependsOn : [])
    .flatMap((d) => resolver.rowsForDep(d, r))
    .filter((d) => d.waitExpiredAt === row.waitExpiredAt);
  const queue = stoppedDeps(row);
  for (const r of queue) { // grows while it is read
    if (seen.has(r)) continue;
    seen.add(r);
    const next = stoppedDeps(r);
    if (!next.length) return r;
    queue.push(...next);
  }
  return null;
}

/**
 * What went wrong on a closed session after its floor: the later of its newest
 * digest and its close. Older records were settled by that digest or by whoever
 * closed the session. An item with no readable time (`t` NaN) counts as new.
 * @returns {{ t: number, reason: string }[]} one sentence per bad item, worst kind first
 */
function closedSessionNews({ epicId, cwd, state, verdicts }) {
  const { events, jobs, settle, session, archivedAt } = state;
  const floor = Math.max(-Infinity, ...[
    ...events.filter((e) => e && e.outcome === 'digest').map((e) => e.at),
    session.completedAt, session.archivedAt, archivedAt,
  ].map(atMs).filter(Number.isFinite));

  const newestEvent = (slug, matches) => events
    .filter((e) => e && typeof e.prdSlug === 'string' && bareSlug(e.prdSlug) === bareSlug(slug) && matches(e))
    .reduce((best, e) => (best && atMs(best.at) > atMs(e.at) ? best : e), null);
  const projectRows = jobs.filter((r) => r && (r.cwd == null || r.cwd === cwd));
  const rows = projectRows.filter((r) => _rowInEpic(r, epicId));
  const resolver = makeDepResolver(projectRows);
  const expired = rows
    .filter((r) => r.waitExpiredAt && r.status !== 'completed')
    .map((r) => ({ r, root: expiredWaitRoot(r, resolver) }))
    .sort((a, b) => Number(!!a.root) - Number(!!b.root)); // the jobs that waited come first
  const why = (text) => (oneLine(text) ? `: ${oneLine(text)}` : '');

  const items = [
    ...settle.refuted.map(({ slug, reason }) => {
      const e = newestEvent(slug, (x) => x.validation === 'refuted');
      return { t: atMs(e?.at), reason: `check ${e?.prdSlug || slug} failed${why(reason)}` };
    }),
    ...settle.failed.map((slug) => ({
      t: atMs(newestEvent(slug, (x) => x.outcome === 'failed')?.at),
      reason: `PRD ${slug} failed`,
    })),
    ...settle.parked.map((slug) => ({
      t: parkedAt(rows.find((r) => String(r.slug) === slug && r.status === 'needs_review')),
      reason: `PRD ${slug} stopped and needs review`,
    })),
    ...expired.map(({ r, root }) => ({
      t: atMs(r.waitExpiredAt),
      reason: root
        ? `PRD ${r.slug} stopped because it was behind ${root.slug}, which waited too long`
        : `PRD ${r.slug} waited too long for its precondition`,
    })),
    ...(Array.isArray(verdicts) ? verdicts : []).flatMap((v) => {
      const [first] = collectFindings([v], null);
      return first ? [{ t: atMs(v.at), reason: `check ${v.prd} found a problem${why(first.text)}` }] : [];
    }),
  ];
  return items.filter((i) => !(i.t <= floor));
}

function buildSettledDigest(settle, { epicId, notValidatedReason, cwd, findings } = {}) {
  const s = settle || {};
  const verified = s.verified || [];
  const refuted = s.refuted || [];
  const failed = s.failed || [];
  const parked = s.parked || [];
  const cancelled = s.cancelled || [];
  const waitExpired = s.waitExpired || [];
  const notValidated = (s.uncovered || []).map((u) => (typeof u === 'string' ? u : u.slug));
  const held = Array.isArray(s.held) ? s.held : [];
  const head = held.length
    ? [
      `PLAN SETTLED — nothing of this session is running; ${held.length} PRD(s) are held on a precondition and will run on their own:`,
      ...held.map((h) => `- ${h.slug}${h.reason ? ` — ${h.reason}` : ''}`),
      'This is ONE digest, not a per-PRD request.',
    ]
    : [`PLAN SETTLED — no PRD of this session is pending or running. This is ONE digest, not a per-PRD request.`];
  const lines = [
    ...head,
    ...recordFolderLines(cwd, epicId),
    'Do NOT re-verify VERIFIED PRDs — a validator already checked them.',
  ];
  if (verified.length) {
    lines.push('', `Verified (${verified.length}):`, ...verified.map((v) => `- ${v}`));
  }
  if (refuted.length) {
    lines.push('', `REFUTED (${refuted.length}):`, ...refuted.map((r) => `- ${r.slug}${r.reason ? ` — ${r.reason}` : ''}`));
  }
  if (failed.length) {
    lines.push('', `Failed (${failed.length}):`, ...failed.map((f) => `- ${f}`));
  }
  if (parked.length) {
    lines.push('', `Parked (needs_review) (${parked.length}):`, ...parked.map((p) => `- ${p}`));
  }
  if (cancelled.length) {
    lines.push(
      '', `Cancelled (${cancelled.length}) — stopped by scheduler_cancel_job; only scheduler_reset_job revives them:`,
      ...cancelled.map((c) => `- ${c}`),
    );
  }
  if (waitExpired.length) {
    lines.push(
      '', `Waited until the last date (${waitExpired.length}) — stopped because the precondition never came true. To wait again, set a new waitUntil with scheduler_update_prd, then scheduler_reset_job:`,
      ...waitExpired.map((w) => `- ${w.slug}${w.reason ? ` — ${oneLine(w.reason)}` : ''}`),
    );
  }
  lines.push(...findingLines(findings));
  if (notValidated.length) {
    lines.push(
      '', `Not validated (${notValidated.length}) — ${notValidatedReason || 'no validator checked them'}:`,
      ...notValidated.map((n) => `- ${n}`),
      `Validate these here: read each PRD file under session-manager-operations/scheduler/epics/${epicId}/prds-archived/ by slug, check every acceptance criterion against the working tree, and reply VERIFIED or REFUTED per slug.`,
    );
  }
  return lines.join('\n');
}

const DEFAULT_SETTLE_SECONDS = 120;

function settleDelayMs() {
  const raw = process.env.SM_EPIC_SETTLE_SECONDS;
  const n = /^\d+$/.test(String(raw || '').trim()) ? parseInt(String(raw).trim(), 10) : 0;
  return (n > 0 ? n : DEFAULT_SETTLE_SECONDS) * 1000;
}

const _rowInEpic = (r, epicId) => r && (r.epicId === epicId || r.sourcePromptId === epicId);

/**
 * runEpicSettle({ cwd, epicId, undelivered }, deps) → { action, reason?, slug?, error? }
 * Never throws. `error` is one line on what went wrong, for a result that is tried again.
 * Actions: 'none' | 'sweep-queued' | 'digest-sent' | 'digest-held' |
 * 'digest-kept' (no confirmed delivery, resent later) | 'digest-undelivered' |
 * 'digest-handed-off'.
 * `sendPrompt(epicId, prompt, extra, { onStored })` may await onStored() once it has
 * stored the digest, before the send; the digest event is written then. Its fourth argument
 * also has `needsChat`: a stopped or held PRD, which the report-handler mission always hands back.
 * A closed session (`readClosedSession`) adds 'closed-clean' (recorded, stays closed) and
 * 'reopen-failed' (recorded without a mark, so the next settle tries again). Its deps:
 * `onClosedClean({ cwd, epicId, settle, waitsLeft })` is awaited before the mark is written;
 * `reopenSession({ cwd, epicId, reason })` fails by throwing or resolving false / { ok: false };
 * `onReopenFailed({ cwd, epicId, reason, digest })` gets the digest that could not be sent.
 * `checkPreflight(row)` runs one untried row's preflight and records its hold; when it throws,
 * the reason is 'preflight-error'.
 * `undelivered` { prompt, needsChat, digestKey?, onlyPassedChecks? } is a message an earlier run
 * could not deliver: the session gets it before anything is judged, and is reopened for it when
 * closed. With onlyPassedChecks a closed session stays closed and its archive records that.
 * `keepUndelivered(message)` is told about every message that could not be delivered, and gets
 * null once the earlier one was delivered or recorded.
 * An error of `onClosedClean` may carry such a message as `undelivered`.
 */
async function runEpicSettle({ cwd, epicId, undelivered } = {}, deps = {}) {
  const {
    readActiveIndex = defaultReadActiveIndex,
    readClosedSession = defaultReadClosedSession,
    reopenSession,
    onClosedClean,
    onReopenFailed,
    loadJobs = async () => [],
    loadHistory = async () => [],
    createPrd,
    resolveBaseSha = async () => null,
    readGateMs = async () => new Map(),
    checkPreflight,
    jobBudget,
    sendPrompt,
    appendResponseEvent,
    keepUndelivered = () => {},
    readVerdictFiles = defaultReadVerdictFiles,
    now = Date.now,
    log = console,
  } = deps;
  try {
    if (process.env.SM_EPIC_VALIDATION_DISABLE === '1') return { action: 'none', reason: 'disabled' };
    if (!cwd || !epicId) return { action: 'none', reason: 'missing-args' };

    const readState = async () => {
      const index = readActiveIndex(cwd);
      let session = index && index.sessions && index.sessions[epicId];
      let events = (index && index.events && index.events[epicId]) || [];
      const closed = !session || session.status !== 'active';
      let archivedAt = null;
      if (closed) {
        const archive = await readClosedSession(cwd, epicId);
        if (!archive || !archive.session) return null;
        ({ session, archivedAt = null } = archive);
        events = archive.events || [];
      }
      const jobs = (await loadJobs()) || [];
      const history = (await loadHistory()) || [];
      return { closed, session, archivedAt, events, jobs, history, settle: evaluateEpicSettle({ epicId, cwd, events, jobs, now: now() }) };
    };
    let state = await readState();
    if (!state) return { action: 'none', reason: 'epic-not-active' };

    let reopenFailure = '';
    /**
     * Reopen the closed session of `state` and read it again. Null when that failed: then
     * reopenFailure says why, onReopenFailed was told, with the digest `buildPrompt()` gives, and the archive has a line.
     */
    const reopen = async (reason, buildPrompt) => {
      let error = null;
      let reopened = null;
      try {
        const res = await reopenSession({ cwd, epicId, reason });
        if (res === false || (res && res.ok === false)) error = res.message || res.error || res.reason || 'refused';
        else reopened = await readState();
      } catch (e) {
        error = e && e.message ? e.message : String(e);
      }
      if (reopened && !reopened.closed) return reopened;
      const why = oneLine(error || 'the session is still closed');
      try { (log || console).error('[epicValidationHook] reopen failed', epicId, why); } catch { /* noop */ }
      try {
        if (typeof onReopenFailed === 'function') {
          await onReopenFailed({ cwd, epicId, reason, digest: await buildPrompt() });
        }
      } catch (e) {
        try { (log || console).error('[epicValidationHook] onReopenFailed failed', epicId, e); } catch { /* noop */ }
      }
      reopenFailure = `${reason}. It could not be reopened (${why})`;
      const text = `Checked after the session closed: ${reopenFailure}`;
      // Each retry ends here again: the same line right after itself says nothing new.
      if (state.events.at(-1)?.text !== text) await appendResponseEvent(cwd, epicId, text, { allowArchived: true });
      return null;
    };

    if (undelivered && state.closed && undelivered.onlyPassedChecks === true) {
      const recorded = await appendResponseEvent(
        cwd, epicId, 'A plan digest was not delivered before the session closed. It reported only passed checks, so the session stays closed',
        { allowArchived: true },
      );
      if (recorded === false) return { action: 'digest-undelivered', error: 'the archive of the session could not be written' };
      keepUndelivered(null);
    } else if (undelivered) {
      if (state.closed) {
        state = await reopen('a message about its results is still owed', () => undelivered.prompt);
        if (!state) return { action: 'reopen-failed', error: reopenFailure };
      }
      const refusal = await sendUndelivered({ cwd, epicId, undelivered }, { sendPrompt, log });
      if (refusal) return { action: 'digest-undelivered', error: refusal };
      keepUndelivered(null);
      state = await readState();
      if (!state) return { action: 'none', reason: 'epic-not-active' };
      // The mark says that everything up to now was reported, so it is left out when there is newer news.
      const isCurrent = undelivered.digestKey && undelivered.digestKey === state.settle.digestKey;
      await appendResponseEvent(
        cwd, epicId, 'A message that could not be delivered earlier was sent',
        isCurrent ? { outcome: 'digest', digestKey: undelivered.digestKey } : {},
      );
      state = await readState();
      if (!state) return { action: 'none', reason: 'epic-not-active' };
    }
    if (!state.settle.settled && state.settle.untried.length && typeof checkPreflight === 'function') {
      // Run the checks dispatch has not reached yet, then judge once more. The
      // checks can take minutes, so the Epic's events are read again too.
      const { jobs, settle: { untried } } = state;
      for (const slug of untried) {
        try {
          await checkPreflight(jobs.find((r) => _rowInEpic(r, epicId) && String(r.slug) === slug));
        } catch (e) {
          try { (log || console).error('[epicValidationHook] preflight check failed', epicId, slug, e); } catch { /* noop */ }
          return { action: 'none', reason: 'preflight-error', error: errorLine(e) };
        }
      }
      state = await readState();
      if (!state) return { action: 'none', reason: 'epic-not-active' };
    }
    const { events, jobs, history } = state;
    let { settle } = state;
    if (!settle.settled) return { action: 'none', reason: 'not-settled' };
    // An expired wait or a late finding is news the settle evaluator does not see.
    const news = state.closed
      ? closedSessionNews({ epicId, cwd, state, verdicts: await readVerdictFiles(cwd, epicId) })
      : [];
    if (!settle.hasContent && !news.length) return { action: 'none', reason: 'no-content' };

    // Macro builds (rows carrying macroId): the artifact check and gate are the
    // done-check; no sweep validator, no digest chat turn.
    const macroSlugs = new Set();
    let epicRows = 0;
    for (const r of [...jobs, ...history]) {
      if (!_rowInEpic(r, epicId)) continue;
      epicRows++;
      if (typeof r.macroId === 'string' && r.macroId.trim()) macroSlugs.add(bareSlug(r.slug));
    }
    if (epicRows > 0 && [...jobs, ...history].every((r) => !_rowInEpic(r, epicId) || (typeof r.macroId === 'string' && r.macroId.trim()))) {
      return { action: 'none', reason: 'macro-build' };
    }

    let newestDigest = null;
    for (const e of events) if (e && e.outcome === 'digest') newestDigest = e;
    // The key holds no times, so a second failure of the same PRD has the same key.
    // Undated news never passes here: it would reopen the session on every settle.
    const datedNews = news.some((n) => Number.isFinite(n.t));
    if (newestDigest && newestDigest.digestKey === settle.digestKey && !datedNews) {
      return { action: 'none', reason: 'already-digested' };
    }

    let notValidatedReason = null;
    if (settle.uncovered.length) {
      const swept = new Set();
      for (const r of [...jobs, ...history]) {
        if (!_rowInEpic(r, epicId) || !isSweepValidatorSlug(r.slug) || !Array.isArray(r.dependsOn)) continue;
        for (const d of r.dependsOn) swept.add(bareSlug(d));
      }
      const candidates = settle.uncovered.filter((u) => {
        const b = u.bareSlug || bareSlug(u.slug);
        return !swept.has(b) && !macroSlugs.has(b);
      });
      if (candidates.length) {
        const byBare = new Map();
        for (const h of history) {
          if (!h || !h.landedCommit || (h.cwd != null && h.cwd !== cwd)) continue;
          const b = bareSlug(h.slug);
          const prev = byBare.get(b);
          if (!prev || String(h.finishedAt) < String(prev.finishedAt)) byBare.set(b, h);
        }
        let earliest = null;
        for (const c of candidates) {
          const h = byBare.get(c.bareSlug || bareSlug(c.slug));
          if (h && (!earliest || String(h.finishedAt) < String(earliest.finishedAt))) earliest = h;
        }
        let baseSha = null;
        try { baseSha = earliest ? await resolveBaseSha(cwd, earliest.landedCommit) : null; } catch { baseSha = null; }
        let gateMap = new Map();
        try {
          const m = await readGateMs(cwd, epicId, candidates.map((c) => c.slug));
          if (m instanceof Map) gateMap = m;
        } catch (e) {
          try { (log || console).error('[epicValidationHook] readGateMs failed', epicId, e); } catch { /* noop */ }
        }
        const sized = candidates.map((c) => ({ ...c, gateMs: gateMap.get(c.slug) }));
        const { input, carried } = buildSweepValidatorInput({ epicId, cwd, uncovered: sized, baseSha, now: now(), jobBudget });
        let res;
        try {
          res = await createPrd(input);
        } catch (e) {
          res = { ok: false, error: e && e.message ? e.message : String(e) };
        }
        if (res && res.ok) return { action: 'sweep-queued', slug: input.slug, carried: carried.length };
        notValidatedReason = `the validator could not be queued: ${(res && res.error) || 'unknown error'}`;
      } else {
        notValidatedReason = 'a sweep validator already ran and did not check them';
      }
    }

    const buildDigest = async () => {
      let findings = [];
      let areFindingsKnown = true;
      try {
        const sinceMs = newestDigest ? Date.parse(newestDigest.at) : null;
        findings = collectFindings(
          (await readVerdictFiles(cwd, epicId)) || [],
          sinceMs != null && Number.isFinite(sinceMs) ? sinceMs : null,
          { keepUndated: state.closed },
        );
      } catch (e) {
        areFindingsKnown = false;
        try { (log || console).error('[epicValidationHook] readVerdictFiles failed', epicId, e); } catch { /* noop */ }
      }
      const { refuted, failed, parked, cancelled, waitExpired, uncovered } = settle;
      return {
        prompt: buildSettledDigest(settle, { epicId, notValidatedReason, cwd, findings }),
        onlyPassedChecks: areFindingsKnown
          && [findings, refuted, failed, parked, cancelled, waitExpired, uncovered].every((l) => l.length === 0),
      };
    };

    if (state.closed) {
      if (!news.length && !settle.uncovered.length) {
        try {
          if (typeof onClosedClean === 'function') {
            await onClosedClean({ cwd, epicId, settle, waitsLeft: settle.held.length > 0 });
          }
        } catch (e) {
          try { (log || console).error('[epicValidationHook] onClosedClean failed', epicId, e); } catch { /* noop */ }
          if (e?.undelivered) keepUndelivered({ ...e.undelivered, digestKey: settle.digestKey });
          return { action: 'none', reason: 'closed-clean-failed', error: errorLine(e) };
        }
        await appendResponseEvent(
          cwd, epicId,
          `Checked after the session closed: ${settle.verified.length} verified, nothing to fix`,
          { outcome: 'digest', digestKey: settle.digestKey, allowArchived: true },
        );
        return { action: 'closed-clean' };
      }
      const reason = news.length
        ? news[0].reason
        : `PRD ${settle.uncovered[0].slug} was not checked: ${oneLine(notValidatedReason)}`;
      const reopened = await reopen(reason, async () => (await buildDigest()).prompt);
      if (!reopened) return { action: 'reopen-failed', error: reopenFailure };
      if (!reopened.settle.settled) return { action: 'none', reason: 'not-settled' };
      settle = reopened.settle;
    }

    const { prompt, onlyPassedChecks } = await buildDigest();
    const mark = { outcome: 'digest', digestKey: settle.digestKey };
    const counts = `${settle.verified.length} verified, ${settle.refuted.length} refuted, ${settle.uncovered.length} not validated`;
    // The mark closes the settle window. A sender that stores the digest first calls
    // onStored, so the mark is written before the send and an app stop cannot repeat
    // the digest. Otherwise the mark goes on the event written after the send.
    let recorded = false;
    const onStored = async () => {
      try {
        recorded = (await appendResponseEvent(cwd, epicId, `Plan digest: ${counts}`, mark)) !== false;
      } catch (e) {
        try { (log || console).error('[epicValidationHook] digest event failed', epicId, e); } catch { /* noop */ }
      }
    };
    const needsChat = [settle.failed, settle.parked, settle.cancelled, settle.waitExpired, settle.held].some((l) => l?.length > 0);
    let sent;
    try {
      sent = await sendPrompt(epicId, prompt, { origin: 'scheduler', heldKind: 'settle-digest' }, { onStored, needsChat });
    } catch (e) {
      sent = { disposition: 'unconfirmed', reason: e && e.message ? e.message : String(e) };
    }
    const meta = recorded ? {} : mark;
    if (sent && (sent.disposition === 'unconfirmed' || sent.disposition === 'refused')) {
      // The held-turn store does not keep this digest, so the caller does. Never stored:
      // no mark, so a later settle can also report the same verdicts and findings again.
      // Stored, then finally refused: the mark stays.
      keepUndelivered({ prompt, needsChat, onlyPassedChecks, ...(recorded ? {} : { digestKey: settle.digestKey }) });
      await appendResponseEvent(cwd, epicId, `Plan digest not delivered (${sent.reason || sent.disposition})`, {});
      return { action: 'digest-undelivered', error: oneLine(sent.reason || sent.disposition) };
    }
    if (sent && sent.disposition === 'held' && sent.reason === 'unconfirmed-send') {
      await appendResponseEvent(cwd, epicId, 'Plan digest got no confirmed delivery — it is kept for a retry', meta);
      return { action: 'digest-kept' };
    }
    if (sent && sent.disposition === 'held') {
      await appendResponseEvent(
        cwd, epicId,
        'Plan digest held by the usage hold — it is delivered when the hold clears',
        { ...meta, held: true },
      );
      return { action: 'digest-held' };
    }
    if (sent && sent.disposition === 'handed-off') {
      await appendResponseEvent(cwd, epicId, `Plan digest handed to a fresh session (${sent.slug}) because this chat was idle`, meta);
      return { action: 'digest-handed-off' };
    }
    if (!recorded) await appendResponseEvent(cwd, epicId, `Plan digest sent: ${counts}`, mark);
    return { action: 'digest-sent' };
  } catch (e) {
    try { (log || console).error('[epicValidationHook] settle error', epicId, e); } catch { /* noop */ }
    return { action: 'none', reason: 'error', error: errorLine(e) };
  }
}

/** Send a kept message to its session, which is open. Resolves null, or why it could not be delivered again. */
async function sendUndelivered({ epicId, undelivered: { prompt, needsChat } }, { sendPrompt, log }) {
  let sent;
  try {
    sent = await sendPrompt(epicId, prompt, { origin: 'scheduler', heldKind: 'settle-digest' }, { needsChat });
  } catch (e) {
    sent = { disposition: 'unconfirmed', reason: e?.message || String(e) };
  }
  if (sent?.disposition !== 'unconfirmed' && sent?.disposition !== 'refused') return null;
  try { (log || console).error('[epicValidationHook] kept message not delivered', epicId, sent.reason || sent.disposition); } catch { /* noop */ }
  return oneLine(sent.reason) || sent.disposition;
}

const _settle = new Map(); // `${cwd}::${epicId}` -> { timer, running }

/**
 * scheduleEpicSettle({ cwd, epicId }, run, { delayMs }) — debounce per
 * (cwd, epicId): a new call resets the timer; timers are unref'd; a run in
 * flight is never started twice.
 */
function scheduleEpicSettle({ cwd, epicId } = {}, run, { delayMs } = {}) {
  if (!cwd || !epicId || typeof run !== 'function') return;
  const key = `${cwd}::${epicId}`;
  const entry = _settle.get(key) || { timer: null, running: false };
  _settle.set(key, entry);
  if (entry.timer) clearTimeout(entry.timer);
  const delay = Number.isFinite(delayMs) && delayMs >= 0 ? delayMs : settleDelayMs();
  entry.timer = setTimeout(async () => {
    entry.timer = null;
    if (entry.running) return;
    entry.running = true;
    try {
      await run({ cwd, epicId });
    } catch (e) {
      try { console.error('[epicValidationHook] settle run error', epicId, e); } catch { /* noop */ }
    } finally {
      entry.running = false;
      if (!entry.timer) _settle.delete(key);
    }
  }, delay);
  if (entry.timer && typeof entry.timer.unref === 'function') entry.timer.unref();
}

/** True while a settle timer or a settle run of this Epic exists. */
function isSettleActive({ cwd, epicId }) {
  return _settle.has(`${cwd}::${epicId}`);
}

/** Test hook: clear pending settle timers. */
function __resetSettleForTests() {
  for (const e of _settle.values()) if (e.timer) clearTimeout(e.timer);
  _settle.clear();
}

module.exports = {
  buildSettledDigest,
  runEpicSettle,
  scheduleEpicSettle,
  isSettleActive,
  __resetSettleForTests,
};
