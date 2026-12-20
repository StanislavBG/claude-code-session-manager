'use strict';
/**
 * Bounded, never-throwing probe of the local Ollama server: which models exist and
 * whether each can drive Claude Code (tool calling, enough context). Read-only HTTP,
 * loopback only (the base URL comes from localModel.cjs, which refuses non-loopback).
 */

const { parseLocalModel } = require('./localModel.cjs');

const MAX_MODELS = 50;
const SHOW_CONCURRENCY = 8;
const DEFAULT_REQUEST_TIMEOUT_MS = 2000;
const DEFAULT_DEADLINE_MS = 5000;
const CACHE_TTL_MS = 30000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MIN_CONTEXT = 32768;
const CONTEXT_HINT = 'Set OLLAMA_CONTEXT_LENGTH=32768 (or more) and restart Ollama — Claude Code needs a large context.';

/** @type {Map<string, { at: number, value: any }>} */
const cache = new Map();

/** One request, bounded by `ms`; resolves parsed JSON or null. Never rejects. */
async function getJson(fetchImpl, url, init, ms) {
  if (!(ms > 0)) return null;
  const ac = new AbortController();
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => { ac.abort(); resolve(null); }, ms);
  });
  try {
    const run = (async () => {
      const res = await fetchImpl(url, { ...init, signal: ac.signal });
      if (!res || !res.ok) return null;
      // Bounded read. Accepted: an oversized/invalid /api/tags reads as unreachable; an
      // oversized /api/show leaves that model's tools/contextLength null (show bodies are
      // small — Ollama omits tokenizer arrays unless verbose).
      const len = Number(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : NaN);
      if (Number.isFinite(len) && len > MAX_BODY_BYTES) return null;
      let text;
      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const chunks = [];
        let total = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > MAX_BODY_BYTES) {
            try { await reader.cancel(); } catch { /* ignore */ }
            return null;
          }
          chunks.push(value);
        }
        text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
      } else {
        text = await res.text();
        if (typeof text !== 'string' || text.length > MAX_BODY_BYTES) return null;
      }
      try { return JSON.parse(text); } catch { return null; }
    })();
    run.catch(() => {});
    return await Promise.race([run, timeout]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * @param {{ fetchImpl?: Function, env?: Record<string, string|undefined>, timeoutMs?: number, deadlineMs?: number, refresh?: boolean }} [opts]
 */
async function listLocalModels(opts = {}) {
  const env = opts.env || process.env;
  let baseUrl = 'http://127.0.0.1:11434';
  try {
    const parsed = parseLocalModel('ollama:probe', env);
    if (parsed) baseUrl = parsed.baseUrl;
  } catch { /* keep default */ }
  baseUrl = baseUrl.replace(/\/+$/, '');
  const unreachable = { reachable: false, version: null, baseUrl, models: [], contextHint: null };
  try {
    if (!opts.refresh) {
      const hit = cache.get(baseUrl);
      if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
    }
    const fetchImpl = opts.fetchImpl || globalThis.fetch;
    if (typeof fetchImpl !== 'function') return unreachable;
    const perReq = opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_REQUEST_TIMEOUT_MS;
    const deadline = Date.now() + (opts.deadlineMs > 0 ? opts.deadlineMs : DEFAULT_DEADLINE_MS);
    const budget = () => Math.min(perReq, deadline - Date.now());

    const [ver, tags, ps] = await Promise.all([
      getJson(fetchImpl, baseUrl + '/api/version', { method: 'GET' }, budget()),
      getJson(fetchImpl, baseUrl + '/api/tags', { method: 'GET' }, budget()),
      getJson(fetchImpl, baseUrl + '/api/ps', { method: 'GET' }, budget()),
    ]);
    if (!tags || !Array.isArray(tags.models)) return unreachable;

    const loaded = new Map();
    if (ps && Array.isArray(ps.models)) {
      for (const m of ps.models) {
        const ctx = num(m && m.context_length);
        if (ctx === null) continue;
        for (const k of [m.name, m.model]) if (typeof k === 'string') loaded.set(k, ctx);
      }
    }

    const models = [];
    for (const m of tags.models.slice(0, MAX_MODELS)) {
      const tag = m && (m.name || m.model);
      if (typeof tag !== 'string' || !tag) continue;
      models.push({
        tag, id: 'ollama:' + tag, sizeBytes: num(m.size), tools: null, contextLength: null,
        loadedContext: loaded.has(tag) ? loaded.get(tag) : null,
      });
    }

    let next = 0;
    const worker = async () => {
      while (next < models.length) {
        const m = models[next++];
        const show = await getJson(fetchImpl, baseUrl + '/api/show', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: m.tag }),
        }, budget());
        if (!show) continue;
        if (Array.isArray(show.capabilities)) m.tools = show.capabilities.includes('tools');
        const info = show.model_info;
        if (info && typeof info === 'object') {
          const key = Object.keys(info).find((k) => k.endsWith('.context_length'));
          if (key) m.contextLength = num(info[key]);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(SHOW_CONCURRENCY, models.length) }, worker));

    // Limitation: with nothing loaded there is no loadedContext to judge, so no hint (null).
    const small = models.some((m) => m.loadedContext !== null && m.loadedContext < MIN_CONTEXT);
    const value = {
      reachable: true,
      version: ver && typeof ver.version === 'string' ? ver.version : null,
      baseUrl, models, contextHint: small ? CONTEXT_HINT : null,
    };
    cache.set(baseUrl, { at: Date.now(), value });
    return value;
  } catch {
    return unreachable;
  }
}

function _clearCache() { cache.clear(); }

module.exports = { listLocalModels, CONTEXT_HINT, _clearCache };
