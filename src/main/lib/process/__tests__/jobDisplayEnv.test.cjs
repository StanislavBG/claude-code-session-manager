/**
 * jobDisplayEnv.test.cjs — a scheduled job (incl. demo-video-builder) inherits
 * the app's display env (DISPLAY, WAYLAND_DISPLAY, XAUTHORITY) through
 * cleanChildEnv, called the way scheduler.cjs's job spawn calls it, and runs
 * with no OS sandbox between it and the display. Feedback item fb_mwfvgolj.
 *
 * Run: timeout 120 npx vitest run src/main/lib/process/__tests__/jobDisplayEnv.test.cjs
 */
import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { cleanChildEnv } = require('../cleanEnv.cjs');
const { jobEnvironmentName } = require('../../claude/jobSandboxPolicy.cjs');

const KEYS = ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY'];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

// Mirrors the extra keys scheduler.cjs passes at its job spawn.
const jobExtra = (agentType) => ({
  PATH: '/usr/bin',
  SM_PROJECT_ROOT: '/tmp/proj',
  SM_SCHEDULER_JOB_SLUG: '1-demo',
  SM_SCHEDULER_JOB_MAY_QUEUE: agentType === 'architect' ? '1' : '0',
});

describe('job display env', () => {
  it('keeps DISPLAY, WAYLAND_DISPLAY and XAUTHORITY when the app has them', () => {
    process.env.DISPLAY = ':0';
    process.env.WAYLAND_DISPLAY = 'wayland-0';
    process.env.XAUTHORITY = '/home/u/.Xauthority';
    const env = cleanChildEnv(jobExtra('demo-video-builder'));
    expect(env.DISPLAY).toBe(':0');
    expect(env.WAYLAND_DISPLAY).toBe('wayland-0');
    expect(env.XAUTHORITY).toBe('/home/u/.Xauthority');
  });

  it('adds none when the app has none', () => {
    for (const k of KEYS) delete process.env[k];
    const env = cleanChildEnv(jobExtra('demo-video-builder'));
    for (const k of KEYS) expect(Object.prototype.hasOwnProperty.call(env, k)).toBe(false);
  });

  it('demo-video-builder runs with no OS sandbox environment', () => {
    expect(jobEnvironmentName({ agentType: 'demo-video-builder' })).toBeNull();
  });
});
