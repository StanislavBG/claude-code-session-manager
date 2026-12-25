'use strict';
/**
 * Media + feedback agent ops — each op calls the SAME function its IPC handler calls:
 * project-videos:* (videoReviewIpc / videoStyles), videos:script-switch-get
 * (videoScriptPress), voices:* (voicesIpc), siteFeedback:* (siteFeedbackService) and
 * customerFeedback:* (customerFeedbackClient / customerFeedbackInbox). Args reuse the
 * ipcSchemas.cjs schemas, made .strict().
 *
 * Not here on purpose: the script-switch SET (the MCP tool video_script_switch_set keeps
 * its own human-quote rule), and every feedback channel an existing customer_feedback_* /
 * feedback_widget_* tool already covers. Every result passes redactSecrets, so no owner
 * token, device token or box key leaves through an op.
 * Test seam: ctx.deps.mediaImpl overrides any function in defaultImpl().
 */
const { z } = require('zod');
const { defineOp } = require('../agentOps.cjs');
const { schemas: s } = require('../../../ipcSchemas.cjs');
const { redactSecrets } = require('../../feedback-remote/siteFeedbackIpc.cjs');

const validatePath = (/** @type {string} */ cwd) => require('../../../config.cjs').validatePath(cwd);

function videoDeps() {
  const d = require('../../project-pages/videoReviewIpc.cjs').getRegisteredDeps();
  if (!d) throw new Error('video review IPC is not registered');
  return d;
}
const vr = () => require('../../project-pages/videoReviewIpc.cjs');
const voices = () => require('../../project-pages/voicesIpc.cjs');
const voiceDeps = () => ({ schemas: s, validatePath });
const site = () => require('../../feedback-remote/siteFeedbackService.cjs');
const client = () => require('../../feedback-remote/customerFeedbackIpc.cjs').getClient();
const inbox = () => require('../../feedback-remote/customerFeedbackInbox.cjs');

function defaultImpl() {
  return {
    videoReviews: (/** @type {any} */ a) => { const d = videoDeps(); return vr().listReviews(d, d.validatePath(a.cwd)); },
    videoDecide: (/** @type {any} */ a) => { const d = videoDeps(); return vr().decide(d, { ...a, cwd: d.validatePath(a.cwd) }); },
    videoRetry: (/** @type {any} */ a) => { const d = videoDeps(); return vr().retry(d, { cwd: d.validatePath(a.cwd), entryId: a.entryId }); },
    videoRebuild: (/** @type {any} */ a) => { const d = videoDeps(); return vr().rebuildWithScript(d, { ...a, cwd: d.validatePath(a.cwd) }); },
    stylesList: (/** @type {any} */ a) => require('../../project-pages/videoStyles.cjs').listStyles(validatePath(a.cwd)),
    stylesSave: (/** @type {any} */ a) => require('../../project-pages/videoStyles.cjs').saveStyle(validatePath(a.cwd),
      { name: a.name, base: a.base, referenceEntryId: a.referenceEntryId }),
    stylesDelete: (/** @type {any} */ a) => require('../../project-pages/videoStyles.cjs').deleteStyle(validatePath(a.cwd), a.id),
    scriptSwitch: (/** @type {any} */ a) => {
      const e = require('../../project-pages/videoScriptPress.cjs').getVideoScriptSwitch(validatePath(a.cwd));
      if (!e) throw new Error('invalid cwd');
      return { enabled: e.enabled, changedAt: e.changedAt, by: e.by };
    },
    voiceApprove: (/** @type {any} */ a) => voices().approve(voiceDeps(), voices().projectRootOf(voiceDeps(), a.cwd), a.voiceId),
    voiceUnapprove: (/** @type {any} */ a) => voices().unapprove(voiceDeps(), voices().projectRootOf(voiceDeps(), a.cwd), a.voiceId),
    voiceDelete: (/** @type {any} */ a) => voices().deleteVoice(voiceDeps(), voices().projectRootOf(voiceDeps(), a.cwd), a.voiceId),
    siteDrainNow: () => site().drainNow(),
    siteLinkEpic: (/** @type {any} */ a) => site().linkEpic(a),
    siteRemove: (/** @type {any} */ a) => site().removeItem(a),
    customerLinkEpic: (/** @type {any} */ a) => inbox().linkEpic(a.id, a.epicId),
    customerPull: () => inbox().pull(),
    customerMarkSeen: (/** @type {any} */ a) => client().markSeen(a.ids),
    customerRefreshStatus: () => client().refreshStatuses(),
  };
}

/** @param {any} ctx */
function impl(ctx) {
  return { ...defaultImpl(), ...((ctx && ctx.deps && ctx.deps.mediaImpl) || {}) };
}

/** @param {string} fn */
const via = (fn) => async (/** @type {any} */ args, /** @type {any} */ ctx) => redactSecrets(await /** @type {any} */ (impl(ctx))[fn](args));

const empty = z.object({}).strict();
const linkEpic = z.union([
  /** @type {any} */ (s.siteFeedbackInboxLinkEpic).extend({ source: z.literal('site') }).strict(),
  /** @type {any} */ (s.customerFeedbackInboxLinkEpic).extend({ source: z.literal('customer') }).strict(),
]);

/** [name, kind, fn, schema, summary, humanQuote?] */
/** @type {Array<[string, 'get'|'set', string, any, string, boolean?]>} */
const SPECS = [
  ['video.reviews', 'get', 'videoReviews', s.projectVideosReviewList, 'List Project Video review entries with job state + canRetry.'],
  ['video.styles', 'get', 'stylesList', s.projectVideosStylesList, 'List saved video styles for a project.'],
  ['video.script_switch', 'get', 'scriptSwitch', s.videosScriptSwitchGet, "Read 'Scripts may run Demo Video' (set it with the video_script_switch_set tool)."],
  ['video.review_decide', 'set', 'videoDecide', s.projectVideosReviewDecide, 'Approve, ask for changes on, or cancel a video review entry. Cancel starts no job, deletes nothing and needs no human quote.', false],
  ['video.review_retry', 'set', 'videoRetry', s.projectVideosReviewRetry, 'Retry an approved entry whose final run failed.', false],
  ['video.styles_save', 'set', 'stylesSave', s.projectVideosStylesSave, 'Save a video style from a reference entry.', false],
  ['voice.approve', 'set', 'voiceApprove', s.voicesApprove, 'Approve a library voice for this project.', false],
  ['voice.unapprove', 'set', 'voiceUnapprove', s.voicesUnapprove, 'Unapprove a library voice for this project.', false],
  ['feedback.drain_now', 'set', 'siteDrainNow', empty, 'Drain the website-feedback relay into the local inbox now.', false],
  ['feedback.link_epic', 'set', '', linkEpic, "Link a feedback item to an Epic (source 'site': cwd+hostId; 'customer': id).", false],
  ['feedback.pull', 'set', 'customerPull', empty, 'Pull the owner customer-feedback inbox from the host.', false],
  ['feedback.mark_seen', 'set', 'customerMarkSeen', /** @type {any} */ (s.customerFeedbackMarkSeen).strict(), 'Mark own submitted feedback replies seen.', false],
  ['feedback.refresh_status', 'set', 'customerRefreshStatus', empty, 'Refresh statuses of own submitted feedback.', false],
  ['video.rebuild', 'set', 'videoRebuild', s.projectVideosRebuildWithScript, "Rebuild a video with an edited script (needs the human's quote)."],
  ['video.styles_delete', 'set', 'stylesDelete', s.projectVideosStylesDelete, "Delete a saved video style (needs the human's quote)."],
  ['voice.delete', 'set', 'voiceDelete', s.voicesDelete, "Delete a library voice (needs the human's quote)."],
  ['feedback.remove', 'set', 'siteRemove', s.siteFeedbackInboxGet, "Remove a website-feedback inbox item (needs the human's quote)."],
];

const linkRun = async (/** @type {any} */ a, /** @type {any} */ ctx) => {
  const { source, ...rest } = a;
  return via(source === 'site' ? 'siteLinkEpic' : 'customerLinkEpic')(rest, ctx);
};

const ops = SPECS.map(([name, kind, fn, args, summary, humanQuote]) => defineOp({
  name, kind, summary, args, run: fn ? via(fn) : linkRun, ...(humanQuote === false ? { humanQuote: false } : {}),
}));

module.exports = ops;
