import { describe, it, expect } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { installBootLogTee } = require('../lib/process/bootLogTee.cjs');

function fakeStream() {
  const seen = [];
  return { seen, write(chunk) { seen.push(String(chunk)); return true; } };
}

function setup(env) {
  const stdout = fakeStream();
  const stderr = fakeStream();
  const origOut = stdout.write;
  const origErr = stderr.write;
  installBootLogTee(env, { stdout, stderr });
  return { stdout, stderr, origOut, origErr };
}

describe('installBootLogTee', () => {
  it('appends both streams to the file and still forwards', () => {
    const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bootlogtee-')), 'main-stdout.log');
    const { stdout, stderr } = setup({ SM_E2E: '1', SM_E2E_BOOT_LOG: log });
    stdout.write('out line\n');
    stderr.write(Buffer.from('err line\n'));
    expect(stdout.seen).toEqual(['out line\n']);
    expect(stderr.seen).toEqual(['err line\n']);
    expect(fs.readFileSync(log, 'utf8')).toBe('out line\nerr line\n');
  });

  it.each([
    ['SM_E2E unset', { SM_E2E_BOOT_LOG: '/tmp/x.log' }],
    ['path unset', { SM_E2E: '1' }],
    ['path empty', { SM_E2E: '1', SM_E2E_BOOT_LOG: '' }],
    ['path relative', { SM_E2E: '1', SM_E2E_BOOT_LOG: 'rel/x.log' }],
  ])('is a no-op when %s', (_n, env) => {
    const { stdout, stderr, origOut, origErr } = setup(env);
    expect(stdout.write).toBe(origOut);
    expect(stderr.write).toBe(origErr);
  });

  it('an unopenable path does not throw and still forwards', () => {
    const stdout = fakeStream();
    const stderr = fakeStream();
    expect(() => installBootLogTee({ SM_E2E: '1', SM_E2E_BOOT_LOG: '/nonexistent-dir-xyz/sub/a.log' }, { stdout, stderr })).not.toThrow();
    expect(() => stdout.write('hi\n')).not.toThrow();
    expect(stdout.seen).toEqual(['hi\n']);
  });
});
