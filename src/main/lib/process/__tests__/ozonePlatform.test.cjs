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
    expect(globalShortcutPlan({ platform: 'linux', sessionType: 'wayland', ozone: 'wayland' })).toBe('register');
  });
  it('skips under XWayland (x11 or default ozone)', () => {
    expect(globalShortcutPlan({ platform: 'linux', sessionType: 'wayland', ozone: 'x11' })).toBe('skip-xwayland');
    expect(globalShortcutPlan({ platform: 'linux', sessionType: 'wayland', ozone: '' })).toBe('skip-xwayland');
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
