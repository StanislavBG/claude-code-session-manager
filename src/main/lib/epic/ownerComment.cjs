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

/**
 * @param {{ cwd: string, epicId: string, comment: string, mode: string, delivery?: string }} args
 * @returns {Promise<{ ok: boolean, reason?: string }>}
 */
async function recordOwnerComment({ cwd, epicId, comment, mode, delivery } = /** @type {any} */ ({})) {
  const text = typeof comment === 'string' ? comment.trim() : '';
  if (!text) return { ok: false, reason: 'empty-comment' };
  if (text.length > OWNER_COMMENT_MAX_CHARS) return { ok: false, reason: 'comment-too-long' };
  if (!OWNER_COMMENT_MODES.includes(mode)) return { ok: false, reason: 'bad-mode' };
  /** @type {{ mode: string, delivery?: string }} */
  const ownerComment = { mode };
  if (typeof delivery === 'string' && delivery) ownerComment.delivery = delivery;
  return promptSessionEvents.appendResponseEventWithReason(cwd, epicId, text, {
    notice: 'owner-comment',
    allowInactive: true,
    ownerComment,
  });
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
  const recorded = await record({ cwd, epicId, comment, mode: 'send-back', delivery: result.delivery });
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
};
