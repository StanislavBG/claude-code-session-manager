'use strict';
const m = require('../headlessPromptCache.cjs');

describe('constants', () => {
  it('exports budget fraction and frozen env', () => {
    expect(m.HEADLESS_SKILL_LISTING_BUDGET_FRACTION).toBe(0.003);
    expect(m.HEADLESS_PROMPT_CACHE_ENV).toEqual({ CLAUDE_CODE_PROMPT_CACHE_TTL: '5m' });
    expect(Object.isFrozen(m.HEADLESS_PROMPT_CACHE_ENV)).toBe(true);
  });
});

describe('pluginsOffForLoadout', () => {
  const ep = { 'a@x': true, 'b@x': true, 'c@x': false };
  it('turns enabled plugins off except kept', () => {
    expect(m.pluginsOffForLoadout({ enabledPlugins: ep, keepKeys: ['b@x'], loadout: 'bound' })).toEqual({ 'a@x': false });
  });
  it('returns {} for missing/unbound/undecided loadout and non-object plugins', () => {
    for (const loadout of [undefined, 'unbound', 'undecided']) {
      expect(m.pluginsOffForLoadout({ enabledPlugins: ep, keepKeys: [], loadout })).toEqual({});
    }
    expect(m.pluginsOffForLoadout({ enabledPlugins: null, keepKeys: [], loadout: 'bound' })).toEqual({});
    expect(m.pluginsOffForLoadout({ enabledPlugins: [], keepKeys: [], loadout: 'bound' })).toEqual({});
    expect(m.pluginsOffForLoadout({ enabledPlugins: {}, keepKeys: [], loadout: 'bound' })).toEqual({});
  });
});

describe('agentDenyArgs', () => {
  it('denies each safe, unkept name once in order', () => {
    expect(m.agentDenyArgs({
      personaNames: ['b', 'a', 'b', 'bad name', 'x;rm', 'kept', 'kept2', 'ok.v-1_2'],
      personaTools: ['Read', 'Agent(kept)', 'Task(kept2)'],
    })).toEqual(['--disallowedTools=Agent(b)', '--disallowedTools=Agent(a)', '--disallowedTools=Agent(ok.v-1_2)']);
  });
  it('returns [] for non-array tools or bare Agent/Task/*', () => {
    expect(m.agentDenyArgs({ personaNames: ['a'], personaTools: undefined })).toEqual([]);
    for (const t of ['Agent', 'Task', '*']) expect(m.agentDenyArgs({ personaNames: ['a'], personaTools: [t] })).toEqual([]);
    expect(m.agentDenyArgs({ personaNames: [], personaTools: [] })).toEqual([]);
  });
});

describe('mergeInlineSettings', () => {
  const frag = { enabledPlugins: { 'a@x': false }, skillListingBudgetFraction: 0.003 };
  it('appends when no --settings', () => {
    const args = ['-p'];
    expect(m.mergeInlineSettings(args, frag)).toEqual(['-p', '--settings', JSON.stringify(frag)]);
    expect(args).toEqual(['-p']);
  });
  it('merges into inline JSON, enabledPlugins key-by-key, no mutation', () => {
    const inline = JSON.stringify({ hooks: { x: 1 }, enabledPlugins: { 'b@x': true, 'a@x': true } });
    const args = ['--settings', inline, '-p'];
    const out = m.mergeInlineSettings(args, frag);
    expect(out).not.toBe(args);
    expect(args[1]).toBe(inline);
    expect(JSON.parse(out[1])).toEqual({ hooks: { x: 1 }, enabledPlugins: { 'b@x': true, 'a@x': false }, skillListingBudgetFraction: 0.003 });
    expect(out[2]).toBe('-p');
  });
  it('reads a file-path value and replaces it with inline JSON', () => {
    const readFileSync = () => JSON.stringify({ model: 'm' });
    const out = m.mergeInlineSettings(['--settings', '/tmp/s.json'], frag, { readFileSync });
    expect(JSON.parse(out[1])).toEqual({ model: 'm', ...frag });
  });
  it('returns args unchanged on unreadable/non-object file, bad JSON, trailing flag, empty fragment', () => {
    const boom = () => { throw new Error('ENOENT'); };
    let a = ['--settings', '/nope'];
    expect(m.mergeInlineSettings(a, frag, { readFileSync: boom })).toBe(a);
    expect(m.mergeInlineSettings(a, frag, { readFileSync: () => '[1]' })).toBe(a);
    a = ['--settings', '{bad'];
    expect(m.mergeInlineSettings(a, frag)).toBe(a);
    a = ['-p', '--settings'];
    expect(m.mergeInlineSettings(a, frag)).toBe(a);
    a = ['--settings', '{}'];
    expect(m.mergeInlineSettings(a, {})).toBe(a);
  });
  it('merges only the first of two --settings', () => {
    const args = ['--settings', '{"a":1}', '--settings', '{"b":2}'];
    const out = m.mergeInlineSettings(args, { c: 3 });
    expect(JSON.parse(out[1])).toEqual({ a: 1, c: 3 });
    expect(out[3]).toBe('{"b":2}');
  });
});
