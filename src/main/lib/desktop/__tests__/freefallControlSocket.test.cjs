/**
 * freefallControlSocket.test.cjs — newline-JSON control socket with a fake connect.
 * Run: timeout 120 npx vitest run src/main/lib/desktop/__tests__/freefallControlSocket.test.cjs
 */
'use strict';

import { test, expect, vi } from 'vitest';
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { call, DEFAULT_SOCKET } = require('../freefallControlSocket.cjs');

class FakeSock extends PassThrough {
  constructor(onWrite) { super(); this.written = []; this.isDestroyed = false; this.onWrite = onWrite; }
  write(d) { this.written.push(d); if (this.onWrite) setTimeout(() => this.onWrite(this), 0); return true; }
  destroy() { this.isDestroyed = true; return this; }
  feed(buf) { PassThrough.prototype.write.call(this, buf); }
}
function fakeSock(onWrite) { return new FakeSock(onWrite); }
const reply = (line) => (s) => s.feed(Buffer.from(line));
const run = (onWrite, extra = {}) => {
  const sock = fakeSock(onWrite);
  const connect = vi.fn(() => sock);
  return { sock, connect, p: call('run_task', { text: 'hi', mode: 'guide' }, { connect, ...extra }) };
};

test('request line, default path, value', async () => {
  const { sock, connect, p } = run(reply('{"value":{"task_id":"t1"}}\n'));
  expect(await p).toEqual({ task_id: 't1' });
  expect(sock.written).toHaveLength(1);
  expect(sock.written[0].endsWith('\n')).toBe(true);
  expect(JSON.parse(sock.written[0])).toEqual({ op: 'run_task', text: 'hi', mode: 'guide' });
  expect(connect).toHaveBeenCalledWith(path.join(os.homedir(), '.freefall', 'control-8765.sock'));
  expect(DEFAULT_SOCKET.endsWith('control-8765.sock')).toBe(true);
  expect(sock.isDestroyed).toBe(true);
});

test('error carries text', async () => {
  await expect(run(reply('{"error":"mode not granted"}\n')).p).rejects.toThrow('mode not granted');
});

test('offline and empty response -> brain-not-running', async () => {
  await expect(run(reply('{"offline":true}\n')).p).rejects.toMatchObject({ reason: 'brain-not-running' });
  await expect(run(reply('{}\n')).p).rejects.toMatchObject({ reason: 'brain-not-running' });
});

test('non-JSON and early close -> bad-response', async () => {
  await expect(run(reply('nope\n')).p).rejects.toMatchObject({ reason: 'bad-response' });
  await expect(run(async (s) => { s.feed(Buffer.from('{"val')); await new Promise((r) => setTimeout(r, 0)); s.emit('close'); }).p).rejects.toMatchObject({ reason: 'bad-response' });
});

test('timeout destroys the socket', async () => {
  const { sock, p } = run(null, { timeoutMs: 20 });
  await expect(p).rejects.toMatchObject({ reason: 'timeout' });
  expect(sock.isDestroyed).toBe(true);
});

test('connect errors -> brain-not-running', async () => {
  for (const code of ['ENOENT', 'ECONNREFUSED', 'EPERM', 'EACCES']) {
    const { p } = run((s) => s.emit('error', Object.assign(new Error(code), { code })));
    await expect(p).rejects.toMatchObject({ reason: 'brain-not-running' });
  }
  await expect(call('tasks', {}, { connect: () => { throw new Error('ENOENT'); } })).rejects.toMatchObject({ reason: 'brain-not-running' });
});

test('args.op cannot override op', async () => {
  const sock = fakeSock(reply('{"value":1}\n'));
  await call('tasks', { op: 'stop', x: 1 }, { connect: () => sock });
  expect(JSON.parse(sock.written[0])).toEqual({ op: 'tasks', x: 1 });
});

test('multi-byte char split across chunks decodes intact', async () => {
  const bytes = Buffer.from('{"value":"\u00e9"}\n', 'utf8');
  const i = bytes.indexOf(0xc3);
  const sock = fakeSock((s) => { s.feed(bytes.subarray(0, i + 1)); s.feed(bytes.subarray(i + 1)); });
  const v = await call('tasks', {}, { connect: () => sock });
  expect(v).toBe('\u00e9');
  expect(v).not.toContain('\ufffd');
});
