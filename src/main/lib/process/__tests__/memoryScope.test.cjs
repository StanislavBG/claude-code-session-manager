import { describe, it, expect, beforeEach } from 'vitest';

const ms = require('../memoryScope.cjs');

const present = { existsSync: () => true };

describe('memoryLimitsFor', () => {
  it('defaults to 45% of RAM capped at 10240', () => {
    expect(ms.memoryLimitsFor({ totalRamMb: 16000, env: {} })).toEqual({
      memoryMaxMb: 7200, memoryHighMb: 6120, swapMaxMb: 4096,
    });
    expect(ms.memoryLimitsFor({ totalRamMb: 64000, env: {} }).memoryMaxMb).toBe(10240);
  });
  it('honours SM_JOB_MEMORY_MAX_MB', () => {
    expect(ms.memoryLimitsFor({ totalRamMb: 16000, env: { SM_JOB_MEMORY_MAX_MB: '2000' } })).toEqual({
      memoryMaxMb: 2000, memoryHighMb: 1700, swapMaxMb: 4096,
    });
  });
  it('returns null when disabled with 0', () => {
    expect(ms.memoryLimitsFor({ totalRamMb: 16000, env: { SM_JOB_MEMORY_MAX_MB: '0' } })).toBeNull();
  });
});

describe('wrapInMemoryScope', () => {
  it('builds the exact argv', () => {
    const out = ms.wrapInMemoryScope({
      command: '/bin/claude', args: ['-p', 'x y'], unit: 'sm job/1',
      limits: { memoryMaxMb: 100, memoryHighMb: 85, swapMaxMb: 4096 },
    });
    expect(out).toEqual({
      command: 'systemd-run',
      args: ['--user', '--scope', '--quiet', '--collect', '--unit=sm-job-1.scope',
        '-p', 'MemoryHigh=85M', '-p', 'MemoryMax=100M', '-p', 'MemorySwapMax=4G',
        '-p', 'OOMPolicy=continue', '--', '/bin/claude', '-p', 'x y'],
    });
  });
  it('uses systemdRunPath and sanitizes the unit', () => {
    const out = ms.wrapInMemoryScope({
      command: 'c', unit: 'a b@c', systemdRunPath: '/usr/bin/systemd-run',
      limits: { memoryMaxMb: 1, memoryHighMb: 0, swapMaxMb: 0 },
    });
    expect(out.command).toBe('/usr/bin/systemd-run');
    expect(out.args).toContain('--unit=a-b-c.scope');
  });
});

describe('scheduler job caps', () => {
  it('names a 6 GB soft and 10 GB hard cap', () => {
    expect(ms.JOB_MEMORY_HIGH_MB).toBe(6144);
    expect(ms.JOB_MEMORY_MAX_MB).toBe(10240);
  });
  it('schedulerJobMemoryLimits defaults to the named caps', () => {
    expect(ms.schedulerJobMemoryLimits({ env: {} })).toEqual({
      memoryMaxMb: 10240, memoryHighMb: 6144, swapMaxMb: 4096,
    });
  });
  it('SM_JOB_MEMORY_MAX_MB still overrides and 0 disables', () => {
    expect(ms.schedulerJobMemoryLimits({ env: { SM_JOB_MEMORY_MAX_MB: '2000' } })).toEqual({
      memoryMaxMb: 2000, memoryHighMb: 1700, swapMaxMb: 4096,
    });
    expect(ms.schedulerJobMemoryLimits({ env: { SM_JOB_MEMORY_MAX_MB: '0' } })).toBeNull();
  });
  it('puts MemoryHigh=6G and MemoryMax=10G in the systemd-run argv', () => {
    const out = ms.wrapInMemoryScope({
      command: 'claude', args: ['-p'], unit: 'sm-job-x', limits: ms.schedulerJobMemoryLimits({ env: {} }),
    });
    expect(out.command).toBe('systemd-run');
    expect(out.args).toEqual(expect.arrayContaining(['MemoryHigh=6G', 'MemoryMax=10G']));
    expect(out.args[out.args.indexOf('MemoryHigh=6G') - 1]).toBe('-p');
    expect(out.args[out.args.indexOf('MemoryMax=10G') - 1]).toBe('-p');
  });
});

describe('scopeSupported', () => {
  beforeEach(() => ms._resetScopeSupportCache());
  it('is true when probe exits 0, and caches', () => {
    let calls = 0;
    const spawnSync = () => { calls++; return { status: 0 }; };
    const d = { platform: 'linux', spawnSync, fs: present, env: { PATH: '/usr/bin' } };
    expect(ms.scopeSupported(d)).toBe(true);
    expect(ms.scopeSupported(d)).toBe(true);
    expect(calls).toBe(1);
  });
  it('is false off Linux', () => {
    expect(ms.scopeSupported({ platform: 'darwin', spawnSync: () => ({ status: 0 }), fs: present, env: { PATH: '/x' } })).toBe(false);
  });
  it('is false when systemd-run is not on PATH', () => {
    expect(ms.scopeSupported({ platform: 'linux', spawnSync: () => ({ status: 0 }), fs: { existsSync: () => false }, env: { PATH: '/x' } })).toBe(false);
  });
  it('is false when the probe fails', () => {
    expect(ms.scopeSupported({ platform: 'linux', spawnSync: () => ({ status: 1 }), fs: present, env: { PATH: '/x' } })).toBe(false);
  });
});

describe('stopScope', () => {
  const mkChild = () => {
    const c = { handlers: {}, unrefed: 0 };
    c.on = (ev, fn) => { c.handlers[ev] = fn; return c; };
    c.unref = () => { c.unrefed += 1; };
    return c;
  };
  it('spawns detached --no-block stop on the sanitized scope and unrefs', () => {
    const child = mkChild();
    let seen;
    expect(ms.stopScope('a b', { spawn: (c, a, o) => { seen = [c, a, o]; return child; } })).toBeUndefined();
    expect(seen).toEqual(['systemctl', ['--user', 'stop', '--no-block', 'a-b.scope'], { stdio: 'ignore', detached: true }]);
    expect(child.unrefed).toBe(1);
  });
  it('attaches an error listener that swallows spawn errors', () => {
    const child = mkChild();
    ms.stopScope('u', { spawn: () => child });
    expect(typeof child.handlers.error).toBe('function');
    expect(() => child.handlers.error(new Error('ENOENT'))).not.toThrow();
  });
  it('never throws when spawn throws synchronously', () => {
    expect(() => ms.stopScope('u', { spawn: () => { throw new Error('boom'); } })).not.toThrow();
  });
});

describe('scopeOomUnknown', () => {
  const gone = { unit: 'u', eventsRead: false, oomKills: 0 };
  it('is true only for a SIGKILL death whose memory.events could not be read', () => {
    expect(ms.scopeOomUnknown(gone, 137)).toBe(true);
    expect(ms.scopeOomUnknown(gone, 143)).toBe(false);
    expect(ms.scopeOomUnknown(gone, 0)).toBe(false);
    expect(ms.scopeOomUnknown({ ...gone, eventsRead: true }, 137)).toBe(false);
    expect(ms.scopeOomUnknown({ ...gone, oomKills: 1 }, 137)).toBe(false);
    expect(ms.scopeOomUnknown({ ...gone, unit: null }, 137)).toBe(false);
    expect(ms.scopeOomUnknown(null, 137)).toBe(false);
  });
});

describe('wasScopeOomKilled', () => {
  const LINE = 'sm-job-x-1.scope: A process of this unit has been killed by the OOM killer.\n';
  /** Answers call i with replies[i] (the last one repeats): [error, stdout]. */
  const fake = (...replies) => {
    const calls = [];
    const execFile = (cmd, args, opts, cb) => {
      const [err, out] = replies[Math.min(calls.length, replies.length - 1)];
      calls.push({ cmd, args, opts });
      setImmediate(() => cb(err, out, ''));
    };
    return { calls, execFile };
  };
  const delaysMs = [1, 1];

  it('asks the user journal for the exact unit, with a timeout', async () => {
    const f = fake([null, LINE]);
    expect(await ms.wasScopeOomKilled('sm-job-x-1', { execFile: f.execFile, delaysMs })).toBe(true);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].cmd).toBe('journalctl');
    expect(f.calls[0].args).toEqual(expect.arrayContaining(['--user', 'USER_UNIT=sm-job-x-1.scope', 'MESSAGE_ID=fe6faa94e7774663a0da52717891d8ef']));
    expect(f.calls[0].opts.timeout).toBeGreaterThan(0);
    expect(f.calls[0].opts.timeout).toBeLessThanOrEqual(2000);
  });
  it('asks again when the line is not written yet', async () => {
    const f = fake([null, ''], [null, LINE]);
    expect(await ms.wasScopeOomKilled('sm-job-x-1', { execFile: f.execFile, delaysMs })).toBe(true);
    expect(f.calls).toHaveLength(2);
  });
  it('is false when the journal never names the unit', async () => {
    const f = fake([null, '']);
    expect(await ms.wasScopeOomKilled('sm-job-x-1', { execFile: f.execFile, delaysMs })).toBe(false);
    expect(f.calls).toHaveLength(3);
    expect(await ms.wasScopeOomKilled('sm-job-x-1', { execFile: fake([null, LINE.replace('x-1', 'x-12')]).execFile, delaysMs })).toBe(false);
  });
  it('is null without an answer, and does not ask again', async () => {
    const f = fake([new Error('timed out'), '']);
    expect(await ms.wasScopeOomKilled('u', { execFile: f.execFile, delaysMs })).toBeNull();
    expect(f.calls).toHaveLength(1);
  });
  it('never throws', async () => {
    expect(await ms.wasScopeOomKilled('u', { execFile: () => { throw new Error('boom'); }, delaysMs })).toBeNull();
  });
});
