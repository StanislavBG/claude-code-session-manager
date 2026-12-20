'use strict';
import { test, expect, vi } from 'vitest';
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { createAmbientRuntime } = require('../ambientBoot.cjs');
const { createTurnLedger } = require('../turnLedger.cjs');
const { getAmbientService } = require('../ambientService.cjs');
const { registerAmbientIpc } = require('../ambientIpc.cjs');
const { schemas } = require('../../../ipcSchemas.cjs');

function mk(settings = { enabled: false, model: 'sonnet' }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ambient-boot-'));
  const sent = [];
  const win = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: (c, p) => sent.push([c, p]) } };
  const chat = { enqueueExternalPrompt: vi.fn(async () => ({ ok: true, disposition: 'sent' })), startExternalNewSession: vi.fn(async () => ({ ok: true })) };
  const judgeTurn = vi.fn(async () => ({ say: 'ok', action: { kind: 'none' } }));
  let stored = { ...settings };
  const runtime = createAmbientRuntime({
    getWindows: () => [win],
    ledger: createTurnLedger({ auditPath: path.join(dir, 'audit.jsonl') }),
    ...chat,
    runDesktopTask: vi.fn(async () => ({ ok: true })),
    desktopStatus: async () => ({ ok: true, enabled: false }),
    runOpForAmbient: vi.fn(async () => ({ ok: true })),
    judgeTurn,
    readAmbientSettings: () => stored,
    writeAmbientSettings: async (p) => { stored = { ...stored, ...p }; return { ok: true, settings: stored }; },
    listSessions: () => [{ epicId: 'e1', title: 'Alpha', cwd: '/p/a' }],
    listOps: () => [],
  });
  const handlers = {};
  registerAmbientIpc({ handle: (c, fn) => { handlers[c] = fn; } }, { schemas, getWindows: () => [win], runtime });
  return { runtime, chat, judgeTurn, sent, call: (c, p) => handlers[c]({}, p) };
}

test('builds and registers the singleton', () => {
  const t = mk();
  expect(getAmbientService()).toBe(t.runtime.service);
  expect(t.runtime.service.status().enabled).toBe(false);
});

test('typed stop and typed prompt-to-title run end to end', async () => {
  const t = mk();
  const seen = [];
  t.runtime.onEnabledChanged((on) => seen.push(on));
  expect((await t.call('ambient:set-enabled', { enabled: true })).ok).toBe(true);
  expect(seen).toEqual([true]);

  expect((await t.call('ambient:turn', { source: 'typed', text: 'stop' })).ok).toBe(true);
  expect(t.sent.some(([c]) => c === 'ambient:stop-speaking')).toBe(true);

  expect((await t.call('ambient:turn', { source: 'typed', text: 'prompt to Alpha: hi' })).ok).toBe(true);
  await t.runtime.service.idle();
  expect(t.chat.enqueueExternalPrompt).toHaveBeenCalledWith('e1', 'hi', { relay: 'ambient' });
  expect(t.judgeTurn).not.toHaveBeenCalled();
  expect(t.sent.some(([c]) => c === 'ambient:state')).toBe(true);
  expect(t.sent.some(([c]) => c === 'ambient:speak')).toBe(true);
});

test('bootEnable with enabled:true takes the silent enable path', () => {
  const t = mk({ enabled: true, model: 'sonnet' });
  const seen = [];
  t.runtime.onEnabledChanged((on) => seen.push(on));
  t.runtime.bootEnable();
  expect(seen).toEqual([true]);
  expect(t.runtime.service.status().enabled).toBe(true);
  expect(t.sent.some(([c]) => c === 'ambient:speak')).toBe(false);
});
