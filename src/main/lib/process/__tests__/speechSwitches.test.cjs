import { describe, it, expect } from 'vitest';

const fs = require('node:fs');
const path = require('node:path');
const { speechSwitches } = require('../speechSwitches.cjs');

describe('speechSwitches', () => {
  it('linux enables speech-dispatcher', () => {
    expect(speechSwitches('linux')).toEqual(['enable-speech-dispatcher']);
  });
  it('darwin and win32 need nothing', () => {
    expect(speechSwitches('darwin')).toEqual([]);
    expect(speechSwitches('win32')).toEqual([]);
  });
  it('index.cjs appends speech switches at top level before the boot app.whenReady()', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../../../index.cjs'), 'utf8');
    const call = src.indexOf('speechSwitches(process.platform)');
    const boot = src.indexOf('\napp.whenReady().then(async () => {');
    expect(call).toBeGreaterThan(-1);
    expect(boot).toBeGreaterThan(-1);
    expect(call).toBeLessThan(boot);
    const between = src.slice(call, boot);
    expect(src.slice(src.lastIndexOf('\n', call), call + 200)).toContain('appendSwitch');
    expect(between).not.toContain('whenReady');
  });
});
