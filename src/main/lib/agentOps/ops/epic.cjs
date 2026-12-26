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
    reopenEpic: (/** @type {any} */ a) => require('../../epic/epicReopen.cjs').reopenEpic(a),
    recordOwnerComment: (/** @type {any} */ a) => require('../../epic/ownerComment.cjs').recordOwnerComment(a),
    sendBack: (/** @type {any} */ a) => require('../../epic/ownerComment.cjs').sendBackViaIpc(a),
    mergeToMain: (/** @type {string} */ cwd, /** @type {string} */ id, /** @type {string} */ branch, /** @type {string} */ dir, /** @type {any} */ carried, /** @type {{ keepCheckout?: boolean }} */ opts) =>
      require('../../epic/epicWorktreeMerge.cjs').mergeEpicToMainViaIpc(cwd, id, branch, dir, carried, opts),
    setWorktreeDisabled: (/** @type {string} */ cwd, /** @type {boolean} */ d) =>
      require('../../epic/epicWorktreeProjectConfig.cjs').setEpicWorktreeDisabledForProject(cwd, d),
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
 * @returns {{ status: string|null, session: any, live: boolean }}
 */
function findEpic(/** @type {any} */ I, /** @type {string} */ cwd, /** @type {string} */ epicId) {
  /** @type {any} */
  let idx = null;
  try { idx = I.readActiveIndex(cwd); } catch { idx = null; }
  const sessions = (idx && idx.sessions) || {};
  const row = Object.prototype.hasOwnProperty.call(sessions, epicId) ? sessions[epicId] : null;
  if (row) return { status: row.status ?? null, session: row, live: true };
  /** @type {any} */
  let arch = null;
  try { arch = I.readArchived(cwd, epicId); } catch { arch = null; }
  if (arch && arch.exists && arch.data) {
    const session = arch.data.session || arch.data;
    return { status: arch.data.status || session.status || 'completed', session, live: false };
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
    name: 'epic.approve',
    kind: 'set',
    summary: "Approve a proposed Epic (the owner's review voice). Runs after your turn ends.",
    args: target,
    run: (/** @type {any} */ args, /** @type {any} */ ctx) => {
      const I = impl(ctx);
      const cwd = cwdOf(args, ctx, I);
      const { status, session } = findEpic(I, cwd, args.epicId);
      if (status !== 'proposed') throw fail('not_proposed', `${args.epicId} is ${status}`);
      return handOff(ctx, { action: 'approve', cwd, epicId: args.epicId, claudeSessionId: session.claudeSessionId || args.epicId });
    },
  }),
  defineOp({
    name: 'epic.discard',
    kind: 'set',
    summary: 'Discard an Epic that is not completed (same as the human pressing Discard). Runs after your turn ends.',
    args: target,
    run: (/** @type {any} */ args, /** @type {any} */ ctx) => {
      const I = impl(ctx);
      const cwd = cwdOf(args, ctx, I);
      const { status, session, live } = findEpic(I, cwd, args.epicId);
      if (!live || status === 'completed') throw fail('already_completed', args.epicId);
      return handOff(ctx, { action: 'discard', cwd, epicId: args.epicId, claudeSessionId: session.claudeSessionId || args.epicId });
    },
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
      const r = await I.reopenEpic({ cwd, epicId: args.epicId });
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
