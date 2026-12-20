import { describe, it, expect } from 'vitest';

const { speechSwitches } = require('../speechSwitches.cjs');

describe('speechSwitches', () => {
  it('linux enables speech-dispatcher', () => {
    expect(speechSwitches('linux')).toEqual(['enable-speech-dispatcher']);
  });
  it('darwin and win32 need nothing', () => {
    expect(speechSwitches('darwin')).toEqual([]);
    expect(speechSwitches('win32')).toEqual([]);
  });
});
