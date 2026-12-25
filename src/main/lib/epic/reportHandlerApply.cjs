'use strict';

/**
 * reportHandlerApply.cjs — carries out the decision of a finished
 * report-handler job: queue the PRDs, apply the PRD edits, release the reviewed
 * plan, then note the outcome for the Epic chat. Whenever that cannot be done in
 * full, the original report goes to the chat with what was already applied.
 *
 * No I/O of its own: both stores and every action are injected. A claim on the
 * store entry comes first, so one report is applied at most once.
 */

const { parseReportResult } = require('./reportHandlerSchema.cjs');

/** @param {unknown} err */
function messageOf(err) {
  return err instanceof Error ? err.message : String(err);
}

/** @param {unknown} text */
function oneLine(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

/** The error text of a refused PRD API call; a batch create lists one error per entry. */
function refusalOf(res) {
  if (Array.isArray(res?.errors) && res.errors.length) {
    return res.errors.map((e) => (e?.slug ? `${e.slug}: ${e.error}` : String(e?.error ?? e))).join('; ');
  }
  return res?.error ? String(res.error) : 'refused without a reason';
}

function assertOk(res) {
  if (res?.ok !== true) throw new Error(refusalOf(res));
}

/** The batch create returns the bare slug plus the numbered file name; the numbered slug names the PRD. */
function createdSlug(p) {
  return typeof p?.filename === 'string' ? p.filename.replace(/\.md$/, '') : String(p?.slug);
}

/** Apply edits in order; each old text must occur exactly once in the body as it then stands. */
function editBody(body, edits) {
  if (typeof body !== 'string') throw new Error('the PRD body could not be read');
  return edits.reduce((text, edit, i) => {
    const at = text.indexOf(edit.old);
    if (at === -1) throw new Error(`bodyEdits[${i}]: the old text does not occur in the PRD body`);
    if (text.indexOf(edit.old, at + 1) !== -1) throw new Error(`bodyEdits[${i}]: the old text occurs more than once in the PRD body`);
    return text.slice(0, at) + edit.new + text.slice(at + edit.old.length);
  }, body);
}

/** The PRD, only when it belongs to the report's Epic. */
async function ownPrd(slug, entry, deps) {
  const prd = await deps.getPrd(slug);
  if (!prd) throw new Error(`PRD ${slug} was not found`);
  if (prd.epicId !== entry.epicId) throw new Error(`PRD ${slug} belongs to another Epic`);
  return prd;
}

async function applyUpdate(update, entry, deps) {
  const { prd: slug, dependsOn, bodyEdits, ...sections } = update;
  const prd = await ownPrd(slug, entry, deps);
  assertOk(await deps.updatePrd({
    slug,
    cwd: entry.cwd,
    ...sections,
    // A top-level dependsOn is ignored by updatePrd, which still answers ok.
    ...(dependsOn === undefined ? {} : { frontmatter: { dependsOn } }),
    ...(bodyEdits === undefined ? {} : { body: editBody(prd.body, bodyEdits) }),
  }));
}

/**
 * Run the actions in order; the first refusal stops the rest.
 * @returns {Promise<{ applied: string[], created: string[], failure: { step: string, error: string } | null }>}
 */
async function runActions(result, entry, deps) {
  const applied = [];
  const created = [];
  let step = '';
  try {
    if (result.prds.length) {
      step = 'queue the new PRDs';
      const res = await deps.createPrds(result.prds.map((p) => ({ ...p, sourcePromptId: entry.epicId, cwd: entry.cwd })));
      assertOk(res);
      created.push(...(res.prds ?? []).map(createdSlug));
      applied.push(...created.map((slug) => `queued PRD ${slug}`));
    }
    for (const update of result.updates) {
      step = `update PRD ${update.prd}`;
      await applyUpdate(update, entry, deps);
      applied.push(`updated PRD ${update.prd}`);
    }
    if (result.release) {
      const { validateSlug, accepted, rejected } = result.release;
      step = `release plan ${validateSlug}`;
      await ownPrd(validateSlug, entry, deps);
      const res = await deps.releasePlan({ validateSlug, accepted, rejected });
      // recordPlanRelease answers with the record, which has no `ok`.
      if (!res || res.ok === false) throw new Error(refusalOf(res));
      applied.push(`released plan ${validateSlug}`);
    }
    return { applied, created, failure: null };
  } catch (err) {
    return { applied, created, failure: { step, error: messageOf(err) } };
  }
}

/** Why the chat gets the report without any action, or null when the result can be applied. */
function chatReason(job, parsed) {
  if (job.status !== 'completed') return `the job ended as ${job.status}`;
  if (!parsed.ok) return `its result was not valid: ${parsed.error}`;
  if (parsed.value.outcome === 'needs-chat') return parsed.value.reason;
  return null;
}

function failureText(job, { applied, failure }, prompt) {
  return [
    `Job ${job.slug} handled this automatic report only in part: it could not ${failure.step}.`,
    `Error: ${failure.error}`,
    applied.length
      ? `Already applied, do not repeat:\n${applied.map((a) => `- ${a}`).join('\n')}`
      : 'Already applied: nothing.',
    '',
    prompt,
  ].join('\n');
}

/** Append one Epic timeline row. Returns what went wrong, or null. */
async function appendOnce(text, entry, deps) {
  try {
    const ok = await deps.appendEvent(entry.cwd, entry.epicId, text, { prdSlug: entry.handlerSlug });
    return ok === false || ok?.ok === false ? `event not appended: ${ok?.reason ?? 'refused'}` : null;
  } catch (err) {
    return messageOf(err);
  }
}

/**
 * Move an open report from the report store to the held-turn store. Synchronous, so
 * an app stop finds it in at least one of them. Throws when it could not be moved;
 * the report is then still open.
 * @returns {string | null} the held entry's id, or null when an entry already carries the report
 */
function moveToHeld(text, target, entry, { store, held }) {
  const markSent = () => {
    if (!store.markSent(entry.handlerSlug)) throw new Error('the report is no longer open');
  };
  if (held.entriesFor(entry.epicId).some((e) => e.prompt.includes(entry.prompt))) {
    markSent();
    return null;
  }
  const { id, created } = held.begin({
    tabId: entry.epicId, prompt: text, kind: target.heldKind, reportKind: entry.kind, sessionId: target.sessionId, cwd: target.cwd,
  });
  try {
    markSent();
  } catch (err) {
    if (created) held.cancel(id);
    throw err;
  }
  return id;
}

/** True when the chat can never take the report. The target always names its session and cwd. */
function isFinalRefusal(sent) {
  return sent?.disposition === 'refused' && (sent.reason === 'completed' || sent.reason === 'unknown-target');
}

/**
 * Give an open report to its chat: store it as a held turn, mark it sent, send it,
 * apply the result. Never throws.
 * - 'sent': the chat accepted it, or the held-turn store keeps it and sends it later.
 * - 'unsent': it could not be stored, so nothing was sent and the report stays open; or
 *   the chat refused it for good, which one timeline event says.
 * @param {string} text the prompt; it contains entry.prompt
 * @param {any} entry the chatReportStore entry
 * @param {Pick<ApplyDeps, 'store'|'held'|'sendPrompt'|'appendEvent'>} deps
 * @returns {Promise<{ action: 'sent'|'unsent', error?: string }>}
 */
async function sendToChat(text, entry, deps) {
  const target = { sessionId: entry.sessionId, cwd: entry.cwd, origin: 'scheduler', heldKind: 'scheduler-notice' };
  let id;
  try {
    id = moveToHeld(text, target, entry, deps);
  } catch (err) {
    return { action: 'unsent', error: messageOf(err) };
  }
  if (id === null) return { action: 'sent' };
  let sent;
  try {
    sent = await deps.sendPrompt(entry.epicId, text, target);
  } catch (err) {
    sent = { disposition: 'unconfirmed', reason: messageOf(err) };
  }
  // No await before finish: a late answer must find its entry.
  deps.held.finish(id, sent);
  if (!isFinalRefusal(sent)) return { action: 'sent' };
  const eventError = await appendOnce(
    `Automatic report (${entry.kind}) from job ${entry.handlerSlug} could not reach this chat (${sent.reason}). It will not be sent again.`,
    entry,
    deps,
  );
  return { action: 'unsent', error: [`refused: ${sent.reason}`, eventError].filter(Boolean).join('; ') };
}

/** The Epic timeline row. The note already holds the outcome, so a failure here is only returned. */
function postEvent(result, created, entry, deps) {
  const text = created.length ? `${result.summary}\n\nPRDs queued: ${created.join(', ')}` : result.summary;
  return appendOnce(text, entry, deps);
}

/**
 * @typedef {{
 *   store: Pick<typeof import('./chatReportStore.cjs'), 'findByHandler'|'claim'|'markSent'|'markNoted'>,
 *   held: Pick<typeof import('../scheduler/heldSchedulerTurns.cjs'), 'entriesFor'|'begin'|'finish'|'cancel'>,
 *   createPrds: (entries: object[]) => any,
 *   getPrd: (slug: string) => any,
 *   updatePrd: (args: object) => any,
 *   releasePlan: (args: object) => any,
 *   sendPrompt: (epicId: string, text: string, opts: object) => any,
 *   appendEvent: (cwd: string, epicId: string, text: string, meta: object) => any,
 * }} ApplyDeps
 */

/**
 * Apply one finished report-handler job. Never throws.
 * - 'ignored': no entry, or the report is already claimed or settled.
 * - 'noted': every action applied. `error` is set when only the timeline event failed.
 * - 'sent' | 'unsent': the original report was given to the chat; see sendToChat.
 * - 'error': the store failed.
 * @param {{ job: { slug: string, status: string }, structured?: unknown }} args
 * @param {ApplyDeps} deps
 * @returns {Promise<{ action: 'ignored'|'noted'|'sent'|'unsent'|'error', applied?: string[], created?: string[], error?: string }>}
 */
async function applyReportResult(args, deps) {
  try {
    const { job, structured } = args;
    const { store } = deps;
    const entry = store.findByHandler(job.slug);
    // No await before the claim: a concurrent apply must find it taken.
    if (!entry || !store.claim(job.slug)) return { action: 'ignored' };

    const parsed = parseReportResult(structured);
    const reason = chatReason(job, parsed);
    if (reason !== null || !parsed.ok) {
      const lead = `Job ${job.slug} did not handle this automatic report: ${oneLine(reason)}`;
      return await sendToChat(`${lead}\n\n${entry.prompt}`, entry, deps);
    }

    const run = await runActions(parsed.value, entry, deps);
    const { applied, created } = run;
    if (run.failure) {
      return { ...(await sendToChat(failureText(job, run, entry.prompt), entry, deps)), applied, created };
    }
    store.markNoted(job.slug, parsed.value.summary);
    const error = await postEvent(parsed.value, created, entry, deps);
    return { action: 'noted', applied, created, ...(error ? { error } : {}) };
  } catch (err) {
    return { action: 'error', error: messageOf(err) };
  }
}

module.exports = { applyReportResult, sendToChat };
