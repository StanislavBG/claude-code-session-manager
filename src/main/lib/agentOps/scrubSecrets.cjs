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

/** Key names whose VALUES config.view redacts in place (read_json data, read_text pairs). */
const REDACT_KEY_RE = /token|secret|password|api[_-]?key|accessToken|authorization/i;
const KEY_SRC = '[A-Za-z0-9_.-]*(?:token|secret|password|api[_-]?key|accesstoken|authorization)[A-Za-z0-9_.-]*';

/**
 * scrubText — redact secrets inside free text: "key": "value" JSON pairs and KEY=value lines
 * for credential-named keys, plus sk-ant-…, ghp_…, xox[bp]-…, Bearer … and PEM blocks.
 * @param {string} str @returns {string}
 */
function scrubText(str) {
  if (typeof str !== 'string') return str;
  return str
    .replace(/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/g, '[redacted]')
    .replace(new RegExp(`("${KEY_SRC}"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"`, 'gi'), '$1"[redacted]"')
    .replace(new RegExp(`(^|[\\s;,])(${KEY_SRC}\\s*=\\s*)("[^"\\n]*"|'[^'\\n]*'|[^\\s;,]*)`, 'gim'), '$1$2[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/=-]+/gi, 'Bearer [redacted]')
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/ghp_[A-Za-z0-9]+/g, '[redacted]')
    .replace(/xox[bp]-[A-Za-z0-9-]+/g, '[redacted]');
}

/** Deep copy replacing values under REDACT_KEY_RE keys with '[redacted]'. @param {any} v @returns {any} */
function redactValues(v) {
  if (Array.isArray(v)) return v.map(redactValues);
  if (v && typeof v === 'object') {
    /** @type {any} */
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = REDACT_KEY_RE.test(k) ? '[redacted]' : redactValues(x);
    return out;
  }
  return typeof v === 'string' ? scrubText(v) : v;
}

module.exports = { scrubSecrets, scrubText, redactValues, SECRET_KEY_RE, REDACT_KEY_RE };
