'use strict';
// vitest globals (describe/it/expect) — same convention as the other .cjs tests.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ipc = require('../promptSessionsIpc.cjs');

describe('promptSessionsIpc read tier', () => {
  let root;
  let roots;
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'psipc-')));
    const dir = path.join(root, 'session-manager-operations', 'prompt-sessions');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'active-index.json'), JSON.stringify({ sessions: { a: { id: 'a' } }, events: {} }));
    fs.writeFileSync(path.join(dir, 'done1.json'), JSON.stringify({ session: { id: 'done1' }, events: [] }));
    roots = { projectRoots: () => [root] };
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('reads the index, archive ids and an archive for a registered project', () => {
    expect(ipc.loadActiveIndex(root, roots).data.sessions.a.id).toBe('a');
    expect(ipc.listArchived(root, roots)).toEqual({ ok: true, ids: ['done1'] });
    expect(ipc.readArchived(root, 'done1', roots).data.session.id).toBe('done1');
    expect(ipc.readArchived(root, 'nope', roots).exists).toBe(false);
  });

  it('refuses a cwd that is not a registered project root', () => {
    const other = path.join(os.tmpdir(), 'not-a-project');
    expect(ipc.loadActiveIndex(other, roots)).toEqual({ exists: false, data: null, refused: true, reason: 'not-registered' });
    expect(ipc.listArchived(other, roots)).toEqual({ ok: false, ids: [], refused: true, reason: 'not-registered' });
    expect(() => ipc.readArchived(other, 'x', roots)).toThrow(/not a registered project/);
    expect(() => ipc.readSessionTranscript(other, 's1', roots)).toThrow(/not a registered project/);
  });

  it('answers an ephemeral cwd with a refused result', () => {
    const tmp = os.tmpdir();
    const tmpRoots = { projectRoots: () => [tmp] };
    expect(ipc.loadActiveIndex(tmp, tmpRoots)).toEqual({ exists: false, data: null, refused: true, reason: 'ephemeral' });
    expect(ipc.listArchived(tmp, tmpRoots)).toEqual({ ok: false, ids: [], refused: true, reason: 'ephemeral' });
  });

  it('still throws on a non-string or relative cwd, and on an unrelated failure', () => {
    for (const read of [ipc.loadActiveIndex, ipc.listArchived]) {
      for (const bad of [undefined, 42, '', 'relative/dir']) {
        expect(() => read(bad, roots)).toThrow(/absolute project path/);
      }
      expect(() => read(root, { projectRoots: () => { throw new Error('boom'); } })).toThrow(/boom/);
    }
  });

  it('rejects path-traversal ids', () => {
    expect(() => ipc.readArchived(root, '../active-index', roots)).toThrow(/invalid epicId/);
    expect(() => ipc.readSessionTranscript(root, '../../etc/passwd', roots)).toThrow(/invalid sessionId/);
  });

  it('reads a session transcript through the injected resolver', () => {
    const f = path.join(root, 't.jsonl');
    fs.writeFileSync(f, 'line');
    expect(ipc.readSessionTranscript(root, 's1', { ...roots, resolvePath: () => f })).toEqual({ exists: true, text: 'line' });
    expect(ipc.readSessionTranscript(root, 's1', { ...roots, resolvePath: () => f + 'x' }).exists).toBe(false);
  });

  it('writeArchive writes as the epics owner under opsPath, refuses unregistered cwd and mismatched ids', async () => {
    const calls = [];
    const writeJson = async (file, data, opts) => { calls.push({ file, data, opts }); };
    const archive = { session: { id: 'e1' }, events: [] };
    await expect(ipc.writeArchive(root, 'e1', archive, { ...roots, writeJson })).resolves.toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].file).toBe(path.join(root, 'session-manager-operations', 'prompt-sessions', 'e1.json'));
    expect(calls[0].opts).toEqual({ writer: 'epics' });
    await expect(ipc.writeArchive(root, 'e2', archive, { ...roots, writeJson })).rejects.toThrow(/must match/);
    await expect(ipc.writeArchive(root, '../x', archive, { ...roots, writeJson })).rejects.toThrow(/invalid epicId/);
    await expect(ipc.writeArchive(path.join(os.tmpdir(), 'nope'), 'e1', archive, { ...roots, writeJson })).rejects.toThrow(/not a registered/);
    expect(calls).toHaveLength(1);
  });

  describe('the load-active-index answer', () => {
    const { renameRetiredAgents } = require('../lib/epic/epicAgentRefresh.cjs');
    const { getPersonaBody } = require('../agentLibrary.cjs');
    const file = () => path.join(root, 'session-manager-operations', 'prompt-sessions', 'active-index.json');
    const seed = (extra) => fs.writeFileSync(file(), JSON.stringify({
      sessions: { w: { id: 'w', cwd: root, status: 'proposed', agentType: 'architect', ...extra } }, events: {},
    }));

    it('returns the renamed rows in the same call', async () => {
      require('../config.cjs').addAllowedRoot(root);
      const globalDir = path.join(root, 'global-agents');
      fs.mkdirSync(globalDir);
      fs.writeFileSync(path.join(globalDir, 'sm.md'), '---\nname: sm\ndescription: test\nmodel: opus\neffort: medium\n---\nBODY\n');
      seed();
      const rename = (cwd) => renameRetiredAgents(cwd, {
        snapshotDeps: { globalDir, getPersonaBody: (a) => getPersonaBody({ ...a, globalDir }) }, auditOpts: { target: path.join(root, 'audit.jsonl') },
      });
      const answer = await ipc.loadActiveIndexRenamed(root, { ...roots, rename });
      expect(answer.exists).toBe(true);
      expect(answer.data.sessions.w).toMatchObject({ agentType: 'sm', status: 'proposed' });
      expect(answer.data.sessions.w.agentSnapshotId).toMatch(/^[0-9a-f]{64}$/);
    });

    it('is a plain read when no waiting session names the retired agent, or the cwd is refused', async () => {
      const rename = vi.fn();
      for (const extra of [{ status: 'active' }, { agentType: 'sm' }, { agentCli: 'codex' }]) {
        seed(extra);
        const before = fs.readFileSync(file(), 'utf8');
        expect(await ipc.loadActiveIndexRenamed(root, { ...roots, rename })).toEqual(ipc.loadActiveIndex(root, roots));
        expect(fs.readFileSync(file(), 'utf8')).toBe(before);
      }
      expect(await ipc.loadActiveIndexRenamed(path.join(os.tmpdir(), 'not-a-project'), { ...roots, rename }))
        .toEqual({ exists: false, data: null, refused: true, reason: 'not-registered' });
      expect(rename).not.toHaveBeenCalled();
    });

    it.each([
      ['refuses', async () => ({ ok: false, code: 'persona_missing', message: 'no sm' })],
      ['throws', async () => { throw new Error('boom'); }],
    ])('answers with the list as it is when the rename %s, and does not try again', async (_name, impl) => {
      seed();
      const rename = vi.fn(impl);
      for (let i = 0; i < 2; i++) {
        const answer = await ipc.loadActiveIndexRenamed(root, { ...roots, rename });
        expect(answer.data.sessions.w.agentType).toBe('architect');
      }
      expect(rename).toHaveBeenCalledTimes(1);
    });

    /**
     * Every channel registerPromptSessionsReadHandlers registers, by name.
     * The `ipcMain` stub only lives for the register call.
     */
    function registeredHandlers() {
      const electronPath = require.resolve('electron');
      const prior = require.cache[electronPath];
      const handlers = new Map();
      require.cache[electronPath] = {
        id: electronPath,
        filename: electronPath,
        loaded: true,
        exports: { ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) } },
      };
      try {
        ipc.registerPromptSessionsReadHandlers();
      } finally {
        if (prior) require.cache[electronPath] = prior;
        else delete require.cache[electronPath];
      }
      return handlers;
    }

    it('is what the registered channel answers with', async () => {
      const config = require('../config.cjs');
      const priorHome = process.env.HOME;
      const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'psipc-home-')));
      try {
        // The handler takes no deps: its project list and agent folder are the real defaults, under HOME.
        const agentsDir = path.join(home, '.claude', 'agents');
        const appDir = path.join(home, '.claude', 'session-manager');
        fs.mkdirSync(agentsDir, { recursive: true });
        fs.mkdirSync(appDir, { recursive: true });
        fs.writeFileSync(path.join(agentsDir, 'sm.md'), '---\nname: sm\ndescription: test\nmodel: opus\neffort: medium\n---\nBODY\n');
        fs.writeFileSync(path.join(appDir, 'tabs.json'), JSON.stringify({ tabs: [{ cwd: root }] }));
        process.env.HOME = home;
        expect(os.homedir()).toBe(home);
        config.addAllowedRoot(home);
        config.addAllowedRoot(root);
        ipc.__resetRegisteredRootsCacheForTests();
        seed();

        const answer = await registeredHandlers().get('promptSessions:load-active-index')(null, { cwd: root });

        expect(answer.exists).toBe(true);
        expect(answer.data.sessions.w).toMatchObject({ agentType: 'sm', status: 'proposed' });
        expect(answer.data.sessions.w.agentSnapshotId).toMatch(/^[0-9a-f]{64}$/);
      } finally {
        if (priorHome === undefined) delete process.env.HOME;
        else process.env.HOME = priorHome;
        ipc.__resetRegisteredRootsCacheForTests();
        config.removeAllowedRoot(home);
        config.removeAllowedRoot(root);
        fs.rmSync(home, { recursive: true, force: true });
      }
    });
  });
});
