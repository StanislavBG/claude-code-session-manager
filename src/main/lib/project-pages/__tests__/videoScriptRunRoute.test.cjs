/**
 * videoScriptRunRoute.test.cjs — POST /admin/project-home/videos/run
 * (lib/project-pages/videoScriptRunRoute.cjs) over the REAL videoScriptPress
 * store (tmp SM_SCHEDULER_HOME) and real videoPressLines; cwd resolution,
 * voices, job rows, launch and audit injected.
 *
 * Run: timeout 300 npx vitest run src/main/lib/project-pages/__tests__/videoScriptRunRoute.test.cjs
 */
'use strict';

import { test, expect, describe, beforeEach, afterEach, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const videoScriptPress = require('../videoScriptPress.cjs');
const { pressLines, parseScriptPress } = require('../videoPressLines.cjs');
const { BUILTIN_MACROS } = require('../../persona-macro/builtinMacros.cjs');
const { registerAdminRoute } = require('../videoScriptRunRoute.cjs');
const { registerAppAdminRoutes } = require('../../../adminRouteRegistry.cjs');

const ROUTE = 'POST /admin/project-home/videos/run';
const DEMO = BUILTIN_MACROS.find((m) => m.id === 'builtin-demo-video');

function fakeReq(body) {
  const req = new EventEmitter();
  req.setTimeout = () => {};
  req.destroy = () => {};
  setImmediate(() => {
    req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
    req.emit('end');
  });
  return req;
}

function fakeRes() {
  const res = new EventEmitter();
  res.status = null;
  res.body = null;
  res.writeHead = (s) => { res.status = s; };
  res.end = (b) => { res.body = JSON.parse(b); };
  return res;
}

let schedHome;
let prevSchedHome;
let cwd;
let audit;
let launches;
let launchImpl;
let rows;
let handler;
let n;

function register(extra = {}) {
  const handlers = new Map();
  registerAdminRoute({ registerRoute: (m, p, h) => handlers.set(`${m} ${p}`, h) }, {
    resolveCwd: (c) => (c === cwd ? { ok: true, cwd } : { ok: false, status: 400, error: 'cwd rejected: outside allowed roots' }),
    listVoices: () => ({ voices: [{ id: 'af_heart' }, { id: 'my-voice' }], errors: [] }),
    listJobRows: async () => rows,
    isTabBusy: () => false,
    appendAuditEvent: (k, f) => audit.push([k, f]),
    startExternalNewSession: async (p, opts) => { launches.push(p); return launchImpl(p, opts); },
    ...extra,
  });
  handler = handlers.get(ROUTE);
}

async function call(body) {
  const res = fakeRes();
  await handler(fakeReq(body), res);
  return res;
}

function switchOn() {
  videoScriptPress.setVideoScriptSwitch(cwd, true, { via: 'ui' });
}

function putJson(rel, value) {
  const f = path.join(cwd, 'session-manager-operations', rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(value));
}

const scriptSource = (extra = {}) => ({
  producer: 'new-epic-ui', macroId: 'builtin-demo-video', startedBy: { kind: 'script', route: '/admin/project-home/videos/run' }, ...extra,
});

/** A script-started entry with no run record: its dispatch and its Epic's own file. */
function putUnrecorded(id, source = {}) {
  putJson(`project-pages/videos/${id}/review/dispatch.json`, {
    entryId: id, macroId: 'builtin-demo-video', epicId: `epic-${id}`, slug: `slug-${id}`, stage: 'review',
    inputValues: {}, extraInstructions: 'Video kind: Project demo', dispatchedAt: new Date().toISOString(),
  });
  putJson(`prompt-sessions/epic-${id}.json`, {
    id: `epic-${id}`, cwd, status: 'active', createdAt: new Date().toISOString(), source: scriptSource(source),
  });
}

beforeEach(() => {
  prevSchedHome = process.env.SM_SCHEDULER_HOME;
  schedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vsrun-'));
  process.env.SM_SCHEDULER_HOME = schedHome;
  videoScriptPress._resetForTests();
  cwd = path.join(schedHome, 'proj');
  audit = [];
  launches = [];
  rows = [];
  n = 0;
  launchImpl = async () => { n += 1; return { ok: true, epicId: `epic-${n}`, entryId: `vid-${n}`, slug: `demo-video-build-${n}`, stage: null }; };
  register();
});

afterEach(() => {
  if (prevSchedHome === undefined) delete process.env.SM_SCHEDULER_HOME;
  else process.env.SM_SCHEDULER_HOME = prevSchedHome;
  videoScriptPress._resetForTests();
  fs.rmSync(schedHome, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe(ROUTE, () => {
  test('is registered by adminRouteRegistry.registerAppAdminRoutes', () => {
    const routes = [];
    registerAppAdminRoutes({ registerRoute: (m, p) => routes.push(`${m} ${p}`) });
    expect(routes).toContain(ROUTE);
  });

  test('switch off: 403 scripts_not_allowed naming the switch, nothing launched', async () => {
    const res = await call({ cwd, kind: 'Project demo' });
    expect(res.status).toBe(403);
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toBe('scripts_not_allowed');
    expect(res.body.reason).toContain('Scripts may run Demo Video');
    expect(res.body.reason).toContain('Project Home > Video');
    expect(res.body.reason).not.toMatch(/\n/);
    expect(launches).toEqual([]);
    expect(audit).toEqual([]);
  });

  test('switch turned off again refuses', async () => {
    switchOn();
    videoScriptPress.setVideoScriptSwitch(cwd, false, { via: 'ui' });
    const res = await call({ cwd, kind: 'Project demo' });
    expect(res.status).toBe(403);
    expect(launches).toEqual([]);
  });

  test.each([
    [{ kind: 'Nope' }],
    [{ kind: 'Blog post' }],
    [{ kind: 'Project demo', length: 15 }],
    [{ kind: 'Feature', target: 'x', focus: 'Review: approved' }],
    [{ kind: 'Project demo', externalRef: 'has space' }],
    [{ kind: 'Project demo', bogus: 1 }],
  ])('bad input %j: 400 one-line error, nothing launched', async (extra) => {
    switchOn();
    const res = await call({ cwd, ...extra });
    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
    expect(typeof res.body.error).toBe('string');
    expect(res.body.error).not.toMatch(/\n/);
    expect(launches).toEqual([]);
  });

  test('bad cwd and invalid JSON: 400', async () => {
    switchOn();
    expect((await call({ cwd: '/elsewhere', kind: 'Project demo' })).status).toBe(400);
    expect((await call('not json')).status).toBe(400);
    expect(launches).toEqual([]);
  });

  test('unknown voice: 400, nothing launched', async () => {
    switchOn();
    const res = await call({ cwd, kind: 'Project demo', voiceId: 'ghost-voice' });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('ghost-voice');
    expect(launches).toEqual([]);
  });

  test.each(['pending', 'held', 'running'])('a %s builtin-demo-video row for the cwd: the press still launches', async (status) => {
    switchOn();
    rows = [
      { slug: 'other-cwd', macroId: 'builtin-demo-video', cwd: '/other', status: 'running' },
      { slug: 'done-one', macroId: 'builtin-demo-video', cwd, status: 'completed' },
      { slug: 'busy-one', macroId: 'builtin-demo-video', cwd, status },
    ];
    const res = await call({ cwd, kind: 'Project demo' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, entryId: 'vid-1', epicId: 'epic-1' });
    expect(launches).toHaveLength(1);
  });

  test('ok: launches the press payload, records the run, one audit event', async () => {
    switchOn();
    rows = [{ slug: 'other', macroId: 'builtin-demo-video', cwd: '/other', status: 'running' }];
    const body = { kind: 'blog-post', target: 'posts/hello.md', length: 60, style: 'Fun', character: false, voiceId: 'my-voice', focus: 'Keep it short', reviewFirst: true };
    const res = await call({ cwd, ...body });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, entryId: 'vid-1', epicId: 'epic-1', slug: 'demo-video-build-1', stage: null });
    const cfg = parseScriptPress(body).cfg;
    expect(launches).toEqual([{
      cwd,
      agentName: 'sm',
      tag: DEMO.tag,
      title: DEMO.label,
      prompt: `${DEMO.prompt}\n\nAdditional instructions: ${[...pressLines(cfg), 'Script format: video-script/v1'].join('\n')}`,
      macroId: 'builtin-demo-video',
      via: 'script',
      startedBy: { kind: 'script', route: '/admin/project-home/videos/run' },
      reviewStage: true,
    }]);
    expect(launches[0].prompt).toContain('Video kind: Blog post');
    expect(launches[0].prompt).toContain('Voice: my-voice');
    const run = videoScriptPress.findScriptRun(cwd, { entryId: 'vid-1' });
    expect(run).toMatchObject({ entryId: 'vid-1', epicId: 'epic-1', slug: 'demo-video-build-1', kind: 'Blog post' });
    expect(audit).toHaveLength(1);
    expect(audit[0][0]).toBe('admin_video_script_run');
    expect(audit[0][1]).toMatchObject({ cwd, entryId: 'vid-1', epicId: 'epic-1' });
  });

  test('startedBy carries the caller; recorded in audit', async () => {
    switchOn();
    const caller = { pipeline: 'blog', runId: 'r1', step: 'video', attempt: 2 };
    const res = await call({ cwd, kind: 'Project demo', caller });
    expect(res.status).toBe(200);
    expect(launches[0].startedBy).toEqual({ kind: 'script', route: '/admin/project-home/videos/run', caller });
    expect(audit[0][1]).toMatchObject({ caller });
  });

  test('resolved chat adds fromEpicId/fromCwd', async () => {
    switchOn();
    register({
      startedByFromRequest: async ({ route, caller }) => ({ kind: 'script', route, caller, fromCwd: '/p', fromEpicId: 'ep-9' }),
    });
    const res = await call({ cwd, kind: 'Project demo', caller: { pipeline: 'x' } });
    expect(res.status).toBe(200);
    expect(launches[0].startedBy).toMatchObject({ fromCwd: '/p', fromEpicId: 'ep-9', caller: { pipeline: 'x' } });
    expect(audit[0][1]).toMatchObject({ fromEpicId: 'ep-9', caller: { pipeline: 'x' } });
  });

  test('ledger run carries caller and fromEpicId', async () => {
    switchOn();
    const caller = { pipeline: 'blog_publish', runId: 'r1' };
    register({
      startedByFromRequest: async ({ route, caller: c }) => ({ kind: 'script', route, caller: c, fromCwd: '/p', fromEpicId: 'ep-9' }),
    });
    const res = await call({ cwd, kind: 'Project demo', caller });
    expect(res.status).toBe(200);
    const run = videoScriptPress.findScriptRun(cwd, { entryId: 'vid-1' });
    expect(run).toMatchObject({ caller, fromEpicId: 'ep-9' });
  });

  test.each([[{ bogus: 1 }], [{ attempt: -1 }], ['str']])('invalid caller %j: 400, nothing launched', async (caller) => {
    switchOn();
    const res = await call({ cwd, kind: 'Project demo', caller });
    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
    expect(launches).toEqual([]);
  });

  test('without reviewFirst every press still runs the review stage with the script format; no externalRef', async () => {
    switchOn();
    const res = await call({ cwd, kind: 'Project demo' });
    expect(res.status).toBe(200);
    expect(launches[0].reviewStage).toBe(true);
    expect(launches[0].prompt).toContain('\nScript format: video-script/v1');
    expect(launches[0]).not.toHaveProperty('externalRef');
  });

  test('externalRef: a repeat answers existing from the ledger without launching', async () => {
    switchOn();
    const first = await call({ cwd, kind: 'Project demo', externalRef: 'post:hello' });
    expect(first.status).toBe(200);
    expect(launches).toHaveLength(1);
    expect(launches[0].externalRef).toBe('post:hello');
    expect(videoScriptPress.findScriptRun(cwd, { externalRef: 'post:hello' })).toMatchObject({ entryId: 'vid-1' });
    // Even while that build is still running.
    rows = [{ slug: 'demo-video-build-1', macroId: 'builtin-demo-video', cwd, status: 'running' }];
    const again = await call({ cwd, kind: 'Project demo', externalRef: 'post:hello' });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ ok: true, existing: true, entryId: 'vid-1', epicId: 'epic-1' });
    expect(launches).toHaveLength(1);
    expect(audit).toHaveLength(1);
  });

  test('externalRef: concurrent identical calls share one launch', async () => {
    switchOn();
    let release;
    launchImpl = () => new Promise((r) => { release = () => r({ ok: true, epicId: 'epic-c', entryId: 'vid-c', slug: 'slug-c', stage: 'review' }); });
    const p1 = call({ cwd, kind: 'Project demo', externalRef: 'ref-1' });
    const p2 = call({ cwd, kind: 'Project demo', externalRef: 'ref-1' });
    await vi.waitFor(() => expect(launches).toHaveLength(1));
    release();
    const [a, b] = await Promise.all([p1, p2]);
    expect(launches).toHaveLength(1);
    expect(a.body).toEqual({ ok: true, entryId: 'vid-c', epicId: 'epic-c', slug: 'slug-c', stage: 'review' });
    expect(b.body).toMatchObject({ ok: true, existing: true, entryId: 'vid-c', epicId: 'epic-c' });
  });

  test('two presses without an externalRef: the second is 409 until the first settles', async () => {
    switchOn();
    let release;
    const onTime = launchImpl;
    launchImpl = () => new Promise((r) => { release = () => r({ ok: true, epicId: 'e', entryId: 'v', slug: 's', stage: null }); });
    const p1 = call({ cwd, kind: 'Project demo' });
    await vi.waitFor(() => expect(launches).toHaveLength(1));
    const second = await call({ cwd, kind: 'Project demo' });
    expect(second.status).toBe(409);
    expect(second.body.error).toBe('already_building');
    release();
    expect((await p1).status).toBe(200);
    expect(launches).toHaveLength(1);
    launchImpl = onTime;
    expect((await call({ cwd, kind: 'Project demo' })).status).toBe(200);
    expect(launches).toHaveLength(2);
  });

  test('a second press without an externalRef before the first has reached its launch: 409', async () => {
    switchOn();
    let resume;
    const startedByFromRequest = vi.fn(({ route }) => new Promise((r) => { resume = () => r({ kind: 'script', route }); }));
    register({ startedByFromRequest });
    const p1 = call({ cwd, kind: 'Project demo' });
    await vi.waitFor(() => expect(startedByFromRequest).toHaveBeenCalledTimes(1));
    const p2 = call({ cwd, kind: 'Project demo' });
    expect((await p2).status).toBe(409);
    resume();
    expect((await p1).status).toBe(200);
    expect(launches).toHaveLength(1);
  });

  test('a press that throws before its launch does not block the next one', async () => {
    switchOn();
    register({ startedByFromRequest: async () => { throw new Error('boom'); } });
    await expect(call({ cwd, kind: 'Project demo' })).rejects.toThrow('boom');
    register();
    expect((await call({ cwd, kind: 'Project demo' })).status).toBe(200);
  });

  test('two different externalRefs in flight launch side by side', async () => {
    switchOn();
    const releases = [];
    launchImpl = (p) => new Promise((r) => {
      releases.push(() => r({ ok: true, epicId: `e-${p.externalRef}`, entryId: `v-${p.externalRef}`, slug: `s-${p.externalRef}`, stage: null }));
    });
    const p1 = call({ cwd, kind: 'Project demo', externalRef: 'ref-a' });
    const p2 = call({ cwd, kind: 'Project demo', externalRef: 'ref-b' });
    await vi.waitFor(() => expect(launches).toHaveLength(2));
    releases.forEach((release) => release());
    const [a, b] = await Promise.all([p1, p2]);
    expect(a.body).toMatchObject({ ok: true, entryId: 'v-ref-a' });
    expect(b.body).toMatchObject({ ok: true, entryId: 'v-ref-b' });
  });

  test.each([
    ['failed result', async () => ({ ok: false, reason: 'no-window', error: 'Session Manager window is not open' })],
    ['thrown error', async () => { throw new Error('boom'); }],
    ['result without entryId', async () => ({ ok: true, epicId: 'epic-x' })],
  ])('launch failure (%s): 503 one-line error, nothing recorded or audited', async (_name, impl) => {
    switchOn();
    launchImpl = impl;
    const res = await call({ cwd, kind: 'Project demo', externalRef: 'ref-f' });
    expect(res.status).toBe(503);
    expect(res.body.ok).toBe(false);
    expect(typeof res.body.error).toBe('string');
    expect(res.body.error).not.toMatch(/\n/);
    expect(audit).toEqual([]);
    expect(videoScriptPress.findScriptRun(cwd, { externalRef: 'ref-f' })).toBeNull();
  });

  describe('a launch that answers after the timeout', () => {
    const TIMEOUT = { ok: false, reason: 'timeout', error: 'renderer did not report the new session in time' };
    const LATE_OK = { ok: true, epicId: 'epic-late', entryId: 'vid-late', slug: 'slug-late', stage: 'review' };
    const caller = { pipeline: 'blog' };
    let late;

    beforeEach(() => {
      switchOn();
      const onTime = launchImpl;
      launchImpl = async (_p, opts) => { late = opts.onLateResult; launchImpl = onTime; return TIMEOUT; };
    });

    test('late ok: recorded and audited with late: true; the second press returns that entry', async () => {
      const first = await call({ cwd, kind: 'Project demo', externalRef: 'ref-l', caller });
      expect(first.status).toBe(503);
      expect(first.body.error).toContain('timed out');
      expect(audit).toEqual([]);
      await late(LATE_OK);
      expect(videoScriptPress.findScriptRun(cwd, { entryId: 'vid-late' })).toMatchObject({
        entryId: 'vid-late', epicId: 'epic-late', slug: 'slug-late', kind: 'Project demo', externalRef: 'ref-l', caller, at: expect.any(String),
      });
      expect(audit).toHaveLength(1);
      expect(audit[0]).toEqual(['admin_video_script_run', expect.objectContaining({ entryId: 'vid-late', epicId: 'epic-late', externalRef: 'ref-l', caller, late: true })]);
      const second = await call({ cwd, kind: 'Project demo', externalRef: 'ref-l' });
      expect(second.status).toBe(200);
      expect(second.body).toEqual({ ok: true, existing: true, entryId: 'vid-late', epicId: 'epic-late', slug: 'slug-late', alreadyRunning: false, externalRef: 'ref-l' });
      expect(launches).toHaveLength(1);
    });

    test.each([[{}], [{ externalRef: 'ref-l' }]])('a second press %j while the late result is pending: 409', async (extra) => {
      await call({ cwd, kind: 'Project demo', ...extra });
      const second = await call({ cwd, kind: 'Project demo', ...extra });
      expect(second.status).toBe(409);
      expect(second.body).toEqual({ ok: false, error: 'already_building', activeSlug: null });
      expect(launches).toHaveLength(1);
      await late(TIMEOUT);
    });

    test.each([
      ['late failure', { ok: false, reason: 'launch-failed', error: 'boom' }],
      ['expiry', TIMEOUT],
    ])('%s: nothing recorded, the next press launches', async (_name, result) => {
      await call({ cwd, kind: 'Project demo' });
      await late(result);
      expect(audit).toEqual([]);
      const second = await call({ cwd, kind: 'Project demo' });
      expect(second.status).toBe(200);
      expect(launches).toHaveLength(2);
      expect(audit).toHaveLength(1);
      expect(audit[0][1]).not.toHaveProperty('late');
    });

    test('a late result that lands before the timeout is returned does not leave the project stuck', async () => {
      const onTime = async () => ({ ...LATE_OK, entryId: 'vid-2' });
      launchImpl = async (_p, opts) => { opts.onLateResult(LATE_OK); launchImpl = onTime; return TIMEOUT; };
      expect((await call({ cwd, kind: 'Project demo' })).status).toBe(503);
      expect(videoScriptPress.findScriptRun(cwd, { entryId: 'vid-late' })).not.toBeNull();
      expect((await call({ cwd, kind: 'Project demo' })).status).toBe(200);
    });

    test('a late ok that lands while a second press is looking the ref up: no second launch', async () => {
      await call({ cwd, kind: 'Project demo', externalRef: 'ref-l' });
      register({ findScriptedByRef: async () => { await late(LATE_OK); return null; } });
      const second = await call({ cwd, kind: 'Project demo', externalRef: 'ref-l' });
      expect(second.status).toBe(409);
      expect(launches).toHaveLength(1);
    });
  });

  test('externalRef: an entry the run record does not list is found through its Epic', async () => {
    switchOn();
    putUnrecorded('vid-e', { externalRef: 'ref-e' });
    expect(videoScriptPress.findScriptRun(cwd, { externalRef: 'ref-e' })).toBeNull();
    const res = await call({ cwd, kind: 'Project demo', externalRef: 'ref-e' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, existing: true, entryId: 'vid-e', epicId: 'epic-vid-e', slug: 'slug-vid-e', alreadyRunning: false, externalRef: 'ref-e' });
    expect(launches).toEqual([]);
  });

  test('externalRef: a young script-started Epic with no entry yet: 409', async () => {
    switchOn();
    putJson('prompt-sessions/active-index.json', {
      sessions: { 'epic-p': { id: 'epic-p', cwd, status: 'active', createdAt: new Date().toISOString(), source: scriptSource({ externalRef: 'ref-p' }) } },
      events: {},
    });
    const res = await call({ cwd, kind: 'Project demo', externalRef: 'ref-p' });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ ok: false, error: 'already_building', activeSlug: null });
    expect(launches).toEqual([]);
  });

  test('externalRef: a lookup that throws: 503 one-line error', async () => {
    switchOn();
    register({ findScriptedByRef: async () => { throw new Error('index\nunreadable'); } });
    const res = await call({ cwd, kind: 'Project demo', externalRef: 'ref-t' });
    expect(res.status).toBe(503);
    expect(res.body.error).toContain('index unreadable');
    expect(launches).toEqual([]);
  });
});

describe('GET /admin/project-home/videos/status', () => {
  const STATUS = 'GET /admin/project-home/videos/status';
  let statusHandler;

  function registerStatus() {
    const handlers = new Map();
    registerAdminRoute({ registerRoute: (m, p, h) => handlers.set(`${m} ${p}`, h) }, {
      resolveCwd: (c) => (c === cwd ? { ok: true, cwd } : { ok: false, status: 400, error: 'cwd rejected' }),
      listJobRows: async () => rows,
      readHistoryTail: async () => '',
    });
    statusHandler = handlers.get(STATUS);
  }

  async function status(id, c = cwd) {
    const res = fakeRes();
    const q = new URLSearchParams();
    if (c !== undefined) q.set('cwd', c);
    if (id !== undefined) q.set('id', id);
    await statusHandler(fakeReq(''), res, q);
    return res;
  }

  const entryDir = (id) => path.join(cwd, 'session-manager-operations', 'project-pages', 'videos', id);
  function put(id, rel, content = '{}') {
    const f = path.join(entryDir(id), rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, content);
    return f;
  }
  function ledger(id, slug) {
    videoScriptPress.recordScriptRun(cwd, { entryId: id, epicId: `epic-${id}`, slug, kind: 'Project demo', at: new Date().toISOString() });
  }

  beforeEach(() => {
    fs.mkdirSync(path.join(cwd, 'session-manager-operations'), { recursive: true });
    registerStatus();
  });

  test('is registered by adminRouteRegistry.registerAppAdminRoutes', () => {
    const routes = [];
    registerAppAdminRoutes({ registerRoute: (m, p) => routes.push(`${m} ${p}`) });
    expect(routes).toContain(STATUS);
  });

  test.each([['../etc'], ['UPPER'], [''], ['-lead'], ['a'.repeat(65)], ['a/b']])('bad id %j: 400, no fs read', async (id) => {
    const spy = vi.spyOn(fs, 'statSync');
    const res = await status(id);
    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });

  test('bad cwd: 400', async () => {
    const res = await status('vid-1', '/nope');
    expect(res.status).toBe(400);
  });

  test('unknown id: 404 not found', async () => {
    const res = await status('vid-nope');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ ok: false, error: 'not found' });
  });

  test('season-complete: reason is the outcome text', async () => {
    ledger('vid-s', 'slug-s');
    put('vid-s', 'outcome.json', JSON.stringify({ id: 'vid-s', outcome: 'season-complete', text: 'All episodes are done.', at: new Date().toISOString() }));
    put('vid-s', 'index.html', '<html>');
    put('vid-s', 'meta.json');
    const res = await status('vid-s');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, entryId: 'vid-s', epicId: 'epic-vid-s', slug: 'slug-s', state: 'season-complete', reason: 'All episodes are done.' });
  });

  test('saved: files lists only existing files, absolute paths', async () => {
    ledger('vid-a', 'slug-a');
    const index = put('vid-a', 'index.html', '<html>');
    const meta = put('vid-a', 'meta.json');
    const mp4 = put('vid-a', 'video.mp4', 'x');
    put('vid-a', 'review/material.json');
    const res = await status('vid-a');
    expect(res.body.state).toBe('saved');
    expect(res.body.reason).toBeNull();
    expect(res.body.files).toEqual({ index, meta, mp4 });
    expect(path.isAbsolute(res.body.files.index)).toBe(true);
  });

  test('saved with poster', async () => {
    ledger('vid-p', 'slug-p');
    put('vid-p', 'index.html');
    put('vid-p', 'meta.json');
    const poster = put('vid-p', 'poster.png', 'x');
    const res = await status('vid-p');
    expect(res.body.files.poster).toBe(poster);
    expect(res.body.files.mp4).toBeUndefined();
  });

  test('awaiting_review: review material, no final save', async () => {
    ledger('vid-r', 'slug-r');
    put('vid-r', 'review/material.json');
    put('vid-r', 'index.html');
    const res = await status('vid-r');
    expect(res.body.state).toBe('awaiting_review');
  });

  test('an approved review reports its final run (numbered row), not awaiting_review', async () => {
    ledger('vid-f', 'slug-review');
    put('vid-f', 'review/material.json', JSON.stringify({ savedAt: '2026-01-01T00:00:00Z' }));
    put('vid-f', 'review/dispatch.json', JSON.stringify({ slug: 'slug-final', stage: 'final', dispatchedAt: '2026-01-01T00:01:00Z' }));
    put('vid-f', 'review/decision.json', JSON.stringify({ decision: 'approve', decidedAt: '2026-01-01T00:02:00Z' }));
    rows = [{ cwd, slug: '77-slug-final', status: 'running' }];
    expect((await status('vid-f')).body).toMatchObject({ state: 'running', slug: 'slug-review' });
    rows = [{ cwd, slug: '77-slug-final', status: 'failed', error: 'boom' }];
    expect((await status('vid-f')).body).toMatchObject({ state: 'failed', reason: 'boom' });
  });

  test('superseded: failed, naming the replacing entry, never awaiting_review', async () => {
    ledger('vid-old', 'slug-old');
    put('vid-old', 'review/material.json', JSON.stringify({ savedAt: '2026-01-01T00:00:00Z' }));
    put('vid-old', 'review/decision.json', JSON.stringify({ decision: 'superseded', supersededBy: 'vid-new', decidedAt: '2026-01-01T00:02:00Z' }));
    const res = await status('vid-old');
    expect(res.body).toMatchObject({ state: 'failed', supersededBy: 'vid-new', slug: 'slug-old', files: null });
    expect(res.body.reason).toContain('vid-new');
  });

  test.each([['with', true], ['without', false]])('cancelled %s material: failed, never awaiting_review', async (_n, material) => {
    ledger('vid-c', 'slug-c');
    rows = [{ cwd, slug: 'slug-c', status: 'running' }];
    if (material) put('vid-c', 'review/material.json', JSON.stringify({ savedAt: '2026-01-01T00:00:00Z' }));
    put('vid-c', 'review/dispatch.json', JSON.stringify({ slug: 'slug-c', stage: 'review', dispatchedAt: '2025-12-31T23:00:00Z' }));
    put('vid-c', 'review/decision.json', JSON.stringify({ decision: 'cancel', decidedAt: '2026-01-01T00:02:00Z' }));
    expect((await status('vid-c')).body).toMatchObject({ state: 'failed', reason: 'The draft was cancelled', slug: 'slug-c', files: null });
  });

  test('cancelled with a saved video: still saved', async () => {
    ledger('vid-cs', 'slug-cs');
    put('vid-cs', 'index.html', '<html>');
    put('vid-cs', 'meta.json');
    put('vid-cs', 'review/decision.json', JSON.stringify({ decision: 'cancel', decidedAt: '2026-01-01T00:02:00Z' }));
    expect((await status('vid-cs')).body).toMatchObject({ state: 'saved', reason: null });
  });

  test('an unrecorded scripted entry whose draft job failed: failed with its reason', async () => {
    putUnrecorded('vid-n');
    rows = [{ cwd, slug: 'slug-vid-n', status: 'failed', error: 'draft crashed' }];
    const res = await status('vid-n');
    expect(res.body).toMatchObject({ state: 'failed', reason: 'draft crashed', epicId: 'epic-vid-n', slug: 'slug-vid-n' });
  });

  test('queued: ledger run with a pending row', async () => {
    ledger('vid-q', 'slug-q');
    rows = [{ cwd, slug: 'slug-q', status: 'pending', macroId: 'builtin-demo-video' }];
    const res = await status('vid-q');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ state: 'queued', slug: 'slug-q', reason: null, files: null });
  });

  test('queued: ledger run, no row yet', async () => {
    ledger('vid-q2', 'slug-q2');
    const res = await status('vid-q2');
    expect(res.body.state).toBe('queued');
  });

  test('running: running row', async () => {
    ledger('vid-u', 'slug-u');
    rows = [{ cwd, slug: 'slug-u', status: 'running' }];
    expect((await status('vid-u')).body.state).toBe('running');
  });

  test("failed: the row's one-line reason", async () => {
    ledger('vid-f', 'slug-f');
    rows = [{ cwd, slug: 'slug-f', status: 'failed', error: 'render crashed\nstack line' }];
    const res = await status('vid-f');
    expect(res.body.state).toBe('failed');
    expect(res.body.reason).toBe('render crashed');
  });

  test('failed: a completed row with nothing saved', async () => {
    ledger('vid-d', 'slug-d');
    rows = [{ cwd, slug: 'slug-d', status: 'completed' }];
    const res = await status('vid-d');
    expect(res.body.state).toBe('failed');
    expect(res.body.reason).toMatch(/without saving/);
  });

  test('human press (no ledger run): answers from the folder with slug null', async () => {
    put('vid-h', 'index.html');
    put('vid-h', 'meta.json');
    const res = await status('vid-h');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ slug: null, epicId: null, state: 'saved' });
  });

  test('is read-only: no file written', async () => {
    ledger('vid-w', 'slug-w');
    const spies = ['writeFileSync', 'mkdirSync', 'renameSync'].map((k) => vi.spyOn(fs, k));
    await status('vid-w');
    for (const s of spies) expect(s).not.toHaveBeenCalled();
  });
});
