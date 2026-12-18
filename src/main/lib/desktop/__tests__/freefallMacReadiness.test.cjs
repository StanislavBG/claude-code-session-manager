import { test, expect } from 'vitest';
const { readMacReadiness } = require('../freefallMacReadiness.cjs');

const HOME = '/fx/home';
const RD_PATH = '/fx/home/Library/Application Support/Freefall/readiness.json';
const LAUNCH = 'Wed Dec 16 10:00:00 2026';
const launchMs = Date.parse(LAUNCH);

function rdJson(over = {}) {
  return JSON.stringify({ version: 1, checked_at: new Date(launchMs + 60000).toISOString(), screen_recording: true, accessibility: true, microphone: 'granted', ...over });
}

function fx({ running = true, prefs = { onboarded: '1', provider: 'Local', model: 'qwen' }, readiness = rdJson() } = {}) {
  const reads = [];
  return {
    reads,
    opts: {
      platform: 'darwin',
      home: HOME,
      readFile: async (p) => { reads.push(p); if (readiness === null) throw new Error('ENOENT'); return readiness; },
      execFile: async (cmd, args) => {
        if (cmd === 'pgrep') { if (!running) throw new Error('exit 1'); return '4242\n'; }
        if (cmd === 'ps') return `${LAUNCH}\n`;
        if (cmd === 'defaults') {
          const v = prefs[args[2]];
          if (v === undefined) throw new Error('exit 1');
          return `${v}\n`;
        }
        throw new Error('unexpected');
      },
    },
  };
}
const codes = (r) => r.problems.map((p) => p.code);

test('non-darwin returns null', async () => {
  expect(await readMacReadiness({ platform: 'linux' })).toBeNull();
  expect(await readMacReadiness({ platform: 'win32' })).toBeNull();
});

test('running + fresh → ready', async () => {
  const f = fx();
  const r = await readMacReadiness(f.opts);
  expect(r).toMatchObject({ ready: true, running: true, onboarded: true, accessibility: true, screenRecording: true, provider: 'Local', providerLocal: true, model: 'qwen', launchedAt: launchMs, problems: [] });
  expect(f.reads).toEqual([RD_PATH]);
});

test('running + stale', async () => {
  const r = await readMacReadiness(fx({ readiness: rdJson({ checked_at: new Date(launchMs - 1000).toISOString() }) }).opts);
  expect(codes(r)).toEqual(['readiness-stale']);
  expect(r.ready).toBe(false);
});

test('not running: app-not-running, stale not evaluated', async () => {
  const r = await readMacReadiness(fx({ running: false, readiness: rdJson({ checked_at: '2000-01-01T00:00:00Z' }) }).opts);
  expect(codes(r)).toEqual(['app-not-running']);
  expect(r.launchedAt).toBeNull();
});

test('every problem code with a one-sentence fix', async () => {
  const r = await readMacReadiness(fx({ prefs: { onboarded: '0', provider: 'Demo' }, readiness: rdJson({ accessibility: false, screen_recording: false }) }).opts);
  expect(codes(r).sort()).toEqual(['accessibility-off', 'demo-provider', 'onboarding-incomplete', 'screen-recording-off']);
  expect(r.providerLocal).toBe(false);
  expect(r.model).toBeNull();
  const u = await readMacReadiness(fx({ running: false, readiness: null }).opts);
  expect(codes(u)).toEqual(['app-not-running', 'readiness-unreadable']);
  for (const p of [...r.problems, ...u.problems]) expect(p.fix).toMatch(/^[A-Z].*\.$/);
});

test('missing onboarded key → unknown, onboarding-incomplete', async () => {
  const r = await readMacReadiness(fx({ prefs: { provider: 'OpenAI' } }).opts);
  expect(r.onboarded).toBeNull();
  expect(codes(r)).toEqual(['onboarding-incomplete']);
});

test('unreadable readiness.json: bad JSON, wrong version, missing key', async () => {
  for (const bad of ['{nope', rdJson({ version: 2 }), JSON.stringify({ version: 1, checked_at: 'x', accessibility: true, microphone: 'g' })]) {
    const r = await readMacReadiness(fx({ readiness: bad }).opts);
    expect(codes(r)).toEqual(['readiness-unreadable']);
    expect(r.ready).toBe(false);
  }
});

test('never throws when execFile/readFile throw synchronously', async () => {
  const r = await readMacReadiness({ platform: 'darwin', home: HOME, readFile: () => { throw new Error('x'); }, execFile: () => { throw new Error('y'); } });
  expect(r.ready).toBe(false);
  expect(codes(r)).toContain('readiness-unreadable');
});
