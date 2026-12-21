'use strict';
// Short plain-language summary of an agent-op result for the Ambient Agent to speak.

const MAX = 300;
const SECRET_SEGMENTS = new Set(['token', 'secret', 'password', 'auth', 'apikey', 'key']);

/** True when a camelCase/snake/kebab segment of k is a secret word (apiKey yes, keyboard no). */
function isSecretKey(k) {
  const segs = String(k).replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').split(/[\s_\-.]+/).map((x) => x.toLowerCase()).filter(Boolean);
  return segs.some((x) => SECRET_SEGMENTS.has(x)) || SECRET_SEGMENTS.has(String(k).toLowerCase().replace(/[_\-.]/g, ''));
}

function cap(s) {
  const t = String(s).replace(/\s+/g, ' ').trim();
  return t.length > MAX ? t.slice(0, MAX - 1) + '…' : t;
}

function desktopStatusSay(r) {
  const ready = r.enabled === true && r.installed !== false && !r.reason;
  let s;
  if (ready && r.driveRefusal === 'remote-input-unavailable') {
    let why;
    try { why = require('../desktop/desktopContract.cjs').refusalText(r.driveRefusal); } catch { why = 'desktop control cannot click or type here.'; }
    why = String(why).trim();
    s = `Desktop control is on, but it cannot click or type here: ${why.charAt(0).toLowerCase()}${why.slice(1)}`;
  } else if (ready) s = 'Desktop control is on and ready.';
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
      if (isSecretKey(k)) continue;
      if (Array.isArray(v)) parts.push(`${k}: ${v.length} items`);
      else if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) parts.push(`${k}: ${v}`);
    }
    return parts.length ? cap(parts.join(', ')) : 'Done.';
  } catch {
    return 'Done.';
  }
}

module.exports = { summarizeOpResult };
