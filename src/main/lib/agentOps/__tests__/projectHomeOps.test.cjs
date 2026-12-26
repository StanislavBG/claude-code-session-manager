'use strict';
const ops = require('../ops/projectHome.cjs');
const { buildRegistry, registerAgentOpsRoutes } = require('../agentOps.cjs');

const byName = new Map(ops.map((o) => [o.name, o]));
const CWD = '/home/u/p';

// [op, kind, humanQuote, impl fn, valid args]
const CASES = [
  ['page.get', 'get', false, 'pageGet', { cwd: CWD }],
  ['page.md_network', 'get', false, 'pageMdNetwork', { cwd: CWD }],
  ['brief.get', 'get', false, 'briefGet', { cwd: CWD }],
  ['page.rename', 'set', false, 'pageRename', { cwd: CWD, kind: 'knowledge', id: 'overview', title: 'New' }],
  ['page.md_review', 'set', false, 'pageMdReview', { cwd: CWD, epicIds: ['e1'] }],
  ['brief.refresh', 'set', false, 'briefRefresh', { cwd: CWD }],
  ['brief.set_pin', 'set', false, 'briefSetPin', { cwd: CWD, block: 'what', pinned: true }],
  ['brief.update', 'set', false, 'briefUpdate', { cwd: CWD, patch: { purpose: 'x' } }],
  ['project.folder_create', 'set', false, 'folderCreate', { parentDir: '/home/u', name: 'new' }],
  ['supervisor.tick', 'set', false, 'supervisorTick', {}],
  ['page.delete', 'set', true, 'pageDelete', { cwd: CWD, kind: 'video', id: 'overview' }],
  ['project.folder_archive', 'set', true, 'folderArchive', { encoded: '-home-u-p' }],
  ['doc.edit', 'set', true, 'docEdit', { path: '~/p/a.md', before: 'a', instruction: 'b' }],
  ['diagnostics.heap_snapshot', 'set', true, 'heapSnapshot', {}],
];

describe('projectHome agent ops', () => {
  test('exactly the PRD ops, registrable', () => {
    expect([...byName.keys()].sort()).toEqual(CASES.map((c) => c[0]).sort());
    expect(() => buildRegistry(ops)).not.toThrow();
  });

  test.each(CASES)('%s: kind/humanQuote, strict args, calls injected fn', async (name, kind, hq, fn, args) => {
    const op = byName.get(name);
    expect(op.kind).toBe(kind);
    expect(op.humanQuote).toBe(hq);
    const parsed = op.args.safeParse(args);
    expect(parsed.success).toBe(true);
    expect(op.args.safeParse({ ...args, extra: 1 }).success).toBe(false);
    const calls = [];
    const projectHomeImpl = { [fn]: (a) => { calls.push(a); return { fn }; } };
    const out = await op.run(parsed.data, { deps: { projectHomeImpl } });
    expect(out).toEqual({ fn });
    expect(calls).toHaveLength(1);
    if (Object.keys(args).length) expect(calls[0]).toEqual(parsed.data);
  });

  test('defaults bind the IPC-handler functions', () => {
    const pages = require('../../../projectPages.cjs');
    const brief = require('../../../projectBrief.cjs');
    for (const f of ['get', 'mdNetwork', 'mdReview', 'renameEntry', 'deleteEntry', 'archiveProject']) expect(typeof pages[f]).toBe('function');
    for (const f of ['get', 'refresh', 'setPin', 'update']) expect(typeof brief[f]).toBe('function');
    expect(typeof require('../../../docEdit.cjs').runDocEdit).toBe('function');
    expect(typeof require('../../../supervisor.cjs').supervisorTick).toBe('function');
    expect(typeof require('../../../heapSnapshot.cjs').captureSnapshot).toBe('function');
    expect(typeof require('../../projectFolder.cjs').createProjectFolder).toBe('function');
  });

  test('doc.edit path (runDocEdit) pins --model and takes a sessionSlots slot', async () => {
    const { runDocEdit } = require('../../../docEdit.cjs');
    const os = require('os');
    const seen = [];
    const slots = { acquire: (k) => { seen.push(['acquire', k]); return 't1'; }, release: (t) => seen.push(['release', t]) };
    const res = await runDocEdit({ path: os.homedir() + '/x.md', before: 'a', instruction: 'b' }, {
      sessionSlots: slots,
      runClaudeP: async (_p, opts) => { seen.push(['run', opts.model]); return { ok: true, out: '{"after":"z"}' }; },
    });
    expect(res.ok).toBe(true);
    expect(seen).toEqual([['acquire', 'doc-edit'], ['run', 'sonnet'], ['release', 't1']]);
  });
});

describe('diagnostics.heap_snapshot uses ctx.deps.getWindow only', () => {
  const op = byName.get('diagnostics.heap_snapshot');
  test('getWindow() null throws a clear error', () => {
    expect(() => op.run({}, { deps: { getWindow: () => null } })).toThrow(/main window is not available/);
  });
  test('destroyed window throws a clear error', () => {
    expect(() => op.run({}, { deps: { getWindow: () => ({ isDestroyed: () => true }) } })).toThrow(/main window is not available/);
  });
  test('no getWindow dep throws', () => {
    expect(() => op.run({}, { deps: {} })).toThrow(/main window is not available/);
  });
});

describe('page.delete with entries', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { Readable } = require('stream');
  const { opsPath } = require('../../opsOwnership.cjs');
  const op = byName.get('page.delete');
  let cwd;

  beforeEach(() => { cwd = fs.mkdtempSync(path.join(os.homedir(), '.sm-page-delete-')); });
  afterEach(() => { fs.rmSync(cwd, { recursive: true, force: true }); });

  /** Real route + real deleteEntry; only the ledger, context and audit are stubbed. */
  function setup() {
    const routes = {};
    const audits = [];
    registerAgentOpsRoutes({ registerRoute: (_m, p, h) => { routes[p] = h; } }, {
      ops, resolveProjectContext: () => ({ epicId: 'E1', cwd }),
      findHumanWords: (_s, q) => ({ key: q }), appendAuditEvent: (k, f) => audits.push([k, f]),
    });
    const call = async (args) => {
      const out = { status: 0, body: null };
      const res = { headersSent: false, setHeader() {}, writeHead(c) { out.status = c; return res; }, end(b) { out.body = JSON.parse(b); } };
      const req = Readable.from([Buffer.from(JSON.stringify({ op: 'page.delete', args, originClaudeSessionId: 's1', humanRequestQuote: 'yes' }))]);
      await routes['/admin/ops/set'](req, res);
      return out;
    };
    return { call, audits };
  }
  const FOLDER = { video: 'videos', knowledge: 'knowledge' };
  const dirOf = (kind, id) => opsPath(cwd, 'project-pages', FOLDER[kind], id);
  const seed = (kind, id) => { fs.mkdirSync(dirOf(kind, id), { recursive: true }); fs.writeFileSync(path.join(dirOf(kind, id), 'meta.json'), '{}'); };

  test('one answer deletes several videos and pages; the same answer is then refused', async () => {
    const { call, audits } = setup();
    seed('video', 'v1'); seed('video', 'v2'); seed('video', 'keep'); seed('knowledge', 'p1');
    const r = await call({ cwd, entries: [{ kind: 'video', id: 'v1' }, { kind: 'video', id: 'v2' }, { kind: 'knowledge', id: 'p1' }] });
    expect(r.body.result).toEqual({ ok: true, deleted: 3, failed: 0, results: [
      { kind: 'video', id: 'v1', ok: true }, { kind: 'video', id: 'v2', ok: true }, { kind: 'knowledge', id: 'p1', ok: true }] });
    expect(fs.existsSync(dirOf('video', 'v1')) || fs.existsSync(dirOf('video', 'v2')) || fs.existsSync(dirOf('knowledge', 'p1'))).toBe(false);
    const again = await call({ cwd, entries: [{ kind: 'video', id: 'keep' }] });
    expect([again.status, again.body.error]).toEqual([409, 'request_already_used']);
    expect(fs.existsSync(dirOf('video', 'keep'))).toBe(true);
    expect(audits).toHaveLength(1);
  });

  test('a partial failure reports each entry and uses up the answer', async () => {
    const { call, audits } = setup();
    seed('video', 'v1');
    const r = await call({ cwd, entries: [{ kind: 'video', id: 'gone' }, { kind: 'video', id: 'v1' }] });
    expect(r.body.result).toMatchObject({ ok: false, deleted: 1, failed: 1, results: [{ id: 'gone', ok: false, error: expect.any(String) }, { id: 'v1', ok: true }] });
    expect(audits).toHaveLength(1);
    expect((await call({ cwd, entries: [{ kind: 'video', id: 'gone' }] })).status).toBe(409);
  });

  test('when nothing was deleted the answer stays usable', async () => {
    const { call, audits } = setup();
    expect((await call({ cwd, entries: [{ kind: 'video', id: 'gone' }] })).body.result).toMatchObject({ ok: false, deleted: 0 });
    expect(audits).toHaveLength(0);
    seed('video', 'v1');
    expect((await call({ cwd, kind: 'video', id: 'v1' })).body.result).toEqual({ ok: true });
  });

  test('bad lists are rejected, and ops.list shows both forms', () => {
    const e = { kind: 'video', id: 'v1' };
    for (const args of [{ cwd, entries: [] }, { cwd, entries: [e, e] }, { cwd, ...e, entries: [e] },
      { cwd, entries: [{ kind: 'video', id: '../x' }] }, { cwd, entries: Array.from({ length: 51 }, (_, i) => ({ kind: 'video', id: `v${i}` })) }]) {
      expect(op.args.safeParse(args).success).toBe(false);
    }
    const { listOps } = require('../agentOps.cjs');
    const shown = JSON.stringify(listOps(buildRegistry(ops)).find((o) => o.name === 'page.delete').args);
    expect(shown).toContain('"entries"');
    expect(shown).toContain('"id"');
  });
});
