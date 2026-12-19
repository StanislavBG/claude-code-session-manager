'use strict';
const { LAYOUT_KEYS, layoutFor } = require('../smArchiveLayout.cjs');

describe('smArchiveLayout', () => {
  test('LAYOUT_KEYS = the four built targets; darwin-x64 dropped (no cryptography 51 Intel-Mac wheel)', () => {
    expect([...LAYOUT_KEYS]).toEqual(['linux-x64', 'linux-arm64', 'win32-x64', 'darwin-arm64']);
    expect(layoutFor('darwin-x64')).toBeNull();
    expect(layoutFor('darwin-arm64').asset).toBe('sm-desktop-darwin-arm64.tar.gz');
  });
});
