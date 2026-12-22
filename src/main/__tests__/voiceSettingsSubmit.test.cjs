/**
 * voiceSettingsSubmit.test.cjs — `submit` subtree round-trip + legacy
 * dictationMode removal on every writer.
 */
'use strict';

import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-submit-'));
const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(tmp);
const vs = require('../voiceSettings.cjs');
const file = () => path.join(tmp, '.claude', 'session-manager', 'voice.json');
const seed = (obj) => {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), JSON.stringify(obj));
};
const disk = () => JSON.parse(fs.readFileSync(file(), 'utf8'));

afterAll(() => { homedirSpy.mockRestore(); fs.rmSync(tmp, { recursive: true, force: true }); });

describe('voice submit settings', () => {
  beforeEach(() => fs.rmSync(path.join(tmp, '.claude'), { recursive: true, force: true }));

  it('defaults when missing', async () => {
    expect(await vs.loadSubmit()).toEqual({ autoSubmit: true, delayMs: 8000, onMicStop: 'send' });
  });

  it('round-trips saved values', async () => {
    await vs.saveSubmit({ autoSubmit: false, delayMs: 30000, onMicStop: 'keep' });
    expect(await vs.loadSubmit()).toEqual({ autoSubmit: false, delayMs: 30000, onMicStop: 'keep' });
  });

  it('normalizes invalid fields per field', async () => {
    seed({ submit: { autoSubmit: 'yes', delayMs: 5, onMicStop: 'x' } });
    expect(await vs.loadSubmit()).toEqual({ autoSubmit: true, delayMs: 8000, onMicStop: 'send' });
    seed({ submit: { autoSubmit: false } });
    expect(await vs.loadSubmit()).toEqual({ autoSubmit: false, delayMs: 8000, onMicStop: 'send' });
  });

  it('corrupt file returns defaults', async () => {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    fs.writeFileSync(file(), '{not json');
    expect(await vs.loadSubmit()).toEqual({ autoSubmit: true, delayMs: 8000, onMicStop: 'send' });
  });
});

describe('legacy dictationMode is dropped', () => {
  const base = { accelerator: 'Ctrl+Shift+Space', mode: 'hold', global: false, schemaVersion: 1, dictationMode: 'x', engine: 'parakeet' };
  const writers = {
    saveSubmit: () => vs.saveSubmit({ autoSubmit: true, delayMs: 2000, onMicStop: 'cancel' }),
    saveTtsEnabled: () => vs.saveTtsEnabled(true),
    save: () => vs.save({ accelerator: 'Ctrl+Shift+Space', mode: 'toggle', global: false }),
    saveDevice: () => vs.saveDevice({ selectedDeviceId: 'd', selectedLabel: 'L' }),
    saveTurnDetector: () => vs.saveTurnDetector({ enabled: false, mode: 'off' }),
  };
  for (const [name, fn] of Object.entries(writers)) {
    it(`${name} removes dictationMode and keeps other keys`, async () => {
      seed(base);
      await fn();
      const d = disk();
      expect('dictationMode' in d).toBe(false);
      expect(d.engine).toBe('parakeet');
      expect(d.accelerator).toBe('Ctrl+Shift+Space');
    });
  }

  it('load returns no dictationMode', async () => {
    seed(base);
    const c = await vs.load();
    expect('dictationMode' in c).toBe(false);
  });
});
