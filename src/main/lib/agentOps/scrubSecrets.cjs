'use strict';
/**
 * scrubSecrets — deep copy of a value without any object key that names a credential
 * (tokens, secrets, passwords, cookies, API keys, private keys, pairing codes).
 * Shared by every agent op that returns app state (ops/insights.cjs, ops/views.cjs).
 */
const SECRET_KEY_RE = /token|secret|password|passphrase|credential|cookie|authorization|api[_-]?key|private[_-]?key|jwk|pairing[_-]?code|pair[_-]?code|otp/i;

/** @param {any} v @returns {any} */
function scrubSecrets(v) {
  if (Array.isArray(v)) return v.map(scrubSecrets);
  if (v && typeof v === 'object') {
    /** @type {any} */
    const out = {};
    for (const [k, x] of Object.entries(v)) if (!SECRET_KEY_RE.test(k)) out[k] = scrubSecrets(x);
    return out;
  }
  return v;
}

module.exports = { scrubSecrets, SECRET_KEY_RE };
