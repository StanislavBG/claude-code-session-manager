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

/** Object keys whose whole subtree config.view replaces with '[redacted]' (structural, any depth). */
const REDACT_KEY_RE = /^(env|headers|auth|credentials|secrets)$/i;
const KEY_SRC = '[A-Za-z0-9_.-]*(?:token|secret|password|api[_-]?key|accesstoken|authorization)[A-Za-z0-9_.-]*';
const SUFFIX_KEY_SRC = '[A-Za-z0-9_.-]*(?:_KEY|_SK|_TOKEN|_SECRET|PASSWORD|PASS)';

/**
 * scrubText — redact secrets inside free text: credential-named "key": "value" pairs, KEY=value and
 * KEY: value lines, URL userinfo, known token prefixes, Bearer values and PEM blocks.
 * @param {string} str @returns {string}
 */
function scrubText(str) {
  if (typeof str !== 'string') return str;
  return str
    .replace(/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/g, '[redacted]')
    .replace(new RegExp(`("${KEY_SRC}"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"`, 'gi'), '$1"[redacted]"')
    .replace(new RegExp(`(^|[\\s;,])(${KEY_SRC}\\s*[=:]\\s*)("[^"\\n]*"|'[^'\\n]*'|[^\\s;,]*)`, 'gim'), '$1$2[redacted]')
    .replace(new RegExp(`(^|[\\s;,"'])(${SUFFIX_KEY_SRC}"?\\s*[=:]\\s*)("[^"\\n]*"|'[^'\\n]*'|[^\\s;,]*)`, 'gim'), '$1$2[redacted]')
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]*:[^\s/@]*@/gi, '$1[redacted]@')
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/=-]+/gi, 'Bearer [redacted]')
    .replace(/(?:sk_live_|sk_test_|rk_live_|sk-proj-|sk-ant-|ghp_|gho_|github_pat_|xox[abprs]-)[A-Za-z0-9_-]*/g, '[redacted]')
    .replace(/AKIA[0-9A-Z]{16}/g, '[redacted]');
}

/** Deep copy: subtrees under REDACT_KEY_RE keys become '[redacted]' leaves; other strings go through scrubText. @param {any} v @returns {any} */
function redactValues(v) {
  if (Array.isArray(v)) return v.map(redactValues);
  if (v && typeof v === 'object') {
    /** @type {any} */
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = REDACT_KEY_RE.test(k) ? redactAll(x) : redactValues(x);
    return out;
  }
  return typeof v === 'string' ? scrubText(v) : v;
}

/** Every leaf value becomes '[redacted]' (keys kept). @param {any} v @returns {any} */
function redactAll(v) {
  if (Array.isArray(v)) return v.map(redactAll);
  if (v && typeof v === 'object') {
    /** @type {any} */
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = redactAll(x);
    return out;
  }
  return '[redacted]';
}

module.exports = { scrubSecrets, scrubText, redactValues, SECRET_KEY_RE, REDACT_KEY_RE };
