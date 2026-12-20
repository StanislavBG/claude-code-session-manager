import { describe, it, expect } from 'vitest';

const {
  LOCAL_PROVIDERS, LOCAL_AUTH_PLACEHOLDER, parseLocalModel, isLocalModel, isLoopbackUrl, localLaunch,
} = require('../localModel.cjs');

const DEF = 'http://127.0.0.1:11434';

describe('localModel', () => {
  it('exports frozen providers and placeholder', () => {
    expect(Object.isFrozen(LOCAL_PROVIDERS)).toBe(true);
    expect(LOCAL_PROVIDERS.ollama).toEqual({ label: 'Ollama', defaultBaseUrl: DEF, baseUrlEnv: 'SM_OLLAMA_BASE_URL' });
    expect(LOCAL_AUTH_PLACEHOLDER).toBe('sm-local-model');
  });

  it('parses an ollama id, splitting on the first colon', () => {
    expect(parseLocalModel('ollama:gemma4:26b-a4b', {})).toEqual({ provider: 'ollama', tag: 'gemma4:26b-a4b', baseUrl: DEF });
    expect(isLocalModel('ollama:gemma4:e4b')).toBe(true);
  });

  it('rejects non-local and malformed ids', () => {
    const bad = ['sonnet', 'claude-opus-5', '', null, undefined, 42, {}, 'ollama:', 'ollama:a b', 'ollama:a"b', "ollama:a'b",
      'ollama:a;rm', 'ollama:a$(x)', 'ollama:a|b', 'ollama:a`b`', 'ollama:' + 'a'.repeat(129), 'lmstudio:x', 'OLLAMA:x', 'ollama:a\n'];
    for (const m of bad) {
      expect(parseLocalModel(m, {})).toBeNull();
      expect(isLocalModel(m)).toBe(false);
    }
    expect(parseLocalModel('ollama:' + 'a'.repeat(128), {})).not.toBeNull();
  });

  it('honours SM_OLLAMA_BASE_URL only when loopback', () => {
    expect(parseLocalModel('ollama:x', { SM_OLLAMA_BASE_URL: 'http://localhost:9999' }).baseUrl).toBe('http://localhost:9999');
    expect(parseLocalModel('ollama:x', { SM_OLLAMA_BASE_URL: 'http://evil.com:11434' }).baseUrl).toBe(DEF);
    expect(parseLocalModel('ollama:x', { SM_OLLAMA_BASE_URL: 'garbage' }).baseUrl).toBe(DEF);
  });

  it('defaults env to process.env', () => {
    const prev = process.env.SM_OLLAMA_BASE_URL;
    process.env.SM_OLLAMA_BASE_URL = 'http://[::1]:1234';
    try { expect(parseLocalModel('ollama:x').baseUrl).toBe('http://[::1]:1234'); } finally {
      if (prev === undefined) delete process.env.SM_OLLAMA_BASE_URL; else process.env.SM_OLLAMA_BASE_URL = prev;
    }
  });

  it('isLoopbackUrl', () => {
    for (const u of ['http://[::1]:11434', 'http://localhost:1', 'http://127.0.0.1:11434', 'https://localhost']) expect(isLoopbackUrl(u)).toBe(true);
    for (const u of ['http://127.0.0.1.evil.com', 'ftp://127.0.0.1', 'not a url', undefined, null, '', 'http://10.0.0.1']) expect(isLoopbackUrl(u)).toBe(false);
  });

  it('localLaunch', () => {
    expect(localLaunch('sonnet', {})).toBeNull();
    expect(localLaunch('ollama:gemma4:e4b', {})).toEqual({
      modelArg: 'gemma4:e4b',
      env: { ANTHROPIC_BASE_URL: DEF, ANTHROPIC_AUTH_TOKEN: 'sm-local-model', ANTHROPIC_API_KEY: '' },
    });
  });
});
