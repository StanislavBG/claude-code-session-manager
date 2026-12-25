/**
 * contextWindow.test.cjs — context window per model id, and the settings that change it.
 *
 * Run: timeout 120 npx vitest run src/main/lib/claude/__tests__/contextWindow.test.cjs
 */
import { describe, it, expect } from 'vitest';
const path = require('node:path');
const { contextWindowFor, readCompactWindowSettings } = require('../contextWindow.cjs');

describe('contextWindowFor defaults', () => {
  it.each([
    'claude-opus-5-6', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-sonnet-5-6', 'claude-sonnet-5',
    'claude-fable-5-2', 'claude-haiku-5-5', 'claude-opus-5-6[1m]', 'claude-newthing-9',
    'claude-opus-4-7-20260115', 'us.anthropic.claude-opus-5-6',
  ])('%s is 400000', (id) => {
    expect(contextWindowFor(id)).toBe(400000);
  });

  it.each([
    'claude-haiku-4-5', 'claude-haiku-4-5-20251001', 'claude-opus-4-6', 'claude-opus-4-5',
    'claude-sonnet-4-6', 'claude-3-5-haiku-20241022', 'claude-3-7-sonnet-20250219',
    'claude-opus-4', 'claude-sonnet-4', 'claude-opus-4-20250514', 'claude-opus-4@20250514',
    'us.anthropic.claude-haiku-4-5-20251001-v1:0', 'anthropic.claude-opus-4-6-v1',
  ])('%s is 200000', (id) => {
    expect(contextWindowFor(id)).toBe(200000);
  });

  it('opens a 200000 model to 1000000 with the [1m] tag', () => {
    expect(contextWindowFor('claude-opus-4-6[1m]')).toBe(1000000);
    expect(contextWindowFor('claude-sonnet-4-20250514[1m]')).toBe(1000000);
  });

  it.each(['gpt-5', '<synthetic>', '', undefined, null, 42])('%s is null', (id) => {
    expect(contextWindowFor(id)).toBeNull();
    expect(contextWindowFor(id, { compactWindow: 300000, disable1m: true })).toBeNull();
  });
});

describe('contextWindowFor options', () => {
  it.each([
    ['claude-opus-5-6', 300000, 300000],
    ['claude-opus-5-6', 800000, 800000],
    ['claude-opus-5-6', 2000000, 1000000],
    ['claude-haiku-4-5', 800000, 200000],
    ['claude-haiku-4-5', 150000, 150000],
    ['claude-opus-4-6[1m]', 800000, 800000],
  ])('%s with compact window %i is %i', (id, compactWindow, want) => {
    expect(contextWindowFor(id, { compactWindow })).toBe(want);
  });

  it.each([0, -5, NaN, Infinity, 0.5, 'abc', null])('ignores the compact window %s', (compactWindow) => {
    expect(contextWindowFor('claude-opus-5-6', { compactWindow })).toBe(400000);
  });

  it.each(['claude-opus-5-6', 'claude-opus-5-6[1m]', 'claude-opus-4-6[1m]', 'claude-haiku-4-5'])(
    'disable1m caps %s at 200000',
    (id) => {
      expect(contextWindowFor(id, { disable1m: true })).toBe(200000);
      expect(contextWindowFor(id, { disable1m: true, compactWindow: 800000 })).toBe(200000);
      expect(contextWindowFor(id, { disable1m: true, compactWindow: 100000 })).toBe(100000);
    },
  );
});

describe('readCompactWindowSettings', () => {
  const COMPACT = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW';
  const DISABLE = 'CLAUDE_CODE_DISABLE_1M_CONTEXT';
  const read = (settings, env = {}) => readCompactWindowSettings({
    env, homeDir: '/fake', readFile: () => (typeof settings === 'string' ? settings : JSON.stringify(settings)),
  });
  const missing = () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); };

  it('reads ~/.claude/settings.json under homeDir', () => {
    const seen = [];
    readCompactWindowSettings({ env: {}, homeDir: '/fake', readFile: (p) => { seen.push(p); return '{}'; } });
    expect(seen).toEqual([path.join('/fake', '.claude', 'settings.json')]);
  });

  it('process env beats the settings env block, which beats autoCompactWindow', () => {
    const settings = { autoCompactWindow: 300000, env: { [COMPACT]: '500000' } };
    expect(read(settings, { [COMPACT]: '800000' }).compactWindow).toBe(800000);
    expect(read(settings).compactWindow).toBe(500000);
    expect(read({ autoCompactWindow: 300000 }).compactWindow).toBe(300000);
  });

  it.each(['abc', '', '0', '-1', 'Infinity'])('skips the unusable env value "%s"', (bad) => {
    expect(read({ autoCompactWindow: 300000 }, { [COMPACT]: bad }).compactWindow).toBe(300000);
    expect(read({}, { [COMPACT]: bad }).compactWindow).toBeNull();
  });

  it.each(['abc', 0, -1, true, [5], {}])('ignores the unusable setting %j', (bad) => {
    expect(read({ autoCompactWindow: bad }).compactWindow).toBeNull();
  });

  it.each([['1', true], ['true', true], ['0', false], ['false', false], ['', false]])(
    'disable value "%s" gives %s',
    (value, want) => {
      expect(read({}, { [DISABLE]: value }).disable1m).toBe(want);
      expect(read({ env: { [DISABLE]: value } }).disable1m).toBe(want);
    },
  );

  it('process env beats the settings env block for the disable switch', () => {
    expect(read({ env: { [DISABLE]: '1' } }, { [DISABLE]: '0' }).disable1m).toBe(false);
  });

  it.each([
    ['missing file', missing],
    ['bad JSON', () => '{ nope'],
    ['JSON null', () => 'null'],
    ['null env block', () => '{"env":null}'],
  ])('%s: uses the process env alone', (_name, readFile) => {
    expect(readCompactWindowSettings({ env: {}, homeDir: '/fake', readFile }))
      .toEqual({ compactWindow: null, disable1m: false });
    expect(readCompactWindowSettings({ env: { [COMPACT]: '800000', [DISABLE]: 'true' }, homeDir: '/fake', readFile }))
      .toEqual({ compactWindow: 800000, disable1m: true });
  });
});

describe('sizes saved per model by /autocompact', () => {
  const settings = {
    autoCompactWindow: 300000,
    modelSettings: {
      'claude-opus-5-5': { effortLevel: 'medium', autoCompactWindow: 1000000 },
      'claude-sonnet-5': { autoCompactWindow: 'auto' },
      'claude-opus-5': { effortLevel: 'high' },
      'claude-haiku-4-5': { autoCompactWindow: 800000 },
    },
  };
  const read = (env = {}) => readCompactWindowSettings({ env, homeDir: '/fake', readFile: () => JSON.stringify(settings) });

  it.each([
    ['claude-opus-5-5', 1000000],
    ['claude-opus-5-5-20261001', 1000000],
    ['claude-opus-5-5[1m]', 1000000],
    ['claude-sonnet-5', 400000], // "auto" beats the top-level size
    ['claude-sonnet-5-6', 300000], // another model, not a longer spelling of sonnet-5
    ['claude-opus-5', 300000], // its entry has no size
    ['claude-haiku-4-5', 200000], // capped at the model's maximum
  ])('%s: %i', (id, want) => {
    expect(contextWindowFor(id, read())).toBe(want);
  });

  it('the env variable beats them, and the disable switch still caps them', () => {
    expect(contextWindowFor('claude-opus-5-5', read({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: '500000' }))).toBe(500000);
    expect(contextWindowFor('claude-opus-5-5', read({ CLAUDE_CODE_DISABLE_1M_CONTEXT: '1' }))).toBe(200000);
  });
});
