import { describe, it, expect } from 'vitest';

const { chooseOzonePlatform } = require('../ozonePlatform.cjs');

describe('chooseOzonePlatform', () => {
  it('override x11/wayland wins', () => {
    expect(chooseOzonePlatform({ SM_OZONE_PLATFORM: 'x11' })).toBe('x11');
    expect(chooseOzonePlatform({ SM_OZONE_PLATFORM: 'wayland', XDG_SESSION_TYPE: 'wayland', DISPLAY: ':0' })).toBe('wayland');
    expect(chooseOzonePlatform({ SM_OZONE_PLATFORM: ' WAYLAND ' })).toBe('wayland');
  });
  it('auto or unset falls through to default rule', () => {
    expect(chooseOzonePlatform({ SM_OZONE_PLATFORM: 'auto', XDG_SESSION_TYPE: 'wayland', DISPLAY: ':0' })).toBe('x11');
    expect(chooseOzonePlatform({ XDG_SESSION_TYPE: 'wayland', DISPLAY: ':0' })).toBe('x11');
    expect(chooseOzonePlatform({ SM_OZONE_PLATFORM: 'bogus', XDG_SESSION_TYPE: 'x11' })).toBeNull();
  });
  it('wayland without DISPLAY returns null', () => {
    expect(chooseOzonePlatform({ XDG_SESSION_TYPE: 'wayland' })).toBeNull();
    expect(chooseOzonePlatform({ XDG_SESSION_TYPE: 'wayland', DISPLAY: '' })).toBeNull();
  });
  it('non-wayland session returns null', () => {
    expect(chooseOzonePlatform({ XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' })).toBeNull();
    expect(chooseOzonePlatform({})).toBeNull();
    expect(chooseOzonePlatform()).toBeNull();
  });
});

const { globalShortcutPlan, mergeEnableFeatures } = require('../ozonePlatform.cjs');

describe('globalShortcutPlan', () => {
  it('registers off Linux', () => {
    expect(globalShortcutPlan({ platform: 'darwin', sessionType: 'wayland', ozone: '' })).toBe('register');
    expect(globalShortcutPlan({ platform: 'win32' })).toBe('register');
  });
  it('registers on X11 or unknown Linux sessions', () => {
    expect(globalShortcutPlan({ platform: 'linux', sessionType: 'x11', ozone: 'x11' })).toBe('register');
    expect(globalShortcutPlan({ platform: 'linux', sessionType: '', ozone: '' })).toBe('register');
  });
  it('registers on Wayland with native wayland ozone', () => {
    expect(globalShortcutPlan({ platform: 'linux', sessionType: 'wayland', ozone: 'wayland', display: '' })).toBe('register');
  });
  it('skips under XWayland (x11 or default ozone)', () => {
    expect(globalShortcutPlan({ platform: 'linux', sessionType: 'wayland', ozone: 'x11', display: '' })).toBe('skip-xwayland');
    expect(globalShortcutPlan({ platform: 'linux', sessionType: 'wayland', ozone: '', display: ':0' })).toBe('skip-xwayland');
  });
  it('registers on Wayland with empty ozone and no DISPLAY (native default)', () => {
    expect(globalShortcutPlan({ platform: 'linux', sessionType: 'wayland', ozone: '', display: '' })).toBe('register');
    expect(globalShortcutPlan({ platform: 'linux', sessionType: 'wayland', ozone: '', display: undefined })).toBe('register');
  });
  it('auto/bogus ozone falls through to the default rule', () => {
    expect(globalShortcutPlan({ platform: 'linux', sessionType: 'wayland', ozone: 'auto', display: ':0' })).toBe('skip-xwayland');
    expect(globalShortcutPlan({ platform: 'linux', sessionType: 'wayland', ozone: 'bogus', display: '' })).toBe('register');
  });
});

const { isNativeWayland } = require('../ozonePlatform.cjs');

describe('isNativeWayland', () => {
  const w = { platform: 'linux', sessionType: 'wayland' };
  it('wayland + no DISPLAY + empty ozone is native', () => {
    expect(isNativeWayland({ ...w, ozone: '', display: '' })).toBe(true);
  });
  it('wayland + DISPLAY + empty ozone is XWayland', () => {
    expect(isNativeWayland({ ...w, ozone: '', display: ':0' })).toBe(false);
  });
  it('explicit overrides win', () => {
    expect(isNativeWayland({ ...w, ozone: 'wayland', display: ':0' })).toBe(true);
    expect(isNativeWayland({ ...w, ozone: 'x11', display: '' })).toBe(false);
  });
  it('auto/bogus fall through to default', () => {
    expect(isNativeWayland({ ...w, ozone: 'auto', display: '' })).toBe(true);
    expect(isNativeWayland({ ...w, ozone: 'bogus', display: ':0' })).toBe(false);
  });
  it('X11 session or non-linux is never native wayland', () => {
    expect(isNativeWayland({ platform: 'linux', sessionType: 'x11', ozone: '', display: '' })).toBe(false);
    expect(isNativeWayland({ platform: 'darwin', sessionType: 'wayland', ozone: 'wayland', display: '' })).toBe(false);
  });
});

describe('mergeEnableFeatures', () => {
  it('adds to empty', () => {
    expect(mergeEnableFeatures('', 'GlobalShortcutsPortal')).toBe('GlobalShortcutsPortal');
    expect(mergeEnableFeatures(undefined, 'X')).toBe('X');
  });
  it('keeps existing and adds once', () => {
    expect(mergeEnableFeatures('A,B', 'X')).toBe('A,B,X');
    expect(mergeEnableFeatures('A,X', 'X')).toBe('A,X');
  });
});
