'use strict';

const { listLocalModels, CONTEXT_HINT, _clearCache } = require('../ollamaProbe.cjs');

const ok = (body) => ({ ok: true, headers: { get: () => null }, text: async () => JSON.stringify(body) });

function makeFetch({ tags = [], ps = [], show = {}, version = '0.40.23', onCall, raw = {} } = {}) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    if (onCall) await onCall(url, init);
    const p = new URL(url).pathname;
    if (raw[p]) return raw[p]();
    if (p === '/api/version') return ok({ version });
    if (p === '/api/tags') return ok({ models: tags.map((t) => ({ name: t, size: 100 })) });
    if (p === '/api/ps') return ok({ models: ps });
    if (p === '/api/show') {
      const m = JSON.parse(init.body).model;
      const s = show[m];
      if (s === 'fail') return { ok: false, headers: { get: () => null }, text: async () => '{}' };
      return ok(s || {});
    }
    return { ok: false, headers: { get: () => null }, text: async () => '' };
  };
  fn.calls = calls;
  return fn;
}

beforeEach(() => _clearCache());

describe('listLocalModels', () => {
  it('reads a reachable server', async () => {
    const f = makeFetch({
      tags: ['gemma3:4b'],
      ps: [{ name: 'gemma3:4b', context_length: 4096 }],
      show: { 'gemma3:4b': { capabilities: ['completion', 'tools'], model_info: { 'gemma3.context_length': 131072 } } },
    });
    const r = await listLocalModels({ fetchImpl: f, env: {} });
    expect(r).toEqual({
      reachable: true, version: '0.40.23', baseUrl: 'http://127.0.0.1:11434', contextHint: CONTEXT_HINT,
      models: [{ tag: 'gemma3:4b', id: 'ollama:gemma3:4b', sizeBytes: 100, tools: true, contextLength: 131072, loadedContext: 4096 }],
    });
  });

  it('unreachable is never cached', async () => {
    const bad = async () => { throw new Error('ECONNREFUSED'); };
    const r = await listLocalModels({ fetchImpl: bad, env: {} });
    expect(r.reachable).toBe(false);
    expect(r.models).toEqual([]);
    const good = makeFetch({ tags: ['a'] });
    const r2 = await listLocalModels({ fetchImpl: good, env: {} });
    expect(r2.reachable).toBe(true);
  });

  it('caches a reachable result unless refresh', async () => {
    const f = makeFetch({ tags: ['a'] });
    await listLocalModels({ fetchImpl: f, env: {} });
    const n = f.calls.length;
    await listLocalModels({ fetchImpl: f, env: {} });
    expect(f.calls.length).toBe(n);
    await listLocalModels({ fetchImpl: f, env: {}, refresh: true });
    expect(f.calls.length).toBeGreaterThan(n);
  });

  it('reachable with zero models', async () => {
    const r = await listLocalModels({ fetchImpl: makeFetch(), env: {} });
    expect(r.reachable).toBe(true);
    expect(r.models).toEqual([]);
    expect(r.contextHint).toBeNull();
  });

  it('nothing loaded -> null loadedContext and no hint', async () => {
    const r = await listLocalModels({ fetchImpl: makeFetch({ tags: ['a'] }), env: {} });
    expect(r.models[0].loadedContext).toBeNull();
    expect(r.contextHint).toBeNull();
  });

  it('missing capabilities keep tools null; failed show too', async () => {
    const r = await listLocalModels({ fetchImpl: makeFetch({ tags: ['a', 'b'], show: { b: 'fail' } }), env: {} });
    expect(r.models.map((m) => m.tools)).toEqual([null, null]);
    expect(r.models[0].contextLength).toBeNull();
  });

  it('tools false when capabilities lack tools', async () => {
    const r = await listLocalModels({ fetchImpl: makeFetch({ tags: ['a'], show: { a: { capabilities: ['completion'] } } }), env: {} });
    expect(r.models[0].tools).toBe(false);
  });

  it('large loaded context gives no hint', async () => {
    const r = await listLocalModels({ fetchImpl: makeFetch({ tags: ['a'], ps: [{ name: 'a', context_length: 32768 }] }), env: {} });
    expect(r.contextHint).toBeNull();
  });

  it('per-request timeout yields unreachable', async () => {
    const f = async () => new Promise(() => {});
    const r = await listLocalModels({ fetchImpl: f, env: {}, timeoutMs: 20 });
    expect(r.reachable).toBe(false);
  });

  it('caps show concurrency at 8 and models at 50', async () => {
    let cur = 0;
    let max = 0;
    const f = makeFetch({
      tags: Array.from({ length: 60 }, (_, i) => 'm' + i),
      onCall: async (url) => {
        if (!url.endsWith('/api/show')) return;
        cur++; max = Math.max(max, cur);
        await new Promise((r) => setTimeout(r, 5));
        cur--;
      },
    });
    const r = await listLocalModels({ fetchImpl: f, env: {} });
    expect(r.models.length).toBe(50);
    expect(max).toBeLessThanOrEqual(8);
    expect(max).toBeGreaterThan(1);
  });

  it('overall deadline leaves remaining shows null', async () => {
    const f = makeFetch({
      tags: ['a', 'b', 'c'],
      show: { a: { capabilities: ['tools'] }, b: { capabilities: ['tools'] }, c: { capabilities: ['tools'] } },
      onCall: async (url) => { if (url.endsWith('/api/show')) await new Promise((r) => setTimeout(r, 200)); },
    });
    const t0 = Date.now();
    const r = await listLocalModels({ fetchImpl: f, env: {}, deadlineMs: 60, timeoutMs: 1000 });
    expect(Date.now() - t0).toBeLessThan(180);
    expect(r.reachable).toBe(true);
    expect(r.models.every((m) => m.tools === null)).toBe(true);
  });

  it('oversized streamed body -> null, cancelled, no throw', async () => {
    const cancel = vi.fn(async () => {});
    let n = 0;
    const chunk = new Uint8Array(512 * 1024);
    const stream = () => ({
      ok: true, headers: { get: () => null },
      body: { getReader: () => ({ read: async () => (n++ < 10 ? { done: false, value: chunk } : { done: true }), cancel }) },
      text: async () => { throw new Error('should not be called'); },
    });
    const r = await listLocalModels({ fetchImpl: makeFetch({ tags: ['a'], raw: { '/api/version': stream } }), env: {} });
    expect(r.reachable).toBe(true);
    expect(r.version).toBeNull();
    expect(cancel).toHaveBeenCalled();
  });

  it('oversized Content-Length -> null', async () => {
    const big = () => ({ ok: true, headers: { get: (k) => (k === 'content-length' ? String(3 * 1024 * 1024) : null) }, text: async () => '{}' });
    const r = await listLocalModels({ fetchImpl: makeFetch({ raw: { '/api/tags': big } }), env: {} });
    expect(r.reachable).toBe(false);
  });

  it('invalid JSON -> null', async () => {
    const bad = () => ({ ok: true, headers: { get: () => null }, text: async () => '{not json' });
    const r = await listLocalModels({ fetchImpl: makeFetch({ raw: { '/api/tags': bad } }), env: {} });
    expect(r.reachable).toBe(false);
  });

  it('never contacts a non-loopback base', async () => {
    const f = makeFetch({ tags: ['a'] });
    await listLocalModels({ fetchImpl: f, env: { SM_OLLAMA_BASE_URL: 'http://evil.example:11434' } });
    expect(f.calls.every((c) => c.url.startsWith('http://127.0.0.1:11434/'))).toBe(true);
  });
});
