'use strict';
/**
 * Epic agent ops. Status never changes here directly: complete/approve/discard hand
 * off to the renderer (it owns those flows; channel 'promptSessions:agentRequest'),
 * reopen goes through epicReopen.cjs (epicTransitions.transitionEpic inside), and
 * comment/send_back/merge/worktree_set call the SAME main functions as their IPC.
 * One project only: cwd = args.cwd || ctx.cwd; no all-projects scan.
 * epic.complete replaces the retired POST /admin/epic/mark-completed route.
 * Test seam: ctx.deps.epicImpl overrides any function in defaultImpl().
 */
const { z } = require('zod');
const { defineOp } = require('../agentOps.cjs');
const { bareSlug } = require('../../prd/depSlugResolve.cjs');
const { computeEpicOutsideState } = require('../../epic/epicOutsideState.cjs');

const ID = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const CWD = z.string().min(1).max(4096);
const SCHEDULED_NOTE = 'runs after your turn ends; check epic status afterwards';
const AGENT_REQUEST_CHANNEL = 'promptSessions:agentRequest';

function defaultImpl() {
  const ps = () => require('../../../promptSessionsIpc.cjs');
  return {
    validatePath: (/** @type {string} */ p) => require('../../../config.cjs').validatePath(p),
    readActiveIndex: (/** @type {string} */ cwd) => require('../../epic/epicMint.cjs').readActiveIndex(cwd),
    readArchived: (/** @type {string} */ cwd, /** @type {string} */ id) => ps().readArchived(cwd, id),
    listArchived: (/** @type {string} */ cwd) => ps().listArchived(cwd),
    readSessionTranscript: (/** @type {string} */ cwd, /** @type {string} */ sid) => ps().readSessionTranscript(cwd, sid),
    reopenEpicWithReason: (/** @type {any} */ a) => require('../../epic/epicReopen.cjs').reopenEpicWithReason(a),
    recordOwnerComment: (/** @type {any} */ a) => require('../../epic/ownerComment.cjs').recordOwnerComment(a),
    sendBack: (/** @type {any} */ a) => require('../../epic/ownerComment.cjs').sendBackViaIpc(a),
    mergeToMain: (/** @type {string} */ cwd, /** @type {string} */ id, /** @type {string} */ branch, /** @type {string} */ dir, /** @type {any} */ carried, /** @type {{ keepCheckout?: boolean }} */ opts) =>
      require('../../epic/epicWorktreeMerge.cjs').mergeEpicToMainViaIpc(cwd, id, branch, dir, carried, opts),
    setWorktreeDisabled: (/** @type {string} */ cwd, /** @type {boolean} */ d) =>
      require('../../epic/epicWorktreeProjectConfig.cjs').setEpicWorktreeDisabledForProject(cwd, d),
    appendVerdict: (/** @type {string} */ cwd, /** @type {string} */ id, /** @type {string} */ text, /** @type {any} */ meta) =>
      require('../../../promptSessionEvents.cjs').appendResponseEventWithReason(cwd, id, text, meta),
    postSessionNote: (/** @type {any} */ a) => require('../../feedback-remote/needsYouStore.cjs').postSessionNote(a),
    clearSessionNotes: (/** @type {any} */ a) => require('../../feedback-remote/needsYouStore.cjs').clearSessionNotes(a),
  };
}

/** @param {any} ctx */
function impl(ctx) {
  return { ...defaultImpl(), ...((ctx && ctx.deps && ctx.deps.epicImpl) || {}) };
}

/** @param {string} code @param {string} [detail] */
function fail(code, detail) {
  return new Error(detail ? `${code}: ${detail}` : code);
}

/** @param {any} args @param {any} ctx @param {any} I */
function cwdOf(args, ctx, I) {
  const cwd = (args && args.cwd) || (ctx && ctx.cwd);
  if (!cwd) throw fail('cwd_required', 'pass args.cwd (the caller resolved to no project)');
  I.validatePath(cwd);
  return cwd;
}

/**
 * The Epic in cwd's active index, else its completed archive. Throws epic_not_found.
 * @returns {{ status: string|null, session: any, live: boolean, events: any[] }}
 */
function findEpic(/** @type {any} */ I, /** @type {string} */ cwd, /** @type {string} */ epicId) {
  /** @type {any} */
  let idx = null;
  try { idx = I.readActiveIndex(cwd); } catch { idx = null; }
  const sessions = (idx && idx.sessions) || {};
  const row = Object.prototype.hasOwnProperty.call(sessions, epicId) ? sessions[epicId] : null;
  if (row) return { status: row.status ?? null, session: row, live: true, events: (idx.events && idx.events[epicId]) || [] };
  /** @type {any} */
  let arch = null;
  try { arch = I.readArchived(cwd, epicId); } catch { arch = null; }
  if (arch && arch.exists && arch.data) {
    const session = arch.data.session || arch.data;
    return { status: arch.data.status || session.status || 'completed', session, live: false, events: arch.data.events || [] };
  }
  throw fail('epic_not_found', `${epicId} in ${cwd}`);
}

/** Hand a status flow to the renderer. @param {any} ctx @param {any} payload */
function handOff(ctx, payload) {
  const send = ctx && ctx.deps && ctx.deps.sendToRenderer;
  let alive = false;
  try { alive = typeof send === 'function' && send(AGENT_REQUEST_CHANNEL, payload) !== false; } catch { alive = false; }
  if (!alive) throw fail('app_window_unavailable');
  return { scheduled: true, note: SCHEDULED_NOTE };
}

const target = z.object({ epicId: ID, cwd: CWD.optional() }).strict();

/**
 * One target ({ epicId, cwd? }) or a list ({ epics: [target] }). One object schema, so
 * ops.list shows every field. A repeated id is refused whatever its cwd: the renderer
 * holds sessions by id alone, so an id can only ever mean one session.
 */
const targets = z.object({ epicId: ID.optional(), cwd: CWD.optional(), epics: z.array(target).min(1).max(20).optional() })
  .strict()
  .refine((a) => (a.epicId === undefined) !== (a.epics === undefined), { message: 'pass exactly one of epicId or epics' })
  .refine((a) => !(a.epics && a.cwd !== undefined), { message: 'with epics, give cwd inside each entry' })
  .refine((a) => !a.epics || new Set(a.epics.map((e) => e.epicId)).size === a.epics.length, { message: 'duplicate_epic: a session is listed twice', path: ['epics'] });

/** { step, why? } posts the calling session's note; { clear: true } takes it back. */
const needsYouArgs = z.object({
  step: z.string().min(1).max(200)
    .refine((s) => s.trim() !== '', { message: 'step must not be blank' })
    .refine((s) => !/[\r\n]/.test(s), { message: 'step must be one line' })
    .optional(),
  why: z.string().max(1000).optional(),
  clear: z.literal(true).optional(),
})
  .strict()
  .refine((a) => (a.step === undefined) !== (a.clear === undefined), { message: 'pass exactly one of step or clear' })
  .refine((a) => a.why === undefined || a.step !== undefined, { message: 'why goes only with step' });

const acceptRefutedArgs = z.object({
  epicId: ID.optional(),
  cwd: CWD.optional(),
  prd: ID,
  note: z.string().min(1).max(300)
    .refine((s) => s.trim() !== '', { message: 'note must not be blank' })
    .refine((s) => !/[\r\n]/.test(s), { message: 'note must be one line' }),
}).strict();

/**
 * Check every target, and only then hand all of them to the renderer (all or nothing).
 * @param {any} args @param {any} ctx @param {'approve'|'discard'} action
 * @param {(found: { status: string|null, live: boolean }, epicId: string) => void} check throws when the Epic may not take the action
 */
function handOffTargets(args, ctx, action, check) {
  const I = impl(ctx);
  const payloads = (args.epics || [args]).map((/** @type {any} */ t) => {
    let cwd;
    try { cwd = cwdOf(t, ctx, I); } catch (e) {
      // A path error does not say which entry it belongs to.
      if (args.epics && e instanceof Error) e.message = `${t.epicId}: ${e.message}`;
      throw e;
    }
    const found = findEpic(I, cwd, t.epicId);
    check(found, t.epicId);
    return { action, cwd, epicId: t.epicId, claudeSessionId: found.session.claudeSessionId || t.epicId };
  });
  for (const p of payloads) handOff(ctx, p);
  const result = { scheduled: true, note: SCHEDULED_NOTE };
  return args.epics ? { ...result, epics: payloads.map((/** @type {any} */ p) => ({ epicId: p.epicId, cwd: p.cwd })) } : result;
}

const ops = [
  defineOp({
    name: 'epic.complete',
    kind: 'set',
    humanQuote: false,
    summary: "Mark YOUR OWN active Epic completed (same as the human's Mark completed: merge, archive, close). Runs after your turn ends.",
    args: z.object({ epicId: ID.optional(), cwd: CWD.optional() }).strict(),
    run: (/** @type {any} */ args, /** @type {any} */ ctx) => {
      const I = impl(ctx);
      if (!ctx.epicId) throw fail('epic_not_found', 'the calling session is not an Epic session');
      if (args.epicId && args.epicId !== ctx.epicId) throw fail('not_own_epic', 'epic.complete closes only the calling Epic');
      const cwd = cwdOf(args, ctx, I);
      const { status } = findEpic(I, cwd, ctx.epicId);
      if (status === 'completed') throw fail('already_completed', ctx.epicId);
      if (status !== 'active') throw fail('not_active', `${ctx.epicId} is ${status}`);
      return handOff(ctx, { action: 'complete', cwd, epicId: ctx.epicId, claudeSessionId: ctx.originClaudeSessionId });
    },
  }),
  defineOp({
    name: 'epic.needs_you',
    kind: 'set',
    humanQuote: false,
    summary: "For a turn nobody watches: put one step only the owner can do on Home's Needs you list ({ step, why? }), or take it back ({ clear: true }). One note per session: a new one replaces it (the app's own notes about the session stay), and the owner's next chat message in this session or Done on Home clears it.",
    args: needsYouArgs,
    run: async (/** @type {any} */ args, /** @type {any} */ ctx) => {
      const I = impl(ctx);
      if (!ctx.epicId) throw fail('epic_not_found', 'the calling session is not an Epic session');
      const sessionId = ctx.originClaudeSessionId;
      const changed = () => { if (typeof ctx.deps?.onNeedsYouChanged === 'function') ctx.deps.onNeedsYouChanged(); };
      if (args.clear) {
        const cleared = await I.clearSessionNotes({ sessionId, from: 'session' });
        if (cleared > 0) changed();
        return { cleared };
      }
      const item = await I.postSessionNote({ cwd: cwdOf(args, ctx, I), epicId: ctx.epicId, sessionId, step: args.step, why: args.why });
      changed();
      return { title: item.title, createdAt: item.createdAt };
    },
  }),
  defineOp({
    name: 'epic.approve',
    kind: 'set',
    summary: "Approve proposed Epics (the owner's review voice): one target { epicId, cwd? } or a list { epics: [{ epicId, cwd? }] } of 1 to 20, all or nothing. One human answer covers one call. Runs after your turn ends.",
    args: targets,
    run: (/** @type {any} */ args, /** @type {any} */ ctx) => handOffTargets(args, ctx, 'approve', ({ status }, epicId) => {
      if (status !== 'proposed') throw fail('not_proposed', `${epicId} is ${status}`);
    }),
  }),
  defineOp({
    name: 'epic.discard',
    kind: 'set',
    summary: 'Discard Epics that are not completed (same as the human pressing Discard): one target { epicId, cwd? } or a list { epics: [{ epicId, cwd? }] } of 1 to 20, all or nothing. One human answer covers one call. Runs after your turn ends.',
    args: targets,
    run: (/** @type {any} */ args, /** @type {any} */ ctx) => handOffTargets(args, ctx, 'discard', ({ status, live }, epicId) => {
      if (!live || status === 'completed') throw fail('already_completed', epicId);
    }),
  }),
  defineOp({
    name: 'epic.reopen',
    kind: 'set',
    summary: 'Reopen a completed Epic in place (same id and session).',
    args: target,
    run: async (/** @type {any} */ args, /** @type {any} */ ctx) => {
      const I = impl(ctx);
      const cwd = cwdOf(args, ctx, I);
      findEpic(I, cwd, args.epicId);
      const r = await I.reopenEpicWithReason({ cwd, epicId: args.epicId, reason: 'Reopened by an agent.', by: 'user' });
      if (!r || !r.ok) throw fail((r && r.code) || 'reopen_failed', r && r.message);
      return { epicId: args.epicId, alreadyOpen: !!r.alreadyOpen, status: r.session && r.session.status };
    },
  }),
  defineOp({
    name: 'epic.comment',
    kind: 'set',
    summary: "Record the owner's comment on a proposed Epic.",
    args: z.object({ epicId: ID, cwd: CWD.optional(), comment: z.string().min(1).max(4000) }).strict(),
    run: async (/** @type {any} */ args, /** @type {any} */ ctx) => {
      const I = impl(ctx);
      const cwd = cwdOf(args, ctx, I);
      findEpic(I, cwd, args.epicId);
      const r = await I.recordOwnerComment({ cwd, epicId: args.epicId, comment: args.comment, mode: 'approve' });
      if (!r || !r.ok) throw fail('comment_failed', r && r.error);
      return { recorded: true };
    },
  }),
  defineOp({
    name: 'epic.accept_refuted',
    kind: 'set',
    summary: "Use when the owner said the result is fine as it is: records that decision on a PRD whose newest verdict is refuted, so it stops blocking its session (yours, or epicId; open or closed). prd is the PRD's slug, note is the owner's reason in one line. If the work needs a real repair, queue a fix PRD instead.",
    args: acceptRefutedArgs,
    run: async (/** @type {any} */ args, /** @type {any} */ ctx) => {
      const I = impl(ctx);
      const cwd = cwdOf(args, ctx, I);
      const epicId = args.epicId || ctx.epicId;
      if (!epicId) throw fail('epic_not_found', 'pass args.epicId (the calling session is not an Epic session)');
      const { session, events } = findEpic(I, cwd, epicId);
      const bare = bareSlug(args.prd);
      // The outside state's own list, so "newest verdict" means the same here as in what blocks.
      if (!computeEpicOutsideState({ session, events }).refuted.some((/** @type {any} */ p) => p.slug === bare)) {
        throw fail('not_refuted', `${bare} has no refuted verdict as its newest in ${epicId}`);
      }
      const { prdSlug } = events.findLast((e) => e && e.validation === 'refuted' && bareSlug(e.prdSlug) === bare);
      const note = args.note.trim();
      const r = await I.appendVerdict(cwd, epicId, `Validation VERIFIED: ${prdSlug} — accepted by the owner: ${note}`, {
        prdSlug,
        outcome: 'completed',
        validation: 'verified',
        validator: 'owner',
        reason: note,
        allowInactive: true,
        allowArchived: true,
      });
      if (!r || !r.ok) throw fail('accept_failed', r && r.reason);
      return { epicId, prd: prdSlug, accepted: true };
    },
  }),
  defineOp({
    name: 'epic.send_back',
    kind: 'set',
    summary: 'Send a proposed Epic back to the project that asked, with a comment.',
    args: z.object({ epicId: ID, cwd: CWD.optional(), comment: z.string().min(1).max(4000) }).strict(),
    run: async (/** @type {any} */ args, /** @type {any} */ ctx) => {
      const I = impl(ctx);
      const cwd = cwdOf(args, ctx, I);
      findEpic(I, cwd, args.epicId);
      const r = await I.sendBack({ cwd, epicId: args.epicId, comment: args.comment });
      if (!r || !r.ok) throw fail('send_back_failed', r && r.error);
      return r;
    },
  }),
  defineOp({
    name: 'epic.merge',
    kind: 'set',
    summary: "Merge an Epic's worktree branch into the project's main tree. An open session's checkout and branch are kept, so the chat can go on.",
    args: target,
    run: async (/** @type {any} */ args, /** @type {any} */ ctx) => {
      const I = impl(ctx);
      const cwd = cwdOf(args, ctx, I);
      const { session, status, live } = findEpic(I, cwd, args.epicId);
      const wt = session && session.worktree;
      if (!wt || !wt.branch || !wt.dir || wt.status !== 'active') throw fail('no_active_worktree', args.epicId);
      return I.mergeToMain(cwd, args.epicId, wt.branch, wt.dir, wt.carriedPaths, { keepCheckout: live && status !== 'completed' });
    },
  }),
  defineOp({
    name: 'epic.worktree_set',
    kind: 'set',
    humanQuote: false,
    summary: "Turn Epic worktree isolation off (disabled:true) or on for this project.",
    args: z.object({ disabled: z.boolean(), cwd: CWD.optional() }).strict(),
    run: (/** @type {any} */ args, /** @type {any} */ ctx) => {
      const I = impl(ctx);
      const cwd = cwdOf(args, ctx, I);
      return { disabled: I.setWorktreeDisabled(cwd, args.disabled) };
    },
  }),
  defineOp({
    name: 'epic.archived',
    kind: 'get',
    summary: "List this project's completed Epic ids, or read one archive with epicId.",
    args: z.object({ epicId: ID.optional(), cwd: CWD.optional() }).strict(),
    run: (/** @type {any} */ args, /** @type {any} */ ctx) => {
      const I = impl(ctx);
      const cwd = cwdOf(args, ctx, I);
      if (!args.epicId) return I.listArchived(cwd);
      const r = I.readArchived(cwd, args.epicId);
      if (!r || !r.exists) throw fail('epic_not_found', args.epicId);
      return r.data;
    },
  }),
  defineOp({
    name: 'epic.transcript',
    kind: 'get',
    summary: "Read an Epic's raw session transcript (JSONL text).",
    args: target,
    run: (/** @type {any} */ args, /** @type {any} */ ctx) => {
      const I = impl(ctx);
      const cwd = cwdOf(args, ctx, I);
      const { session } = findEpic(I, cwd, args.epicId);
      return I.readSessionTranscript(cwd, (session && session.claudeSessionId) || args.epicId);
    },
  }),
];

module.exports = ops;
module.exports.AGENT_REQUEST_CHANNEL = AGENT_REQUEST_CHANNEL;
