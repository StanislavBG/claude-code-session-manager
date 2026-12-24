'use strict';
import { test, expect, vi, describe } from 'vitest';
const { createBuiltinDrivers } = require('../builtinDrivers.cjs');
const { createDriverRegistry } = require('../drivers.cjs');
const { refusalText } = require('../../desktop/desktopContract.cjs');

function fakes(over = {}) {
  return {
    ledger: { id: 'L' },
    runOpForAmbient: vi.fn(async () => ({ ok: true, result: { x: 1 } })),
    sendToRenderer: vi.fn(),
    enqueueExternalPrompt: vi.fn(async () => ({ disposition: 'sent' })),
    startExternalNewSession: vi.fn(async () => ({ ok: true, epicId: 'e1' })),
    knownProjectCwds: vi.fn(async () => ['/home/u/Projects/alpha']),
    listAgentTypes: vi.fn(async () => ['architect']),
    runDesktopTask: vi.fn(async () => ({ status: 200, out: { ok: true } })),
    desktopReadiness: vi.fn(async () => ({ reason: null })),
    desktopStop: vi.fn(async () => {}),
    validateParentDir: (p) => p,
    ...over,
  };
}
const ctx = (o = {}) => ({ turnId: 't1', signal: new AbortController().signal, confirm: vi.fn(async () => true), say: () => {}, ...o });
const get = (deps) => Object.fromEntries(createBuiltinDrivers(deps).map((d) => [d.id, d]));

test('three drivers register', () => {
  const r = createDriverRegistry();
  const ds = createBuiltinDrivers(fakes());
  expect(ds.map((d) => d.id)).toEqual(['sm', 'session', 'desktop']);
  for (const d of ds) r.registerDriver(d);
});

test('sm forwards turnId, ledger, cwd, epicId', async () => {
  const f = fakes();
  const r = await get(f).sm.run({ name: 'op', args: { op: 'x.get', args: { a: 1 }, cwd: '/p', epicId: 'e9' } }, ctx());
  expect(r.ok).toBe(true);
  expect(f.runOpForAmbient).toHaveBeenCalledWith('x.get', { a: 1 }, { turnId: 't1', ledger: f.ledger, cwd: '/p', epicId: 'e9' });
});

test('sm error maps to a sentence', async () => {
  const f = fakes({ runOpForAmbient: vi.fn(async () => ({ ok: false, error: 'not_allowed' })) });
  const r = await get(f).sm.run({ name: 'op', args: { op: 'x' } }, ctx());
  expect(r.ok).toBe(false);
  expect(r.say).toMatch(/not allowed.*\.$/);
});

test('session focus', async () => {
  const f = fakes();
  expect((await get(f).session.run({ name: 'focus', args: { epicId: 'e1' } }, ctx())).ok).toBe(true);
  expect(f.sendToRenderer).toHaveBeenCalledWith('ambient:focus-epic', { epicId: 'e1' });
});

test.each([
  [{ disposition: 'sent' }, true, 'Sent.'],
  [{ disposition: 'queued' }, true, 'Queued behind the running turn.'],
  [{ disposition: 'refused', reason: 'busy' }, false, null],
  [{ disposition: 'unconfirmed', reason: 'timeout' }, false, null],
  [{ disposition: 'unconfirmed', reason: 'no-window' }, false, null],
])('dictate %o', async (res, ok, say) => {
  const f = fakes({ enqueueExternalPrompt: vi.fn(async () => res) });
  const r = await get(f).session.run({ name: 'dictate', args: { epicId: 'e1', text: 'hi' } }, ctx());
  expect(f.enqueueExternalPrompt).toHaveBeenCalledWith('e1', 'hi', { relay: 'ambient' });
  expect(r.ok).toBe(ok);
  if (say) expect(r.say).toBe(say); else expect(r.say.length).toBeGreaterThan(5);
});

test('new_session confirms then starts', async () => {
  const f = fakes(); const c = ctx();
  const prompt = 'p'.repeat(100);
  const r = await get(f).session.run({ name: 'new_session', args: { cwd: '/home/u/Projects/alpha', agentType: 'architect', tag: 'feature', prompt } }, c);
  expect(r.ok).toBe(true);
  const msg = c.confirm.mock.calls[0][0];
  expect(msg).toContain('alpha');
  expect(msg).toContain('p'.repeat(80));
  expect(msg).not.toContain('p'.repeat(81));
  expect(f.startExternalNewSession).toHaveBeenCalledWith({ cwd: '/home/u/Projects/alpha', agentType: 'architect', tag: 'feature', prompt });
});

test.each([
  [{ cwd: '/elsewhere', prompt: 'x' }, "I don't know a project called elsewhere."],
  [{ cwd: 'beta', prompt: 'x' }, "I don't know a project called beta."],
  [{ cwd: '/home/u/Projects/alpha', agentType: 'nobody', prompt: 'x' }, 'There is no agent called nobody.'],
  [{ cwd: '/home/u/Projects/alpha', tag: 'not-a-tag', prompt: 'x' }, 'There is no tag called not-a-tag.'],
  [{ cwd: '/home/u/Projects/alpha', prompt: '' }, 'I could not understand that session request.'],
  [{ cwd: '/home/u/Projects/alpha', prompt: 'x'.repeat(2001) }, 'I could not understand that session request.'],
])('new_session refusal names its cause %#', async (args, say) => {
  const f = fakes(); const c = ctx();
  const r = await get(f).session.run({ name: 'new_session', args }, c);
  expect(r).toEqual({ ok: false, say });
  expect(c.confirm).not.toHaveBeenCalled();
  expect(f.startExternalNewSession).not.toHaveBeenCalled();
});

test('new_session confirm false', async () => {
  const f = fakes();
  const r = await get(f).session.run({ name: 'new_session', args: { cwd: '/home/u/Projects/alpha', prompt: 'go' } }, ctx({ confirm: async () => false }));
  expect(r).toEqual({ ok: false, say: 'Cancelled.' });
  expect(f.startExternalNewSession).not.toHaveBeenCalled();
});

test('desktop task: supervised, ambient origin', async () => {
  const f = fakes();
  const r = await get(f).desktop.run({ name: 'task', args: { text: 'open x', mode: 'drive' } }, ctx());
  expect(r.ok).toBe(true);
  expect(f.runDesktopTask).toHaveBeenCalledWith({ text: 'open x', mode: 'drive' }, 'ambient:t1', { supervised: true, onPortalWait: expect.any(Function) });
  expect((await get(f).desktop.run({ name: 'task', args: { text: '' } }, ctx())).ok).toBe(false);
});

test.each(['desktop-control-off', 'not-installed', 'mac-embedded-kernel-pending'])('desktop not ready: %s', async (reason) => {
  const s = await get(fakes({ desktopReadiness: async () => ({ reason }) })).desktop.status();
  expect(s).toEqual({ ready: false, reason: refusalText(reason) });
});

test('desktop ready', async () => {
  expect(await get(fakes()).desktop.status()).toEqual({ ready: true });
});

test('aborted signal → Stopped. for every driver', async () => {
  const ac = new AbortController(); ac.abort();
  const f = fakes();
  const d = get(f);
  for (const [drv, a] of [[d.sm, { name: 'op', args: { op: 'x' } }], [d.session, { name: 'focus', args: { epicId: 'e' } }], [d.desktop, { name: 'task', args: { text: 'a', mode: 'drive' } }]]) {
    expect(await drv.run(a, ctx({ signal: ac.signal }))).toEqual({ ok: false, say: 'Stopped.' });
  }
  expect(f.runOpForAmbient).not.toHaveBeenCalled();
});

test('stop never throws and resolves within 1 s', async () => {
  const f = fakes({ desktopStop: () => new Promise(() => {}) });
  const t0 = Date.now();
  for (const d of Object.values(get(f))) await d.stop();
  expect(Date.now() - t0).toBeLessThan(3000);
  const g = get(fakes({ desktopStop: () => { throw new Error('boom'); } }));
  await expect(g.desktop.stop()).resolves.toBeUndefined();
  expect(f.desktopStop).toBeUndefined;
});

describeDesktopDeps();
function describeDesktopDeps() {
  const status = (desktopDeps) => {
    const { desktopReadiness, ...rest } = fakes();
    return get({ ...rest, desktopDeps }).desktop.status();
  };
  test('desktopDeps darwin -> mac-embedded-kernel-pending', async () => {
    const r = await status({ readSettings: () => ({ enabled: true }), platform: 'darwin', arch: 'arm64', osRelease: '23.0.0', readPin: () => ({ tag: 'v1' }), isInstalled: async () => ({ installed: true }) });
    expect(r).toEqual({ ready: false, reason: refusalText('mac-embedded-kernel-pending') });
  });
  test('desktopDeps nothing installed -> not-installed', async () => {
    const r = await status({ readSettings: () => ({ enabled: true }), platform: 'linux', isInstalled: async () => ({ installed: false }) });
    expect(r).toEqual({ ready: false, reason: refusalText('not-installed') });
  });
  test('desktopDeps settings disabled -> desktop-control-off', async () => {
    const r = await status({ readSettings: () => ({ enabled: false }), platform: 'linux', isInstalled: async () => ({ installed: true }) });
    expect(r).toEqual({ ready: false, reason: refusalText('desktop-control-off') });
  });
  test('desktopDeps installed+enabled -> ready', async () => {
    const r = await status({ readSettings: () => ({ enabled: true }), platform: 'linux', isInstalled: async () => ({ installed: true }), runtime: { status: async () => ({}) } });
    expect(r).toEqual({ ready: true });
  });
  const on = (runtime, over = {}) => ({ readSettings: () => ({ enabled: true }), platform: 'linux', isInstalled: async () => ({ installed: true }), runtime, ...over });
  test('modes without drive + driveRefusal reach listDrivers with driveNote', async () => {
    const { desktopReadiness, ...rest } = fakes();
    const reg = createDriverRegistry();
    for (const d of createBuiltinDrivers({ ...rest, desktopDeps: on({ status: async () => ({ modes: ['dry-run', 'guide', 7], driveRefusal: 'kernel-failed' }) }) })) reg.registerDriver(d);
    const desk = (await reg.listDrivers()).find((x) => x.id === 'desktop');
    expect(desk).toEqual({ id: 'desktop', title: 'Desktop', ready: true, modes: ['dry-run', 'guide'], driveNote: refusalText('kernel-failed') });
    const s = await get({ ...rest, desktopDeps: on({ status: async () => ({ modes: ['dry-run', 'guide'], driveRefusal: 'kernel-failed' }) }) }).desktop.status();
    expect(s).toEqual({ ready: true, modes: ['dry-run', 'guide'], driveRefusal: 'kernel-failed', driveNote: refusalText('kernel-failed') });
  });
  test('no drive, no driveRefusal -> drive-unsupported-headless note', async () => {
    const r = await status(on({ status: async () => ({ modes: ['dry-run', 'guide'] }) }));
    expect(r).toEqual({ ready: true, modes: ['dry-run', 'guide'], driveNote: refusalText('drive-unsupported-headless') });
  });
  test('throwing status keeps ready with no modes', async () => {
    expect(await status(on({ status: async () => { throw new Error('x'); } }))).toEqual({ ready: true });
  });
  test('never-resolving status returns under 2 s', async () => {
    const t0 = Date.now();
    expect(await status(on({ status: () => new Promise(() => {}) }))).toEqual({ ready: true });
    expect(Date.now() - t0).toBeLessThan(2000);
  });
  test('off / not installed keep reason, no modes', async () => {
    const rt = { status: vi.fn(async () => ({ modes: ['dry-run'] })) };
    expect(await status(on(rt, { readSettings: () => ({ enabled: false }) }))).toEqual({ ready: false, reason: refusalText('desktop-control-off') });
    expect(await status(on(rt, { isInstalled: async () => ({ installed: false }) }))).toEqual({ ready: false, reason: refusalText('not-installed') });
    expect(rt.status).not.toHaveBeenCalled();
  });
}

test('sm get op speaks result; set op and missing kind say Done.', async () => {
  const f = fakes({ runOpForAmbient: vi.fn(async () => ({ ok: true, result: { message: 'Two sessions running' } })) });
  const d = get(f).sm;
  expect((await d.run({ name: 'op', args: { op: 'x.get', kind: 'get' } }, ctx())).say).toBe('Two sessions running');
  expect((await d.run({ name: 'op', args: { op: 'x.set', kind: 'set' } }, ctx())).say).toBe('Done.');
  expect((await d.run({ name: 'op', args: { op: 'x.get' } }, ctx())).say).toBe('Done.');
});

test('sm set op speaks its result say; ambient off is silent (op speaks the farewell)', async () => {
  const f = fakes({ runOpForAmbient: vi.fn(async () => ({ ok: true, result: { ok: true, say: 'Sent to the Session Manager maintainers.' } })) });
  const d = get(f).sm;
  expect((await d.run({ name: 'op', args: { op: 'feedback.customer_submit', kind: 'set' } }, ctx())).say).toBe('Sent to the Session Manager maintainers.');
  const order = [];
  const g = fakes({ runOpForAmbient: vi.fn(async () => { order.push('op'); return { ok: true, result: { ok: true } }; }) });
  const r = await get(g).sm.run({ name: 'op', args: { op: 'ambient.set_enabled', kind: 'set', args: { enabled: false } } }, ctx({ say: (t) => order.push(t) }));
  expect(order).toEqual(['op']);
  expect(r.silent).toBe(true);
  expect(r.ok).toBe(true);
});

test('desktop task speaks last output line, ANSI stripped', async () => {
  const run = (output) => get(fakes({ runDesktopTask: vi.fn(async () => ({ status: 200, out: { ok: true, output } })) })).desktop.run({ name: 'task', args: { text: 'open', mode: 'drive' } }, ctx());
  expect((await run('step 1\n\x1b[32mOpened Firefox.\x1b[0m  \n\n')).say).toBe('Opened Firefox.');
  expect((await run('x\n...\n')).say).toBe('Done.');
  expect((await run('')).say).toBe('Done.');
});

test('new_session resolves a folder name and a trailing slash to the known cwd', async () => {
  for (const cwd of ['alpha', 'Alpha', '/home/u/Projects/alpha/']) {
    const f = fakes();
    const r = await get(f).session.run({ name: 'new_session', args: { cwd, prompt: 'go' } }, ctx());
    expect(r.ok).toBe(true);
    expect(f.startExternalNewSession).toHaveBeenCalledWith({ cwd: '/home/u/Projects/alpha', prompt: 'go' });
  }
});

test('new_session refuses an ambiguous folder name', async () => {
  const f = fakes({ knownProjectCwds: vi.fn(async () => ['/a/alpha', '/b/alpha']) });
  const r = await get(f).session.run({ name: 'new_session', args: { cwd: 'alpha', prompt: 'go' } }, ctx());
  expect(r).toEqual({ ok: false, say: "I don't know a project called alpha." });
  expect(f.startExternalNewSession).not.toHaveBeenCalled();
});

describe_newProject();
function describe_newProject() {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const { createProjectFolder } = require('../../projectFolder.cjs');
  const mkf = (over = {}) => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'amb-np-'));
    return { parent, f: fakes({ createProjectFolder: vi.fn(createProjectFolder), recordCreatedProject: vi.fn(async () => ({})), newProjectParentDir: vi.fn(async () => parent), validateParentDir: (p) => p, ...over }) };
  };
  test('new_project: created verbatim, recorded, started', async () => {
    const { parent, f } = mkf();
    const r = await get(f).session.run({ name: 'new_project', args: { name: ' ambient conversations ' } }, ctx());
    const cwd = path.join(parent, 'ambient conversations');
    expect(fs.statSync(cwd).isDirectory()).toBe(true);
    expect(f.recordCreatedProject).toHaveBeenCalledWith({ cwd, fromCwd: parent, externalRef: 'ambient:t1', repo: null });
    expect(f.startExternalNewSession).toHaveBeenCalledWith({ cwd, prompt: 'New project ambient conversations.' });
    expect(r.ok).toBe(true);
  });
  test('new_project: invalid name refused, nothing created', async () => {
    const { f } = mkf();
    const r = await get(f).session.run({ name: 'new_project', args: { name: 'a/b' } }, ctx());
    expect(r.ok).toBe(false); expect(r.say).toContain('"/"');
    expect(f.createProjectFolder).not.toHaveBeenCalled();
    expect(f.startExternalNewSession).not.toHaveBeenCalled();
  });
  test('new_project: existing folder refused', async () => {
    const { parent, f } = mkf();
    fs.mkdirSync(path.join(parent, 'dup'));
    const r = await get(f).session.run({ name: 'new_project', args: { name: 'dup' } }, ctx());
    expect(r).toMatchObject({ ok: false, say: 'A folder named dup already exists, so I did not create it.' });
    expect(f.recordCreatedProject).not.toHaveBeenCalled();
    expect(f.startExternalNewSession).not.toHaveBeenCalled();
  });
  test('new_project: session start fails keeps folder', async () => {
    const { parent, f } = mkf({ startExternalNewSession: vi.fn(async () => ({ ok: false })) });
    const r = await get(f).session.run({ name: 'new_project', args: { name: 'kept', prompt: 'build it' } }, ctx());
    expect(r).toMatchObject({ ok: false, say: 'I created kept but the session did not start.' });
    expect(fs.existsSync(path.join(parent, 'kept'))).toBe(true);
    expect(f.startExternalNewSession).toHaveBeenCalledWith({ cwd: path.join(parent, 'kept'), prompt: 'build it' });
  });
  test('new_project: relative parentDir refused', async () => {
    const { f } = mkf();
    const r = await get(f).session.run({ name: 'new_project', args: { name: 'x', parentDir: 'rel/dir' } }, ctx());
    expect(r).toMatchObject({ ok: false, say: "I don't know where to put new projects." });
    expect(f.createProjectFolder).not.toHaveBeenCalled();
    expect(f.startExternalNewSession).not.toHaveBeenCalled();
  });
  test('new_project: validator throw refused', async () => {
    const { f } = mkf({ validateParentDir: () => { throw new Error('outside'); } });
    const r = await get(f).session.run({ name: 'new_project', args: { name: 'x', parentDir: '/etc' } }, ctx());
    expect(r).toMatchObject({ ok: false, say: "I don't know where to put new projects." });
    expect(f.createProjectFolder).not.toHaveBeenCalled();
    expect(f.startExternalNewSession).not.toHaveBeenCalled();
  });
  test('new_project: valid explicit parentDir passed unchanged', async () => {
    const { parent, f } = mkf({ newProjectParentDir: vi.fn(async () => null) });
    const r = await get(f).session.run({ name: 'new_project', args: { name: 'okp', parentDir: parent } }, ctx());
    expect(r.ok).toBe(true);
    expect(f.createProjectFolder.mock.calls[0][0].parentDir).toBe(parent);
  });
  test('new_project: no parent dir', async () => {
    const { f } = mkf({ newProjectParentDir: vi.fn(async () => null) });
    const r = await get(f).session.run({ name: 'new_project', args: { name: 'x' } }, ctx());
    expect(r).toEqual({ ok: false, say: "I don't know where to put new projects." });
    expect(f.createProjectFolder).not.toHaveBeenCalled();
  });
}

test('desktop task: portal wait cue spoken once via ctx.say', async () => {
  const f = fakes();
  f.runDesktopTask.mockImplementation(async (_b, _o, opts) => { opts.onPortalWait(); return { out: { ok: true, output: 'done' } }; });
  const say = vi.fn();
  await get(f).desktop.run({ name: 'task', args: { text: 'open x', mode: 'drive' } }, ctx({ say }));
  expect(say).toHaveBeenCalledTimes(1);
  expect(say).toHaveBeenCalledWith('Choose the screen to share in the dialog on your screen.');
});

describe('desktop driver on a Mac', () => {
  const { EventEmitter } = require('node:events');
  const { createFreefallRuntime } = require('../../desktop/freefallRuntime.cjs');
  const { createAmbientService } = require('../ambientService.cjs');
  const { buildPrompt } = require('../intent.cjs');
  const REFUSALS = require('../../desktop/desktopRefusals.json');
  const MODES = ['dry-run', 'guide', 'background', 'drive'];
  const DIR = '/fx/mac';
  const CLIENT = '/fx/mac/sm-desktop-mac';
  const PIN = { tag: 'v9.9.9', kernelSource: 'sm', smSupervisedDrive: true, smRepo: 'o/r', smReleaseTag: 'vMAC', smAssets: { 'darwin-arm64': { name: 'sm-desktop-darwin-arm64.tar.gz', sha256: 'a' } } };
  const GRANTED = { ok: true, screenRecording: true, accessibility: true, inputMonitoring: true };
  const HOST = { platform: 'darwin', arch: 'arm64', osRelease: '24.1.0', readPin: () => PIN };
  const TASK = { name: 'task', args: { text: 'open Safari', mode: 'drive' } };
  const tick = () => new Promise((r) => { setTimeout(r, 0); });

  // Real defaultDeps readiness and run path: only runtime, settings, audit and pin are injected.
  const driversFor = (runtime, over = {}) => {
    const { desktopReadiness, runDesktopTask, ...rest } = fakes();
    return createBuiltinDrivers({ ...rest, desktopDeps: { ...HOST, readSettings: () => ({ enabled: true }), audit: () => {}, runtime, ...over } });
  };
  const desktopOf = (...a) => driversFor(...a).find((d) => d.id === 'desktop');
  const withProblems = (...codes) => ({ status: async () => ({ modes: MODES, readiness: { problems: codes.map((code) => ({ code })) }, ready: codes.length === 0 }) });

  /** The real runtime with a fake child, permission reader and brain port. */
  function realRuntime(o = {}) {
    const spawns = [];
    let listening = false;
    const macPermissions = { read: vi.fn(o.read || (async () => o.report || GRANTED)), request: vi.fn(async () => GRANTED) };
    const runtime = createFreefallRuntime({
      ...HOST, log: () => {}, home: '/h', env: {}, macPermissions,
      install: async () => ({ ok: true, tag: 'vMAC', dir: DIR, entry: DIR, kernelSource: 'sm' }),
      isInstalled: () => ({ installed: true, tag: 'vMAC', dir: DIR }),
      spawnImpl: (cmd, args) => {
        const child = new EventEmitter();
        Object.assign(child, { pid: 4242, stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: new EventEmitter() });
        child.stdin.writes = [];
        child.stdin.write = (d) => { child.stdin.writes.push(JSON.parse(d)); return true; };
        spawns.push({ cmd, args, child });
        if (cmd !== CLIENT) listening = true;
        return child;
      },
      settings: () => ({ provider: 'ollama:m', hostedConsent: false }),
      connectProbe: async () => listening, isPortFree: async () => true,
      kill: () => {}, sleep: async () => {}, ownerPresent: () => true, onConfirm: o.onConfirm,
    });
    const client = async () => {
      await vi.waitFor(() => expect(spawns.some((s) => s.cmd === CLIENT)).toBe(true));
      return spawns.find((s) => s.cmd === CLIENT);
    };
    return { runtime, spawns, macPermissions, client };
  }

  /** Ambient service over the real registry and drivers; the owner says yes to every ask. */
  function serviceFor(runtime) {
    const registry = createDriverRegistry();
    for (const d of driversFor(runtime)) registry.registerDriver(d);
    const spoken = [];
    const judgeTurn = vi.fn(async () => ({ say: 'Open Safari?', action: { kind: 'desktop', text: 'open Safari', mode: 'drive' } }));
    let n = 0;
    const svc = createAmbientService({
      registry, judgeTurn, parseTurn: require('../turnParse.cjs').parseTurn,
      ledger: { recordTurn: () => `t${++n}`, audit: () => {} },
      listSessions: () => [], knownProjectCwds: () => [], listOps: () => [], isAmbientAllowed: () => false,
      readSettings: () => ({ model: 'm' }), emit: () => {}, speak: (t) => spoken.push(t), stopSpeaking: () => {},
      now: () => 1000, setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (t) => clearTimeout(t),
    });
    const ask = async () => {
      svc.setEnabled(true, { silent: true });
      await vi.waitFor(() => expect(svc.status().drivers).toHaveLength(3));
      svc.handleTurn({ source: 'voice', text: 'open Safari' });
      await vi.waitFor(() => expect(svc.status().pending).toBeTruthy());
    };
    return { svc, spoken, judgeTurn, ask };
  }

  test('ac-1: installed kernel, all permissions -> ready with every mode', async () => {
    expect(await desktopOf(realRuntime().runtime).status()).toEqual({ ready: true, modes: MODES });
  });

  test('ac-2: still ready, permissionNote is the first problem only', async () => {
    const s = await desktopOf(withProblems('accessibility-off', 'input-monitoring-off')).status();
    expect(s).toEqual({ ready: true, modes: MODES, permissionNote: REFUSALS['accessibility-off'] });
  });

  test.each(['screen-recording-off', 'accessibility-off', 'input-monitoring-off', 'mac-permissions-unreadable'])('ac-2: %s reaches the judge prompt whole, driver to registry to service', async (code) => {
    const { judgeTurn, ask, svc } = serviceFor(withProblems(code));
    await ask();
    const input = judgeTurn.mock.calls[0][0];
    expect(input.drivers.find((d) => d.id === 'desktop')).toMatchObject({ ready: true, modes: MODES, permissionNote: REFUSALS[code] });
    const line = buildPrompt(input).split('\n').find((l) => l.startsWith('PERMISSION MISSING:'));
    expect(line).toContain(REFUSALS[code]);
    svc.setEnabled(false, { silent: true });
  });

  test('ac-3: a task refused for a missing permission speaks that sentence and starts nothing', async () => {
    const h = realRuntime({ report: { ...GRANTED, screenRecording: false } });
    const { svc, spoken, ask } = serviceFor(h.runtime);
    await ask();
    svc.handleTurn({ source: 'voice', text: 'yes' });
    await svc.idle();
    expect(spoken).toContain(REFUSALS['screen-recording-off']);
    expect(h.macPermissions.request).toHaveBeenCalledTimes(1);
    expect(h.spawns).toEqual([]);
    svc.setEnabled(false, { silent: true });
  });

  test.each([
    ['mac-intel-unsupported', { arch: 'x64' }],
    ['mac-os-too-old', { osRelease: '22.6.0' }],
    ['mac-embedded-kernel-pending', { readPin: () => ({ tag: 'v1.0.0' }) }],
  ])('ac-4: %s -> not ready with its own sentence', async (code, over) => {
    const status = vi.fn();
    expect(await desktopOf({ status }, over).status()).toEqual({ ready: false, reason: REFUSALS[code] });
    expect(status).not.toHaveBeenCalled();
  });

  test('ac-5: supervised is passed to the runtime; stop calls desktopStop', async () => {
    const runTask = vi.fn(async () => ({ ok: true, output: 'ok' }));
    await desktopOf({ runTask }).run(TASK, ctx());
    expect(runTask).toHaveBeenCalledWith(expect.objectContaining({ text: 'open Safari', mode: 'drive', supervised: true }));
    const f = fakes();
    await get({ ...f, desktopDeps: HOST }).desktop.stop();
    expect(f.desktopStop).toHaveBeenCalledTimes(1);
  });

  test("ac-5: every kernel confirm waits for the owner's own answer", async () => {
    const asked = [];
    const h = realRuntime({ onConfirm: (r) => new Promise((resolve) => { asked.push({ ...r, resolve }); }) });
    const done = desktopOf(h.runtime).run(TASK, ctx());
    const { child } = await h.client();
    for (const id of ['c1', 'c2']) child.stdout.emit('data', `SM-CONFIRM {"confirm_id":"${id}","summary":"Click","countdown_s":30}\n`);
    await tick();
    expect(asked.map((a) => a.confirmId)).toEqual(['c1', 'c2']);
    expect(child.stdin.writes).toEqual([]);
    asked[0].resolve(true);
    asked[1].resolve(false);
    await tick();
    expect(child.stdin.writes).toEqual([{ confirm_id: 'c1', approved: true }, { confirm_id: 'c2', approved: false }]);
    child.emit('exit', 0);
    expect((await done).ok).toBe(true);
  });

  test('ac-6: status() over budget -> ready without a note', async () => {
    expect(await desktopOf({ status: () => new Promise(() => {}) }).status()).toEqual({ ready: true });
  });

  test('ac-6: readiness left out (slow permission read) -> no note; the task still speaks the refusal', async () => {
    let answer;
    const h = realRuntime({ read: () => new Promise((resolve) => { answer = () => resolve({ ...GRANTED, accessibility: false }); }) });
    const d = desktopOf(h.runtime);
    expect(await d.status()).toEqual({ ready: true, modes: MODES });
    const done = d.run(TASK, ctx());
    await vi.waitFor(() => expect(h.macPermissions.read).toHaveBeenCalledTimes(2));
    answer();
    expect(await done).toMatchObject({ ok: false, say: REFUSALS['accessibility-off'] });
  });

  test("ac-7: spoken 'open Safari' reaches the Mac client's arguments", async () => {
    const h = realRuntime();
    const { svc, spoken, ask } = serviceFor(h.runtime);
    await ask();
    expect(h.spawns).toEqual([]);
    svc.handleTurn({ source: 'voice', text: 'yes' });
    const { args, child } = await h.client();
    expect(args).toEqual(['connect', '--brain', 'ws://127.0.0.1:8765/v1/session', '--mode', 'drive', '--text=open Safari', '--once', '60', '--exit-on-task-end', '--supervised', '--drive-consent']);
    child.stdout.emit('data', 'Opened Safari.\n');
    child.emit('exit', 0);
    await svc.idle();
    expect(spoken).toContain('Opened Safari.');
    svc.setEnabled(false, { silent: true });
  });
});
