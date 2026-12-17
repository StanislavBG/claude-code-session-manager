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
const REDACT_KEY_RE = /^(env|environment|headers|auth|credentials|secrets)$/i;
const KEY_SRC = '[A-Za-z0-9_.-]*(?:token|secret|password|api[_-]?key|accesstoken|authorization)[A-Za-z0-9_.-]*';
const SUFFIX_KEY_SRC = '[A-Za-z0-9_.-]*(?:_KEY|_SK|_TOKEN|_SECRET|PASSWORD|PASS|PWD|PASSWD|PRIVATEKEY|SSHKEY|APIKEY)';

/** Credential words that must be a WHOLE segment of a key name (author/monkey/passage never match). */
const SECRET_SEGMENTS = new Set(['PWD', 'PASSWD', 'PASSWORD', 'PASS', 'SECRET', 'TOKEN', 'KEY', 'APIKEY', 'AUTH', 'AUTHORIZATION']);

/** True when a key name, split on _ - . and case boundaries, has a credential segment. @param {string} key */
function isSecretKeyName(key) {
  return key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').split(/[_.-]+/).some((seg) => SECRET_SEGMENTS.has(seg.toUpperCase()));
}

/**
 * scrubText — redact secrets inside free text: credential-named "key": "value" pairs, KEY=value and
 * KEY: value lines, URL userinfo, known token prefixes, Bearer values and PEM blocks.
 * @param {string} str @returns {string}
 */
function scrubText(str) {
  if (typeof str !== 'string') return str;
  return str
    .replace(/\b(Authorization\s*[:=]\s*)[A-Za-z0-9_-]+\s+[^\s"',;]+/gi, '$1[redacted]')
    .replace(/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/g, '[redacted]')
    .replace(new RegExp(`("${KEY_SRC}"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"`, 'gi'), '$1"[redacted]"')
    .replace(new RegExp(`(^|[\\s;,])(${KEY_SRC}\\s*[=:]\\s*)("[^"\\n]*"|'[^'\\n]*'|[^\\s;,]*)`, 'gim'), '$1$2[redacted]')
    .replace(new RegExp(`(^|[\\s;,"'])(${SUFFIX_KEY_SRC}"?\\s*[=:]\\s*)("[^"\\n]*"|'[^'\\n]*'|[^\\s;,]*)`, 'gim'), '$1$2[redacted]')
    .replace(/(^|[\s;,"'])([A-Za-z0-9_.-]+)("?\s*[=:]\s*)("[^"\n]*"|'[^'\n]*'|[^\s;,]*)/gm, (m, pre, key, sep) => (isSecretKeyName(key) ? `${pre}${key}${sep}[redacted]` : m))
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#]*@(?=[^\s@/?#]*(?:[\s/?#]|$))/gi, '$1[redacted]@')
    .replace(/([?&](?:key|token|api_key|apikey|access_token|secret|sig|password)=)[^&#\s"']*/gi, '$1[redacted]')
    .replace(/((?:^|[\s"'])(?:--api-key|--token|--password|--secret)(?:=|\s+))("[^"]*"|'[^']*'|[^\s"']+)/g, '$1[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/=-]+/gi, 'Bearer [redacted]')
    .replace(/\bsk-[A-Za-z0-9]{20,}/g, '[redacted]')
    .replace(/(?:glpat-|xoxe-|npm_)[A-Za-z0-9_.-]+/g, '[redacted]')
    .replace(/(?:sk_live_|sk_test_|rk_live_|sk-proj-|sk-ant-|ghp_|gho_|github_pat_|xox[abprs]-)[A-Za-z0-9_-]*/g, '[redacted]')
    .replace(/AKIA[0-9A-Z]{16}/g, '[redacted]');
}

/** Values that follow a secret flag inside an args array. */
const SECRET_FLAG_RE = /^(--api-key|--token|--password|--secret)$/;

/** Deep copy: every string through scrubText; inside arrays, the item after a secret flag becomes '[redacted]'. @param {any} v @returns {any} */
function scrubDeep(v) {
  if (Array.isArray(v)) return v.map((x, i) => (i > 0 && typeof v[i - 1] === 'string' && SECRET_FLAG_RE.test(v[i - 1]) ? '[redacted]' : scrubDeep(x)));
  if (v && typeof v === 'object') {
    /** @type {any} */
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = scrubDeep(x);
    return out;
  }
  return typeof v === 'string' ? scrubText(v) : v;
}

/** Deep copy: subtrees under REDACT_KEY_RE keys become '[redacted]' leaves; other strings go through scrubText. @param {any} v @returns {any} */
function redactValues(v) {
  if (Array.isArray(v)) return v.map(redactValues);
  if (v && typeof v === 'object') {
    /** @type {any} */
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = REDACT_KEY_RE.test(k) ? redactAll(x) : k === 'args' && Array.isArray(x) ? scrubDeep(x) : redactValues(x);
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

module.exports = { scrubSecrets, scrubText, isSecretKeyName, scrubDeep, redactValues, SECRET_KEY_RE, REDACT_KEY_RE };
