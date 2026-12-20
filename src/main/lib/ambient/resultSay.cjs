'use strict';
// Short plain-language summary of an agent-op result for the Ambient Agent to speak.

const MAX = 300;
const SECRET = /token|secret|key|password|auth/i;

function cap(s) {
  const t = String(s).replace(/\s+/g, ' ').trim();
  return t.length > MAX ? t.slice(0, MAX - 1) + '…' : t;
}

function desktopStatusSay(r) {
  const ready = r.enabled === true && r.installed !== false && !r.reason;
  let s;
  if (ready) s = 'Desktop control is on and ready.';
  else if (r.enabled !== true && !r.reason) s = 'Desktop control is off.';
  else {
    let why;
    try { why = require('../desktop/desktopContract.cjs').refusalText(r.reason || 'not-installed'); } catch { why = 'it is not available'; }
    s = `Desktop control is not ready: ${String(why).replace(/[.\s]+$/, '')}.`;
  }
  if (r.taskRunning) s += ' A task is running.';
  return s;
}

/** @param {string} opName @param {any} result @returns {string} */
function summarizeOpResult(opName, result) {
  try {
    if (!result || typeof result !== 'object' || Array.isArray(result)) return 'Done.';
    if (opName === 'desktop.status') return cap(desktopStatusSay(result));
    for (const k of ['say', 'summary', 'message']) {
      if (typeof result[k] === 'string' && result[k].trim()) return cap(result[k]);
    }
    const parts = [];
    for (const [k, v] of Object.entries(result)) {
      if (parts.length >= 5) break;
      if (SECRET.test(k)) continue;
      if (Array.isArray(v)) parts.push(`${k}: ${v.length} items`);
      else if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) parts.push(`${k}: ${v}`);
    }
    return parts.length ? cap(parts.join(', ')) : 'Done.';
  } catch {
    return 'Done.';
  }
}

module.exports = { summarizeOpResult };
