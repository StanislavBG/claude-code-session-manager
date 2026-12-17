/**
 * freefallControlSocket.test.cjs — newline-JSON control socket with a fake connect.
 * Run: timeout 120 npx vitest run src/main/lib/desktop/__tests__/freefallControlSocket.test.cjs
 */
'use strict';

import { test, expect, vi } from 'vitest';
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { call, DEFAULT_SOCKET } = require('../freefallControlSocket.cjs');

function fakeSock(onWrite) {
  const s = new EventEmitter();
  s.written = [];
  s.destroyed = false;
  s.write = (d) => { s.written.push(d); if (onWrite) setTimeout(() => onWrite(s), 0); };
  s.destroy = () => { s.destroyed = true; };
  return s;
}
const reply = (line) => (s) => s.emit('data', Buffer.from(line));
const run = (onWrite, extra = {}) => {
  const sock = fakeSock(onWrite);
  const connect = vi.fn(() => sock);
  return { sock, connect, p: call('run_task', { text: 'hi', mode: 'guide' }, { connect, ...extra }) };
};

test('request line, default path, value', async () => {
  const { sock, connect, p } = run(reply('{"value":{"task_id":"t1"}}\n'));
  expect(await p).toEqual({ task_id: 't1' });
  expect(sock.written).toEqual(['{"op":"run_task","text":"hi","mode":"guide"}\n']);
  expect(connect).toHaveBeenCalledWith(path.join(os.homedir(), '.freefall', 'control-8765.sock'));
  expect(DEFAULT_SOCKET.endsWith('control-8765.sock')).toBe(true);
  expect(sock.destroyed).toBe(true);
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
  await expect(run((s) => { s.emit('data', Buffer.from('{"val')); s.emit('close'); }).p).rejects.toMatchObject({ reason: 'bad-response' });
});

test('timeout destroys the socket', async () => {
  const { sock, p } = run(null, { timeoutMs: 20 });
  await expect(p).rejects.toMatchObject({ reason: 'timeout' });
  expect(sock.destroyed).toBe(true);
});

test('connect errors -> brain-not-running', async () => {
  for (const code of ['ENOENT', 'ECONNREFUSED', 'EPERM', 'EACCES']) {
    const { p } = run((s) => s.emit('error', Object.assign(new Error(code), { code })));
    await expect(p).rejects.toMatchObject({ reason: 'brain-not-running' });
  }
  await expect(call('tasks', {}, { connect: () => { throw new Error('ENOENT'); } })).rejects.toMatchObject({ reason: 'brain-not-running' });
});
