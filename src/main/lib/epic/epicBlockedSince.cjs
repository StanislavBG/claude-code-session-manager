// @ts-check
'use strict';

/**
 * blockedSince(cwd, epicId) → ISO time the Epic's CURRENT contiguous run of
 * `epic.state_changed` → 'blocked' events began, or null (not blocked per the
 * log, no log, unreadable log, bad id). A blockedKind change inside the run
 * does not restart it. Never throws.
 */

const epicEventLog = require('./epicEventLog.cjs');

const KIND = 'epic.state_changed';
const PAGE = 1000;

/**
 * @param {string} cwd
 * @param {string} epicId
 * @returns {Promise<string|null>}
 */
async function blockedSince(cwd, epicId) {
  try {
    /** @type {Array<Record<string, unknown>>} */
    const all = [];
    let after = 0;
    for (;;) {
      const res = await epicEventLog.readEpicEvents(cwd, epicId, { kinds: [KIND], after, limit: PAGE });
      all.push(...res.events);
      if (!res.hasMore || res.cursor === after) break;
      after = res.cursor;
    }
    let i = all.length - 1;
    if (i < 0 || all[i].to !== 'blocked') return null;
    while (i > 0 && all[i - 1].to === 'blocked') i--;
    const t = all[i].time;
    return typeof t === 'string' && t ? t : null;
  } catch {
    return null;
  }
}

module.exports = { blockedSince };
