'use strict';
import { test, expect } from 'vitest';
const fs = require('node:fs');
const path = require('node:path');
const { REFUSAL_TEXT, refusalText, NOT_INSTALLED } = require('../desktopContract.cjs');

const FILES = ['freefallRuntime.cjs', 'desktopAdminRoutes.cjs', 'desktopIpc.cjs', 'desktopContract.cjs', 'desktopSettings.cjs'];

test('every reason/error literal and exported constant has a plain sentence', () => {
  const codes = new Set([NOT_INSTALLED.reason, 'desktop-control-off']);
  for (const f of FILES) {
    const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    for (const m of src.matchAll(/\b(?:reason|error): '([a-z-]+)'/g)) codes.add(m[1]);
  }
  expect(codes.size).toBeGreaterThan(15);
  for (const c of codes) expect(REFUSAL_TEXT[c], c).toEqual(expect.any(String));
});

test('codes only the retired Freefall.app bridge produced are gone; permission and renderer codes stay', () => {
  for (const c of ['macos-use-freefall-app', 'app-not-running', 'onboarding-incomplete', 'control-socket-closed', 'readiness-stale', 'readiness-unreadable', 'demo-provider', 'freefall-refused', 'mode-unavailable-for-provider', 'provider-unsupported-on-mac', 'provider-not-local', 'provider-unknown', 'prefs-write-failed']) {
    expect(Object.hasOwn(REFUSAL_TEXT, c), c).toBe(false);
  }
  for (const c of ['accessibility-off', 'screen-recording-off', 'mac-embedded-kernel-pending']) expect(REFUSAL_TEXT[c], c).toEqual(expect.any(String));
});

test('unknown code gets a generic sentence, never the raw code', () => {
  const t = refusalText('zz-weird-code');
  expect(t).not.toContain('zz-weird-code');
  expect(t.length).toBeGreaterThan(10);
  expect(refusalText(undefined)).toBe(t);
});

test('drive refusals + invalid-seconds names both limits', () => {
  expect(refusalText('drive-needs-owner')).toMatch(/approve/);
  expect(refusalText('kernel-needs-update')).toMatch(/newer/);
  expect(refusalText('invalid-seconds')).toMatch(/300/);
  expect(refusalText('invalid-seconds')).toMatch(/900/);
});

test('pinned kernel texts', () => {
  expect(REFUSAL_TEXT['remote-input-unavailable']).toBe('The desktop screen-sharing portal offers no remote keyboard or mouse (RemoteDesktop), so desktop control can watch but cannot click or type here. Known on Pop!_OS COSMIC.');
  expect(REFUSAL_TEXT['kernel-failed']).toBe('The desktop control kernel stopped with an error.');
});

test('Mac permission sentences name the settings page, the app to turn on and the next step', () => {
  const PAGES = { 'screen-recording-off': ['Screen Recording'], 'accessibility-off': ['Accessibility'], 'input-monitoring-off': ['Input Monitoring'], 'mac-permissions-unreadable': ['Screen Recording', 'Accessibility', 'Input Monitoring'] };
  for (const [code, pages] of Object.entries(PAGES)) {
    const t = REFUSAL_TEXT[code];
    expect(t, code).toContain('System Settings > Privacy & Security');
    for (const page of pages) expect(t, code).toContain(page);
    expect(t, code).toContain('the app Session Manager was started from (Session Manager, Electron or your terminal)');
    expect(t, code).toMatch(/ask again/);
    expect(t, code).not.toMatch(/freefall/i);
  }
  expect(REFUSAL_TEXT['screen-recording-off']).toMatch(/quit and reopen Session Manager/);
});

test('a cancelled start has its own sentence that does not blame the install', () => {
  expect(REFUSAL_TEXT.stopped).toEqual(expect.any(String));
  expect(REFUSAL_TEXT.stopped).toMatch(/stopped/);
  expect(REFUSAL_TEXT.stopped).not.toMatch(/install/i);
});
