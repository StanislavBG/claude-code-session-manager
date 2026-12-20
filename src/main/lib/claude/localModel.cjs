'use strict';
/**
 * Local model ids (`ollama:<tag>`) → how Claude Code must be launched for them.
 * Ollama 0.14+ serves the Anthropic Messages API at its root URL. A fixed,
 * non-secret placeholder token is sent so the user's real Claude credential
 * never reaches the local server. Pure; must not require cleanEnv.cjs (it
 * requires this module).
 */

const LOCAL_PROVIDERS = Object.freeze({
  ollama: Object.freeze({ label: 'Ollama', defaultBaseUrl: 'http://127.0.0.1:11434', baseUrlEnv: 'SM_OLLAMA_BASE_URL' }),
});

const LOCAL_AUTH_PLACEHOLDER = 'sm-local-model';

const TAG_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*(:[A-Za-z0-9._-]+)?$/;
const MAX_TAG = 128;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

/** True when `url` is an http(s) URL whose host is loopback. */
function isLoopbackUrl(url) {
  if (typeof url !== 'string' || !url) return false;
  let u;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const host = u.hostname.replace(/^\[(.*)\]$/, '$1');
  return LOOPBACK_HOSTS.has(host);
}

/**
 * @param {unknown} model
 * @param {Record<string, string|undefined>} [env]
 * @returns {{ provider: string, tag: string, baseUrl: string } | null}
 */
function parseLocalModel(model, env = process.env) {
  if (typeof model !== 'string') return null;
  const i = model.indexOf(':');
  if (i <= 0) return null;
  const provider = model.slice(0, i);
  const tag = model.slice(i + 1);
  if (!Object.prototype.hasOwnProperty.call(LOCAL_PROVIDERS, provider)) return null;
  if (!tag || tag.length > MAX_TAG || !TAG_RE.test(tag)) return null;
  const p = LOCAL_PROVIDERS[/** @type {'ollama'} */ (provider)];
  const override = env && env[p.baseUrlEnv];
  const baseUrl = isLoopbackUrl(override) ? /** @type {string} */ (override) : p.defaultBaseUrl;
  return { provider, tag, baseUrl };
}

/** @param {unknown} model */
function isLocalModel(model) {
  return parseLocalModel(model, {}) !== null;
}

/**
 * @param {unknown} model
 * @param {Record<string, string|undefined>} [env]
 */
function localLaunch(model, env = process.env) {
  const parsed = parseLocalModel(model, env);
  if (!parsed) return null;
  return {
    modelArg: parsed.tag,
    env: { ANTHROPIC_BASE_URL: parsed.baseUrl, ANTHROPIC_AUTH_TOKEN: LOCAL_AUTH_PLACEHOLDER, ANTHROPIC_API_KEY: '' },
  };
}

module.exports = { LOCAL_PROVIDERS, LOCAL_AUTH_PLACEHOLDER, parseLocalModel, isLocalModel, isLoopbackUrl, localLaunch };
