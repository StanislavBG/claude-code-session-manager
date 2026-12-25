'use strict';

/**
 * pagesChangedPush.cjs — asks an open Project Home of `cwd` to refresh when something it shows
 * changed without a library file changing: approval of a script's draft gave up
 * (scriptedApprovalRetry.cjs), or 'Scripts may run Demo Video' was switched (videoScriptSwitchIpc.cjs,
 * videoScriptSwitchRoute.cjs). Not awaited and never throws, so a failed send cannot break the caller.
 */

/**
 * @param {string} cwd
 * @param {(cwd: string) => unknown} [notify] test override; the default is projectPages.cjs notifyChanged
 *   (required lazily: it loads electron, and avoids a require cycle)
 */
function pushPagesChanged(cwd, notify) {
  try {
    const send = notify || require('../../projectPages.cjs').notifyChanged;
    Promise.resolve(send(cwd)).catch(() => {});
  } catch { /* best-effort: the page refreshes on its next push or visit */ }
}

module.exports = { pushPagesChanged };
