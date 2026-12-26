'use strict';
/**
 * Project Home agent ops — Knowledge Pages, Project Brief, project folders, doc
 * edit, supervisor tick and heap snapshot. Each op calls the SAME function its IPC
 * handler calls and validates args with the SAME zod schema (ipcSchemas.cjs), made
 * strict where the IPC schema is not. Destructive / spending ops (page.delete,
 * project.folder_archive, doc.edit, diagnostics.heap_snapshot) keep the default
 * humanQuote:true. doc.edit is runDocEdit — already pins --model sonnet and takes a
 * sessionSlots slot. Test seam: ctx.deps.projectHomeImpl overrides defaultImpl().
 */
const { z } = require('zod');
const { defineOp } = require('../agentOps.cjs');
const { schemas: s } = require('../../../ipcSchemas.cjs');

const M = '../../../';
/** @param {any} [ctx] */
function defaultImpl(ctx) {
  return {
    pageGet: (/** @type {any} */ a) => require(M + 'projectPages.cjs').get(a),
    pageMdNetwork: (/** @type {any} */ a) => require(M + 'projectPages.cjs').mdNetwork(a),
    pageMdReview: (/** @type {any} */ a) => require(M + 'projectPages.cjs').mdReview(a),
    pageRename: (/** @type {any} */ a) => require(M + 'projectPages.cjs').renameEntry(a),
    pageDelete: (/** @type {any} */ a) => require(M + 'projectPages.cjs').deleteEntry(a),
    briefGet: (/** @type {any} */ a) => require(M + 'projectBrief.cjs').get(a),
    briefRefresh: (/** @type {any} */ a) => require(M + 'projectBrief.cjs').refresh(a),
    briefSetPin: (/** @type {any} */ a) => require(M + 'projectBrief.cjs').setPin(a),
    briefUpdate: (/** @type {any} */ a) => require(M + 'projectBrief.cjs').update(a),
    folderCreate: (/** @type {any} */ a) => require('../../projectFolder.cjs').createProjectFolder(a),
    folderArchive: (/** @type {any} */ a) => require(M + 'projectPages.cjs').archiveProject(a),
    docEdit: (/** @type {any} */ a) => require(M + 'docEdit.cjs').runDocEdit(a),
    supervisorTick: async () => { await require(M + 'supervisor.cjs').supervisorTick(); return { ok: true }; },
    heapSnapshot: () => {
      // The app's main window only (index.cjs getWindow) — never some other live window.
      const getWindow = ctx && ctx.deps && ctx.deps.getWindow;
      const win = typeof getWindow === 'function' ? getWindow() : null;
      if (!win || win.isDestroyed()) throw new Error('heap snapshot: main window is not available (closed or destroyed)');
      return require(M + 'heapSnapshot.cjs').captureSnapshot(win);
    },
  };
}

/** @param {any} ctx @returns {any} */
function impl(ctx) {
  return { ...defaultImpl(ctx), ...((ctx && ctx.deps && ctx.deps.projectHomeImpl) || {}) };
}

const EMPTY = z.object({}).strict();

// One human answer authorizes one call, so a question that named several entries needs them all in it.
const pageDeleteArgs = z.union([
  s.projectPagesDelete,
  z.object({
    cwd: s.projectPagesDelete.shape.cwd,
    entries: z.array(z.object({ kind: s.projectPagesDelete.shape.kind, id: s.projectPagesDelete.shape.id }).strict())
      .min(1).max(50)
      .refine((/** @type {any[]} */ l) => new Set(l.map((e) => `${e.kind}/${e.id}`)).size === l.length, 'entries must not repeat'),
  }).strict(),
]);

/** One entry, or each of `entries` in turn; one failure never stops the rest. @param {any} a @param {any} ctx */
async function deletePages(a, ctx) {
  const { pageDelete } = impl(ctx);
  if (!a.entries) return pageDelete(a);
  const results = [];
  for (const { kind, id } of a.entries) {
    try {
      const r = await pageDelete({ cwd: a.cwd, kind, id });
      results.push({ kind, id, ...r });
    } catch (e) {
      results.push({ kind, id, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }
  const deleted = results.filter((r) => r.ok).length;
  return { ok: deleted === results.length, deleted, failed: results.length - deleted, results };
}

module.exports = [
  defineOp({ name: 'page.get', kind: 'get', summary: 'Project Home Knowledge Pages + Video library for a cwd (project-pages:get).',
    args: s.projectPagesCwd, run: (a, ctx) => impl(ctx).pageGet(a) }),
  defineOp({ name: 'page.md_network', kind: 'get', summary: 'Markdown-network census for a cwd (project-pages:md-network).',
    args: s.projectPagesMdNetwork, run: (a, ctx) => impl(ctx).pageMdNetwork(a) }),
  defineOp({ name: 'brief.get', kind: 'get', summary: 'Project Brief + its sources for a cwd (project-brief:get).',
    args: s.projectBriefCwd, run: (a, ctx) => impl(ctx).briefGet(a) }),
  defineOp({ name: 'page.rename', kind: 'set', humanQuote: false, summary: 'Rename a Knowledge Page or Video entry (project-pages:rename).',
    args: s.projectPagesRename, run: (a, ctx) => impl(ctx).pageRename(a) }),
  defineOp({ name: 'page.md_review', kind: 'set', humanQuote: false, summary: 'Newest Review MD network record + per-Epic validation records (project-pages:md-review).',
    args: s.projectPagesMdReview, run: (a, ctx) => impl(ctx).pageMdReview(a) }),
  defineOp({ name: 'brief.refresh', kind: 'set', humanQuote: false, summary: 'Regenerate the Project Brief via one slotted, model-pinned claude -p (project-brief:refresh).',
    args: s.projectBriefCwd, run: (a, ctx) => impl(ctx).briefRefresh(a) }),
  defineOp({ name: 'brief.set_pin', kind: 'set', humanQuote: false, summary: 'Pin/unpin a Brief block (project-brief:set-pin).',
    args: s.projectBriefSetPin, run: (a, ctx) => impl(ctx).briefSetPin(a) }),
  defineOp({ name: 'brief.update', kind: 'set', humanQuote: false, summary: 'Hand-edit Brief fields (project-brief:update).',
    args: s.projectBriefUpdate, run: (a, ctx) => impl(ctx).briefUpdate(a) }),
  defineOp({ name: 'project.folder_create', kind: 'set', humanQuote: false, summary: 'Create a new project folder under parentDir (app:create-project-folder).',
    args: s.appCreateProjectFolder, run: (a, ctx) => impl(ctx).folderCreate(a) }),
  defineOp({ name: 'supervisor.tick', kind: 'set', humanQuote: false, summary: 'Run one supervisor tick now (supervisor:tick-now).',
    args: EMPTY, run: (_a, ctx) => impl(ctx).supervisorTick() }),
  defineOp({ name: 'page.delete', kind: 'set', summary: 'Delete Knowledge Page or Video entries (project-pages:delete): one { cwd, kind, id }, or every entry the human agreed to in one call { cwd, entries: [{ kind, id }] } (max 50), with a result per entry. The answer is used up once any entry is deleted.',
    args: pageDeleteArgs, succeeded: (/** @type {any} */ r) => !!r && (r.ok === true || r.deleted > 0), run: deletePages }),
  defineOp({ name: 'project.folder_archive', kind: 'set', summary: 'Move ~/.claude/projects/<encoded> into projects-archive (app:archive-project).',
    args: s.archiveProject.strict(), run: (a, ctx) => impl(ctx).folderArchive(a) }),
  defineOp({ name: 'doc.edit', kind: 'set', summary: 'Rewrite a span with one slotted claude -p --model sonnet (docedit:run).',
    args: s.docEditRun, run: (a, ctx) => impl(ctx).docEdit(a) }),
  defineOp({ name: 'diagnostics.heap_snapshot', kind: 'set', summary: 'Write a renderer V8 heap snapshot; needs SM_HEAP_SNAPSHOT=1 (diagnostics:heap-snapshot).',
    args: EMPTY, run: (_a, ctx) => impl(ctx).heapSnapshot() }),
];
