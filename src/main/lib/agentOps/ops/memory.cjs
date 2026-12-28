'use strict';
/**
 * Memory agent ops — every op calls the SAME function its memory:* IPC handler
 * calls (memoryTool.cjs / memoryAggregate.cjs) and validates args with the SAME
 * zod schema (ipcSchemas.cjs `schemas`). memory.delete / memory.archive keep the
 * default humanQuote:true (they remove an entry from what agents load); the other
 * sets are reversible edits and opt out. memory.ask reuses memoryAssist.ask, which
 * already pins --model and takes a sessionSlots slot — nothing new is spawned.
 * memory.weekly_review_run has no IPC twin: it starts the weekly review Task of
 * lib/tasks/memoryConsolidation.cjs and needs the human's quote, because that Task
 * spends model usage and commits to the project.
 * Test seam: ctx.deps.memoryImpl overrides any function in defaultImpl().
 */
const path = require('node:path');
const { z } = require('zod');
const { defineOp } = require('../agentOps.cjs');
const { schemas: s } = require('../../../ipcSchemas.cjs');

function defaultImpl() {
  const mt = () => require('../../../memoryTool.cjs');
  return {
    list: (/** @type {any} */ a) => mt().list(a),
    read: (/** @type {any} */ a) => mt().read(a),
    write: (/** @type {any} */ a) => mt().write(a),
    create: (/** @type {any} */ a) => mt().create(a),
    deleteEntry: (/** @type {any} */ a) => mt().deleteEntry(a),
    stale: (/** @type {any} */ a) => mt().stale(a),
    agents: (/** @type {any} */ a) => mt().agents(a),
    verifyEntry: (/** @type {any} */ a) => mt().verifyEntry(a),
    archiveEntry: (/** @type {any} */ a) => mt().archiveEntry(a),
    restoreEntry: (/** @type {any} */ a) => mt().restoreEntry(a),
    listArchivedEntries: (/** @type {any} */ a) => mt().listArchivedEntries(a),
    askMemory: (/** @type {any} */ a) => mt().askMemory(a),
    proposeFix: (/** @type {any} */ a) => mt().proposeFix(a),
    aggregate: (/** @type {any} */ a) => require('../../../memoryAggregate.cjs').aggregate(a),
    runWeeklyReview: (/** @type {any} */ a) => require('../../tasks/memoryConsolidation.cjs').runConsolidationNow(a),
  };
}

/** @param {any} ctx */
function impl(ctx) {
  return { ...defaultImpl(), ...((ctx && ctx.deps && ctx.deps.memoryImpl) || {}) };
}

/** @param {string} fn */
const via = (fn) => (/** @type {any} */ args, /** @type {any} */ ctx) => /** @type {any} */ (impl(ctx))[fn](args);

/** [name, kind, ipc fn, schema, summary, humanQuote?] */
/** @type {Array<[string, 'get'|'set', string, any, string, boolean?]>} */
const SPECS = [
  ['memory.list', 'get', 'list', s.memoryList, 'List memory entries for a workspace/cwd (or a subagent via agent).'],
  ['memory.read', 'get', 'read', s.memoryRead, 'Read one memory entry by name.'],
  ['memory.list_archived', 'get', 'listArchivedEntries', s.memoryListArchived, 'List archived memory entry names.'],
  ['memory.stale', 'get', 'stale', s.memoryStale, 'Score memory entries for staleness (dead paths, refs).'],
  ['memory.aggregate', 'get', 'aggregate', s.memoryAggregate, 'Memory clusters for a workspace (cached; refresh runs a slot-gated, model-pinned claude -p).'],
  ['memory.agents', 'get', 'agents', s.memoryAgents, 'List subagents that keep their own memory.'],
  ['memory.ask', 'get', 'askMemory', s.memoryAsk, 'Ask a question over the memory folder (slot-gated, model-pinned claude -p); returns answer + citations.'],
  ['memory.write', 'set', 'write', s.memoryWrite, 'Overwrite one memory entry.', false],
  ['memory.create', 'set', 'create', s.memoryCreate, 'Create a memory entry and its index line.', false],
  ['memory.restore', 'set', 'restoreEntry', s.memoryRestore, 'Restore an archived memory entry.', false],
  ['memory.verify', 'set', 'verifyEntry', s.memoryVerify, 'Mark a memory entry verified now.', false],
  ['memory.propose_fix', 'set', 'proposeFix', s.memoryProposeFix, 'Propose a fix (update/delete/fold/keep) for one entry; writes nothing.', false],
  ['memory.delete', 'set', 'deleteEntry', s.memoryDelete, 'Delete a memory entry (needs the human\'s quote).'],
  ['memory.archive', 'set', 'archiveEntry', s.memoryArchive, 'Archive a memory entry (needs the human\'s quote).'],
];

const ops = SPECS.map(([name, kind, fn, args, summary, humanQuote]) => defineOp({
  name, kind, summary, args, run: via(fn), ...(humanQuote === false ? { humanQuote: false } : {}),
}));

ops.push(defineOp({
  name: 'memory.weekly_review_run',
  kind: 'set',
  summary: 'Start one weekly MD network review for a project now, without waiting for the weekly timer (needs the human\'s quote). Answers { started, reason } at once; the result reaches the owner like a timer run\'s. Refused while Tasks are off, a review runs, usage is held, or one finished in the last 24 hours.',
  args: z.object({
    cwd: z.string().min(1).max(4096).refine((s) => path.isAbsolute(s), 'cwd must be absolute'),
  }).strict(),
  succeeded: (/** @type {any} */ r) => r.started === true,
  run: via('runWeeklyReview'),
}));

module.exports = ops;
