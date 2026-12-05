'use strict';
import { describe, it, expect } from 'vitest';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { capture, RECORDING_PROFILE_DIR } = require('../capture.cjs');
const { usePlaywrightCache, havePlaywright } = require('./playwrightTestEnv.cjs');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'capsi-'));
const enc = async () => Buffer.alloc(10);
const ffprobe = () => ({ status: 0, stdout: '6.000\n', stderr: '' });
function ffmpeg(args) {
  if (args.includes('-version') || args[args.length - 1] === '-') return { status: 0, stderr: '' };
  fs.writeFileSync(args[args.length - 1], Buffer.alloc(10));
  return { status: 0, stderr: '' };
}

// A page whose url / password field follow `state` (mutable, so a test can "sign in" mid-wait).
function fakePage(state, log) {
  return {
    setDefaultTimeout() {},
    async goto(u) { (log.gotos ||= []).push(u); if (state.onGoto) state.onGoto(u); if (state.gotoFailAt && log.gotos.length === state.gotoFailAt) throw new Error(state.gotoErr || 'net::ERR_FAILED'); },
    async waitForTimeout() {},
    async evaluate(_fn, arg) { if (Array.isArray(arg)) (log.banners ||= []).push(arg[1]); },
    async screenshot() { return Buffer.alloc(10); },
    url: () => state.url,
    isClosed: () => !!state.pageClosed,
    locator: (sel) => ({ first: () => ({ isVisible: async () => sel.includes('password') && !!state.password, boundingBox: async () => null, scrollIntoViewIfNeeded: async () => {}, click: async () => { if (state.onClick) state.onClick(state); } }) }),
    video: () => ({ path: async () => state.webm }),
  };
}
function fakePw(state, log = {}) {
  const clipBrowser = {
    async newContext(o) {
      (log.clipContexts ||= []).push(o);
      state.webm = path.join(o.recordVideo.dir, 'r.webm');
      const p = fakePage({ ...state }, {});
      p.video = () => ({ path: async () => state.webm });
      return { newPage: async () => p, close: async () => { fs.writeFileSync(state.webm, 'w'); } };
    },
  };
  return {
    chromium: {
      launch: async (o) => { (log.launches ||= []).push(o); const p = fakePage(state, log); return { newPage: async () => p, newContext: clipBrowser.newContext, close: async () => {} }; },
      launchPersistentContext: async (dir, o) => {
        (log.persistent ||= []).push({ dir, ...o });
        if (state.launchFail) throw new Error(state.launchErr || 'no chrome');
        if (!o.headless && state.headedHook) state.headedHook();
        const page = fakePage(state, log);
        const handlers = [];
        const ctx = {
          pages: () => [page],
          on: (ev, fn) => { if (ev === 'close') handlers.push(fn); },
          browser: () => clipBrowser,
          storageState: async () => ({ cookies: [{ name: 'sid', value: 'x' }], origins: [] }),
          close: async () => { (log.closes ||= []).push(o.headless ? 'headless' : 'headed'); handlers.forEach((f) => f()); },
        };
        state.ctx = ctx;
        return ctx;
      },
    },
  };
}
const base = (state, log, extra = {}) => ({ url: 'http://app.test/', outDir: tmp(), profileDir: path.join(tmp(), 'profile'), loadPlaywright: () => fakePw(state, log), encode: enc, pollMs: 0, env: { DISPLAY: ':0' }, platform: 'linux', onWaiting: () => {}, ...extra });

describe('capture signIn', () => {
  it('exports the kept profile dir', () => {
    expect(RECORDING_PROFILE_DIR).toBe(path.join(os.homedir(), '.claude', 'session-manager', 'recording-browser'));
  });
  it('omitted signIn keeps today: launch, no profile, no detection', async () => {
    const log = {};
    const r = await capture({ ...base({ url: 'http://evil.test/login', password: true }, log), signIn: undefined });
    expect(r.items).toHaveLength(1);
    expect(log.persistent).toBeUndefined();
    expect(log.launches).toEqual([{ headless: true }]);
  });
  it('already signed in: headless kept profile, no window, www + https redirect is not sign-in', async () => {
    for (const fin of ['https://www.app.test/home', 'http://app.test/']) {
      const log = {};
      const opts = base({ url: fin }, log, { signIn: true });
      const r = await capture(opts);
      expect(r.items).toHaveLength(1);
      expect(log.persistent).toEqual([{ dir: opts.profileDir, headless: true, viewport: { width: 1280, height: 720 } }]);
      expect((fs.statSync(opts.profileDir).mode & 0o777)).toBe(0o700);
      expect(r).not.toHaveProperty('cookies');
      expect(JSON.stringify(r)).not.toMatch(/sid|storage|cookie/i);
    }
  });
  it('sign-in then capture: headed window, banner, waits for 3 done polls, renavigates, records in that context', async () => {
    const log = {};
    const waiting = [];
    let polls = 0;
    const state = { url: 'https://idp.test/login', password: true };
    state.headedHook = () => {
      const orig = state.ctx;
      void orig;
    };
    const opts = base(state, log, { signIn: true, signInTimeoutMs: 60000, onWaiting: (w) => waiting.push(w), shots: [{}, { kind: 'clip' }], encode: undefined, ffmpeg, ffprobe });
    // first headed poll: still on IdP; afterwards the human finished (email-first page has no password but wrong host first)
    state.onGoto = () => {};
    const origEval = null; void origEval;
    const p = capture(opts);
    // flip to signed in after the headed window opens
    const iv = setInterval(() => { if (log.persistent && log.persistent.length === 2 && ++polls > 2) { state.url = 'http://app.test/dash'; state.password = false; clearInterval(iv); } }, 1);
    const r = await p;
    expect(log.persistent.map((x) => x.headless)).toEqual([true, false]);
    expect(waiting).toEqual([{ url: 'http://app.test/', timeoutMs: 60000 }]);
    expect(log.banners[0]).toBe('Session Manager is waiting for a one-time sign-in that is not recorded.');
    expect(log.closes).toEqual(['headless', 'headed']); // headed closed only after recording
    expect(log.gotos[log.gotos.length - 2]).toBe('http://app.test/'); // renavigated before recording
    expect(r.items.map((i) => i.kind)).toEqual(['image', 'clip']);
    expect(log.clipContexts[0].storageState).toEqual({ cookies: [{ name: 'sid', value: 'x' }], origins: [] });
    expect(log.persistent.every((x) => !('recordVideo' in x))).toBe(true);
    expect(JSON.stringify(r)).not.toMatch(/sid|storageState|cookie/i);
  });
  it('an email-first step (no password, auth path on target host) is not done -> times out', async () => {
    const log = {};
    const state = { url: 'http://app.test/', password: true };
    state.headedHook = () => { state.url = 'https://app.test/login/identifier'; state.password = false; };
    const r = await capture(base(state, log, { signIn: true, signInTimeoutMs: 30, pollMs: 5 }));
    expect(r).toEqual({ error: 'sign-in timed out' });
    expect(fs.readdirSync(base(state, {}).outDir)).toEqual([]);
  });
  it('no display returns no-display and captures nothing; a public page captures with no display', async () => {
    const r = await capture(base({ url: 'https://idp.test/', password: false }, {}, { signIn: true, env: {} }));
    expect(r).toEqual({ error: 'no-display' });
    const ok = await capture(base({ url: 'http://app.test/' }, {}, { signIn: true, env: {} }));
    expect(ok.items).toHaveLength(1);
  });
  it('window closed returns sign-in window closed', async () => {
    const state = { url: 'https://idp.test/', password: true };
    state.headedHook = () => { setTimeout(() => { state.pageClosed = true; }, 5); };
    const r = await capture(base(state, {}, { signIn: true, pollMs: 2 }));
    expect(r).toEqual({ error: 'sign-in window closed' });
  });
  it('launch failure returns browser-launch-failed without throwing', async () => {
    const r = await capture(base({ url: 'http://app.test/', launchFail: true }, {}, { signIn: true }));
    expect(r).toEqual({ error: 'browser-launch-failed: no chrome' });
  });
  it('signIn:false uses a fresh context and skips a sign-in screen', async () => {
    const log = {};
    const r = await capture(base({ url: 'http://app.test/', password: true }, log, { signIn: false }));
    expect(r).toEqual({ skipped: 'sign-in-required' });
    expect(log.persistent).toBeUndefined();
    const r2 = await capture(base({ url: 'http://app.test/' }, {}, { signIn: false }));
    expect(r2.items).toHaveLength(1);
  });
  it('a live lock returns recording-profile-in-use; a dead-pid lock is reclaimed', async () => {
    const opts = base({ url: 'http://app.test/' }, {}, { signIn: true });
    fs.mkdirSync(opts.profileDir, { recursive: true });
    const lock = path.join(opts.profileDir, '.sm-recording.lock');
    fs.writeFileSync(lock, String(process.pid));
    expect(await capture(opts)).toEqual({ error: 'recording-profile-in-use' });
    expect(fs.existsSync(lock)).toBe(true);
    fs.writeFileSync(lock, '999999999');
    expect((await capture(opts)).items).toHaveLength(1);
    expect(fs.existsSync(lock)).toBe(false);
    expect(fs.existsSync(`${opts.profileDir}.lock`)).toBe(false);
  });
  it('a failing profile mkdir returns browser-launch-failed', async () => {
    const f = path.join(tmp(), 'file');
    fs.writeFileSync(f, 'x');
    const log = {};
    const r = await capture(base({ url: 'http://app.test/' }, log, { signIn: true, profileDir: path.join(f, 'profile') }));
    expect(r.error).toMatch(/^browser-launch-failed: /);
    expect(log.persistent).toBeUndefined();
  });
  it.skipIf(process.getuid && process.getuid() === 0)('a non-EEXIST lock error returns browser-launch-failed and leaves no lock', async () => {
    const opts = base({ url: 'http://app.test/' }, {}, { signIn: true });
    fs.mkdirSync(opts.profileDir, { recursive: true, mode: 0o500 });
    fs.chmodSync(opts.profileDir, 0o500);
    try {
      const r = await capture(opts);
      expect(r.error).toMatch(/^browser-launch-failed: /);
    } finally { fs.chmodSync(opts.profileDir, 0o700); }
    expect(fs.existsSync(path.join(opts.profileDir, '.sm-recording.lock'))).toBe(false);
  });
  it('a failing first headless goto returns page-load-failed, closes the context, releases the lock', async () => {
    const log = {};
    const opts = base({ url: 'http://app.test/', gotoFailAt: 1 }, log, { signIn: true });
    expect(await capture(opts)).toEqual({ error: 'page-load-failed: net::ERR_FAILED' });
    expect(log.closes).toEqual(['headless']);
    expect(fs.existsSync(path.join(opts.profileDir, '.sm-recording.lock'))).toBe(false);
  });
  it('page-load-failed keeps only the first line of a multi-line Call log message', async () => {
    const gotoErr = 'page.goto: net::ERR_NAME_NOT_RESOLVED at http://app.test/\nCall log:\n  - navigating to "http://app.test/", waiting until "load"';
    expect(await capture(base({ url: 'http://app.test/', gotoFailAt: 1, gotoErr }, {}, { signIn: true }))).toEqual({ error: 'page-load-failed: page.goto: net::ERR_NAME_NOT_RESOLVED at http://app.test/' });
  });
  it('browser-launch-failed keeps only the first line of a multi-line Call log message', async () => {
    const launchErr = 'browserType.launchPersistentContext: Executable doesn\'t exist\nCall log:\n  - <launching> /x/chrome';
    expect(await capture(base({ url: 'http://app.test/', launchFail: true, launchErr }, {}, { signIn: true }))).toEqual({ error: 'browser-launch-failed: browserType.launchPersistentContext: Executable doesn\'t exist' });
  });
  it('a first line over 300 characters is cut to 300', async () => {
    const launchErr = 'x'.repeat(400) + '\nCall log:';
    expect(await capture(base({ url: 'http://app.test/', launchFail: true, launchErr }, {}, { signIn: true }))).toEqual({ error: `browser-launch-failed: ${'x'.repeat(300)}` });
  });
  it('a leading-newline message uses its first non-empty line; a blank one uses unknown error', async () => {
    expect(await capture(base({ url: 'http://app.test/', launchFail: true, launchErr: '\n  real cause\nCall log:' }, {}, { signIn: true }))).toEqual({ error: 'browser-launch-failed: real cause' });
    expect(await capture(base({ url: 'http://app.test/', launchFail: true, launchErr: '\n \n' }, {}, { signIn: true }))).toEqual({ error: 'browser-launch-failed: unknown error' });
  });
  it('a failing re-navigation after sign-in returns page-load-failed', async () => {
    const log = {};
    const state = { url: 'https://idp.test/login', password: true, gotoFailAt: 3 };
    state.headedHook = () => { state.url = 'http://app.test/dash'; state.password = false; };
    const opts = base(state, log, { signIn: true });
    expect(await capture(opts)).toEqual({ error: 'page-load-failed: net::ERR_FAILED' });
    expect(log.closes).toEqual(['headless', 'headed']);
    expect(fs.existsSync(path.join(opts.profileDir, '.sm-recording.lock'))).toBe(false);
  });
  it('a clip click that does not navigate keeps finalUrl and adds no clickUrl', async () => {
    const r = await capture(base({ url: 'http://app.test/', onClick: () => {} }, {}, { shots: [{ kind: 'clip', click: '#tab' }], encode: undefined, ffmpeg, ffprobe }));
    expect(r.items[0]).toMatchObject({ finalUrl: 'http://app.test/', passwordField: false, clicked: true });
    expect(r.items[0]).not.toHaveProperty('clickUrl');
  });
  it('a clip click that navigates to a password page reads finalUrl before the click and adds clickUrl', async () => {
    const onClick = (s) => { s.url = 'https://idp.test/login'; s.password = true; };
    const r = await capture(base({ url: 'http://app.test/', onClick }, {}, { shots: [{ kind: 'clip', click: '#signin' }], encode: undefined, ffmpeg, ffprobe }));
    expect(r.items[0]).toMatchObject({ finalUrl: 'http://app.test/', passwordField: true, clickUrl: 'https://idp.test/login', clicked: true });
  });
});

usePlaywrightCache();
describe.skipIf(!havePlaywright())('capture signIn (real Chromium)', () => {
  it('a persistent cookie survives across captures and reaches clip contexts', async () => {
    const seen = [];
    const server = http.createServer((req, res) => {
      seen.push(req.headers.cookie || '');
      res.setHeader('set-cookie', 'sid=keep; Max-Age=3600; Path=/');
      res.setHeader('content-type', 'text/html');
      res.end('<html><body><h1>hi</h1></body></html>');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${server.address().port}/`;
    const profileDir = path.join(tmp(), 'profile');
    try {
      const r1 = await capture({ url, outDir: tmp(), profileDir, signIn: true, shots: [{}] });
      expect(r1.items).toHaveLength(1);
      seen.length = 0;
      const r2 = await capture({ url, outDir: tmp(), profileDir, signIn: true, shots: [{}, { kind: 'clip', durationS: 2 }], ffmpeg, ffprobe });
      expect(r2.dropped).toEqual([]);
      expect(seen.filter((c) => c.includes('sid=keep')).length).toBeGreaterThanOrEqual(2);
      expect(seen.every((c) => c.includes('sid=keep'))).toBe(true);
    } finally {
      server.close();
    }
  }, 90000);
});
