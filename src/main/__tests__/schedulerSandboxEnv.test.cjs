'use strict';
// The job sandbox sets NODE_USE_ENV_PROXY=1; tests/setup/schedulerSandbox.cjs must scrub it
// so spawned node children do not print an UNDICI-EHPA warning on stderr.
// It also makes a vi.waitFor without a limit wait 10 s, so a loaded machine does not fail it.
// vitest globals (describe/it/expect/vi)
const { spawnSync } = require('node:child_process');

describe('scheduler sandbox env scrub', () => {
  it('NODE_USE_ENV_PROXY is unset inside a test', () => {
    expect(process.env.NODE_USE_ENV_PROXY).toBeUndefined();
  });
  it('a spawned node child prints empty stderr', () => {
    const r = spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},10)'], { env: process.env, encoding: 'utf8' });
    expect(r.stderr).toBe('');
  });
});

describe('vi.waitFor default limit', () => {
  it.each([
    ['no options', []],
    ['only an interval', [{ interval: 20 }]],
  ])('waits past 1 second with %s', async (_name, args) => {
    const start = Date.now();
    await vi.waitFor(() => expect(Date.now() - start).toBeGreaterThan(1200), ...args);
  });
  it.each([
    ['a number', 200],
    ['{ timeout }', { timeout: 200 }],
  ])('keeps a 200 ms limit given as %s', async (_name, limit) => {
    const start = Date.now();
    await expect(vi.waitFor(() => { throw new Error('never true'); }, limit)).rejects.toThrow('never true');
    expect(Date.now() - start).toBeLessThan(1000);
  });
});
