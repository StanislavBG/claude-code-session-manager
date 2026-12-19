/**
 * modelTrialArm.test.cjs
 * Run: timeout 120 npx vitest run src/main/lib/scheduler/__tests__/modelTrialArm.test.cjs
 */
'use strict';
import { test, expect } from 'vitest';
const { readTrialConfig, pickTrialArm, goalTypeOf } = require('../modelTrialArm.cjs');

const rd = (/** @type {unknown} */ v) => ({ home: '/h', deps: { readFileSync: () => (typeof v === 'string' ? v : JSON.stringify(v)) } });
const ok = { enabled: true, model: 'sonnet', goalTypes: ['primitive'] };

test('readTrialConfig null cases', () => {
  expect(readTrialConfig({ home: '/h', deps: { readFileSync: () => { throw new Error('ENOENT'); } } })).toBeNull();
  expect(readTrialConfig(rd('{not json'))).toBeNull();
  expect(readTrialConfig(rd([1]))).toBeNull();
  expect(readTrialConfig(rd(5))).toBeNull();
  expect(readTrialConfig(rd({ ...ok, enabled: 'true' }))).toBeNull();
  expect(readTrialConfig(rd({ ...ok, enabled: false }))).toBeNull();
  expect(readTrialConfig(rd({ ...ok, model: '' }))).toBeNull();
  expect(readTrialConfig(rd({ ...ok, model: 3 }))).toBeNull();
  expect(readTrialConfig(rd({ ...ok, goalTypes: 'primitive' }))).toBeNull();
  expect(readTrialConfig(rd({ ...ok, goalTypes: [1, null] }))).toBeNull();
});

test('readTrialConfig path, filtering and share fallback', () => {
  /** @type {string[]} */ const seen = [];
  const cfg = readTrialConfig({ home: '/h', deps: { readFileSync: (p) => { seen.push(p); return JSON.stringify({ ...ok, goalTypes: ['wire', 2], share: 2 }); } } });
  expect(seen[0]).toBe('/h/.claude/session-manager/model-trial.json');
  expect(cfg?.goalTypes).toEqual(['wire']);
  expect(cfg?.share).toBe(0.5);
  expect(readTrialConfig(rd({ ...ok, share: -0.1 }))?.share).toBe(0.5);
  expect(readTrialConfig(rd({ ...ok, share: '0.2' }))?.share).toBe(0.5);
  expect(readTrialConfig(rd({ ...ok, share: 0.2 }))?.share).toBe(0.2);
});

const cfg = (/** @type {object} */ o = {}) => ({ enabled: true, model: 'sonnet', effort: 'low', goalTypes: ['primitive'], share: 0.5, ...o });

test('pickTrialArm determinism and NN- prefix ignored', () => {
  for (const s of ['a', 'b', 'foo-bar', 'model-trial-arm-primitive']) {
    const a = pickTrialArm({ slug: s, goalType: 'primitive', agentType: 'dev-lead', config: cfg() });
    expect(pickTrialArm({ slug: s, goalType: 'primitive', agentType: 'dev-lead', config: cfg() })).toEqual(a);
    expect(pickTrialArm({ slug: `5992-${s}`, goalType: 'primitive', agentType: 'dev-lead', config: cfg() })).toEqual(a);
  }
});

test('share 0 and 1, effort omitted', () => {
  for (const s of ['a', 'b', 'c', 'd']) {
    expect(pickTrialArm({ slug: s, goalType: 'primitive', agentType: 'dev-lead', config: cfg({ share: 0 }) })).toEqual({ arm: 'control' });
    expect(pickTrialArm({ slug: s, goalType: 'primitive', agentType: 'dev-lead', config: cfg({ share: 1 }) })).toEqual({ arm: 'trial', model: 'sonnet', effort: 'low' });
  }
  const r = pickTrialArm({ slug: 'a', goalType: 'primitive', agentType: 'dev-lead', config: cfg({ share: 1, effort: undefined }) });
  expect(r).toEqual({ arm: 'trial', model: 'sonnet' });
  expect(r && 'effort' in r).toBe(false);
  expect(pickTrialArm({ slug: 'a', goalType: 'primitive', agentType: 'dev-lead', config: cfg({ share: 1, effort: '' }) })).toEqual({ arm: 'trial', model: 'sonnet' });
});

test('pickTrialArm returns null when not eligible', () => {
  expect(pickTrialArm({ slug: 'a', goalType: 'primitive', agentType: 'validator', config: cfg() })).toBeNull();
  expect(pickTrialArm({ slug: 'a', goalType: 'wire', agentType: 'dev-lead', config: cfg() })).toBeNull();
  expect(pickTrialArm({ slug: 'a', goalType: 'Primitive', agentType: 'dev-lead', config: cfg() })).toBeNull();
  expect(pickTrialArm({ slug: 'a', goalType: null, agentType: 'dev-lead', config: cfg() })).toBeNull();
  expect(pickTrialArm({ slug: 'a', goalType: 'primitive', agentType: 'dev-lead', config: null })).toBeNull();
});

test('goalTypeOf parsing', () => {
  expect(goalTypeOf('primitive: add x')).toBe('primitive');
  expect(goalTypeOf('\n\n  Wire: hook it\nmore')).toBe('wire');
  expect(goalTypeOf('Validate: x')).toBe('validate');
  expect(goalTypeOf('feature: x')).toBeNull();
  expect(goalTypeOf('primitive add x')).toBeNull();
  expect(goalTypeOf('')).toBeNull();
  expect(goalTypeOf('   \n  ')).toBeNull();
  expect(goalTypeOf(undefined)).toBeNull();
  expect(goalTypeOf(42)).toBeNull();
});
