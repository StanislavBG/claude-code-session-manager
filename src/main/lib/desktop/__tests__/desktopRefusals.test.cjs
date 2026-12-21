'use strict';
import { test, expect } from 'vitest';
const fs = require('node:fs');
const path = require('node:path');
const { REFUSAL_TEXT, refusalText, NOT_INSTALLED } = require('../desktopContract.cjs');
const { MACOS_REASON } = require('../freefallRuntime.cjs');

const FILES = ['freefallRuntime.cjs', 'desktopAdminRoutes.cjs', 'desktopIpc.cjs', 'desktopContract.cjs', 'desktopSettings.cjs', 'freefallMacReadiness.cjs'];

test('every reason/error literal and exported constant has a plain sentence', () => {
  const codes = new Set([MACOS_REASON, NOT_INSTALLED.reason, 'desktop-control-off']);
  for (const f of FILES) {
    const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    for (const m of src.matchAll(/\b(?:reason|error): '([a-z-]+)'/g)) codes.add(m[1]);
    for (const m of src.matchAll(/add\('([a-z-]+)'\)/g)) codes.add(m[1]);
  }
  expect(codes.size).toBeGreaterThan(20);
  for (const c of codes) expect(REFUSAL_TEXT[c], c).toEqual(expect.any(String));
});

test('5843/5844 codes are present', () => {
  for (const c of ['provider-not-local', 'provider-unknown', 'demo-provider', 'provider-unsupported-on-mac', 'restart-needed', 'accessibility-off', 'app-not-running', 'onboarding-incomplete', 'control-socket-closed', 'mode-unavailable-for-provider']) {
    expect(REFUSAL_TEXT[c], c).toEqual(expect.any(String));
  }
  expect(refusalText('mode-unavailable-for-provider')).toMatch(/Demo provider only allows dry-run and guide/);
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
