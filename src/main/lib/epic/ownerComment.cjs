'use strict';

/**
 * ownerComment.cjs — records a human owner's comment on an Epic's own event
 * chain (a 'response' event with notice 'owner-comment', verbatim text, and
 * `ownerComment: { mode, delivery? }`), so it persists in active-index.json
 * and shows in Discussion after a reload. allowInactive: a proposal is not
 * 'active' yet.
 *
 * IPC (desktop only):
 *   promptSessions:owner-comment — record only (mode 'approve').
 *   promptSessions:send-back     — crossProjectReply.sendBackProposal, then
 *                                  record (mode 'send-back') only on ok.
 */

const promptSessionEvents = require('../../promptSessionEvents.cjs');

const OWNER_COMMENT_MAX_CHARS = 4000;
const OWNER_COMMENT_MODES = ['approve', 'send-back'];

/** Readable sentence per failure reason (preload contract: { ok:false, error }). */
const REASON_TEXT = {
  'empty-comment': 'The comment is empty.',
  'comment-too-long': `The comment is longer than ${OWNER_COMMENT_MAX_CHARS} characters.`,
  'bad-mode': 'The comment mode is not recognized.',
  'missing-args': 'The project or session is missing.',
  'no-index': 'This project has no sessions index yet.',
  'no-session': 'This session could not be found.',
  'not-proposed': 'This session is no longer a proposal, so a comment cannot be recorded.',
  'not-active': 'This session is not open for comments.',
  'no-events': 'This session has no conversation to attach the comment to.',
};

/** @param {string | undefined} reason */
function toError(reason) {
  return (reason && REASON_TEXT[reason]) || `The comment could not be recorded (${reason || 'unknown error'}).`;
}

/** @param {string} reason */
const fail = (reason) => ({ ok: false, error: toError(reason) });

/**
 * @param {{ cwd: string, epicId: string, comment: string, mode: string, delivery?: string }} args
 * @param {{ readActiveIndex?: (cwd: string) => { sessions: Record<string, any> } }} [deps]
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
async function recordOwnerComment({ cwd, epicId, comment, mode, delivery } = /** @type {any} */ ({}), deps = {}) {
  const text = typeof comment === 'string' ? comment.trim() : '';
  if (!text) return fail('empty-comment');
  if (text.length > OWNER_COMMENT_MAX_CHARS) return fail('comment-too-long');
  if (!OWNER_COMMENT_MODES.includes(mode)) return fail('bad-mode');
  if (!cwd || !epicId) return fail('missing-args');
  const readIndex = deps.readActiveIndex || require('./epicMint.cjs').readActiveIndex;
  /** @type {any} */
  let session = null;
  try { session = readIndex(cwd).sessions[epicId] || null; } catch { session = null; }
  if (!session) return fail('no-session');
  if (session.status !== 'proposed') return fail('not-proposed');
  /** @type {{ mode: string, delivery?: string }} */
  const ownerComment = { mode };
  if (typeof delivery === 'string' && delivery) ownerComment.delivery = delivery;
  const res = await promptSessionEvents.appendResponseEventWithReason(cwd, epicId, text, {
    notice: 'owner-comment',
    allowInactive: true,
    ownerComment,
  });
  return res && res.ok ? { ok: true } : fail(res && res.reason);
}

/**
 * sendBackViaIpc({ cwd, epicId, comment }, deps?) → result
 * deps.sendBackProposal / deps.recordOwnerComment swap the collaborators (tests).
 * @param {{ cwd: string, epicId: string, comment: string }} args
 * @param {{ sendBackProposal?: Function, recordOwnerComment?: Function }} [deps]
 */
async function sendBackViaIpc({ cwd, epicId, comment }, deps = {}) {
  const send = deps.sendBackProposal || require('../feedback-remote/crossProjectReply.cjs').sendBackProposal;
  const record = deps.recordOwnerComment || recordOwnerComment;
  const result = await send({ cwd, epicId, comment });
  if (!result || !result.ok) {
    return { ok: false, status: result && result.status, error: (result && result.error) || 'send-back failed' };
  }
  const raw = await record({ cwd, epicId, comment, mode: 'send-back', delivery: result.delivery });
  const recorded = raw && raw.ok
    ? { ok: true }
    : { ok: false, error: (raw && typeof raw.error === 'string' && raw.error) || toError(raw && raw.reason) };
  return { ...result, recorded };
}

/** @param {{ sendBackProposal?: Function }} [deps] */
function registerOwnerCommentHandlers(deps = {}) {
  const { ipcMain } = require('electron');
  const { schemas: s, validated: v } = require('../../ipcSchemas.cjs');
  ipcMain.handle(
    'promptSessions:owner-comment',
    v(s.promptSessionsOwnerComment, ({ cwd, epicId, comment, mode }) => recordOwnerComment({ cwd, epicId, comment, mode })),
  );
  ipcMain.handle(
    'promptSessions:send-back',
    v(s.promptSessionsSendBack, ({ cwd, epicId, comment }) => sendBackViaIpc({ cwd, epicId, comment }, deps)),
  );
}

module.exports = {
  recordOwnerComment,
  sendBackViaIpc,
  registerOwnerCommentHandlers,
  OWNER_COMMENT_MAX_CHARS,
  OWNER_COMMENT_MODES,
  toError,
};
