'use strict';
const ops = require('../ops/projectHome.cjs');
const { buildRegistry } = require('../agentOps.cjs');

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
