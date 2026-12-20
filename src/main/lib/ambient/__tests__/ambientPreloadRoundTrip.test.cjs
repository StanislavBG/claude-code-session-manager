/**
 * ambientPreloadRoundTrip.test.cjs — every window.api.ambient method through the
 * REAL preload into the REAL registerAmbientIpc (real ipcSchemas, real runtime
 * built with injected fakes). A preload/main payload mismatch fails here.
 */
'use strict';
import { test, expect, beforeAll, vi } from 'vitest';
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const handlers = {};
let exposed;
const electronPath = require.resolve('electron');
require.cache[electronPath] = {
  id: electronPath, filename: electronPath, loaded: true,
  exports: {
    contextBridge: { exposeInMainWorld: (_n, api) => { exposed = api; } },
    ipcRenderer: {
      invoke: async (channel, payload) => {
        const h = handlers[channel];
        if (!h) return { ok: false, reason: 'no-handler' };
        return h({}, payload);
      },
      send: () => {}, on: () => {}, removeListener: () => {},
    },
  },
};

const { createAmbientRuntime } = require('../ambientBoot.cjs');
const { createTurnLedger } = require('../turnLedger.cjs');
const { registerAmbientIpc } = require('../ambientIpc.cjs');
const { schemas } = require('../../../ipcSchemas.cjs');

let requestCb = null;
const broker = { onRequest: (cb) => { requestCb = cb; return () => { requestCb = null; }; }, onSettle: () => () => {}, answer: vi.fn() };

beforeAll(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ambient-rt-'));
  let stored = { enabled: false, model: 'sonnet' };
  const runtime = createAmbientRuntime({
    getWindows: () => [],
    ledger: createTurnLedger({ auditPath: path.join(dir, 'audit.jsonl') }),
    enqueueExternalPrompt: vi.fn(async () => ({ ok: true, disposition: 'sent' })),
    startExternalNewSession: vi.fn(async () => ({ ok: true })),
    runDesktopTask: vi.fn(async () => ({ ok: true })),
    desktopStatus: async () => ({ ok: true, enabled: false }),
    runOpForAmbient: vi.fn(async () => ({ ok: true })),
    judgeTurn: vi.fn(async () => ({ say: 'ok', action: { kind: 'none' } })),
    readAmbientSettings: () => stored,
    writeAmbientSettings: async (p) => { stored = { ...stored, ...p }; return { ok: true, settings: stored }; },
    listSessions: () => [{ epicId: 'e1', title: 'Alpha', cwd: '/p/a' }],
    listOps: () => [],
  });
  registerAmbientIpc({ handle: (c, fn) => { handlers[c] = fn; } }, {
    schemas, runtime, getWindows: () => [], onNeedsInput: () => () => {}, getConfirmBroker: () => broker,
  });
  require('../../../../preload/index.cjs');
});

test('every window.api.ambient method round-trips ok:true', async () => {
  const a = exposed.ambient;
  const on = await a.setEnabled(true);
  expect(on.ok).toBe(true);
  expect(on.status.enabled).toBe(true);
  expect((await a.turn({ source: 'typed', text: 'hello' })).ok).toBe(true);
  expect(requestCb).toBeTypeOf('function');
  requestCb({ confirmId: 'c1', summary: 'Do it', countdownS: 30 });
  expect(await a.answer({ confirmId: 'c1', approved: true })).toEqual({ ok: true });
  expect(broker.answer).toHaveBeenCalledWith({ confirmId: 'c1', approved: true });
  expect((await a.status()).ok).toBe(true);
  expect(await a.reportFocus({ epicId: 'x' })).toEqual({ ok: true });
  expect(await a.stop()).toEqual({ ok: true });
  const off = await a.setEnabled(false);
  expect(off.ok).toBe(true);
  expect(off.status.enabled).toBe(false);
});

test('wrong payloads are rejected (the test can fail)', async () => {
  expect(await handlers['ambient:set-enabled']({}, true)).toEqual({ ok: false, reason: 'invalid-input' });
  expect(await exposed.ambient.reportFocus({ epicId: null })).toEqual({ ok: false, reason: 'invalid-input' });
});
