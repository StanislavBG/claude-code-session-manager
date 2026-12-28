'use strict';

/**
 * needsYouStore.cjs — machine-level store of "Needs you" items: questions an
 * outside app on this machine needs the owner to decide, so they can show in
 * the Dashboard's Needs you list instead of one inbox per app.
 *
 * File: schedulerHome()/needs-you.json = { version: 1, items }.
 * Writes are atomic (writeJsonAtomic) and serialized through one queue.
 * A missing or corrupt file reads as empty; a corrupt file is set aside as
 * `needs-you.json.corrupt-<ms>` at the next write. Answered or withdrawn items
 * older than 14 days are dropped at the next write.
 *
 * Also posts tool-risk 'confirm' requests (app 'tool-risk'): the guard hook
 * appends them to a JSONL and drainConfirmationRequests turns each into one
 * item + one job.confirmation_requested Epic event, deduped by tool + digest.
 *
 * Session notes (app 'session.<project>') name a step only the owner can do:
 * at most one open note per session from the session itself and one from the app
 * (`from`), and never an Epic event.
 */

const fsp = require('node:fs/promises');
const path = require('node:path');
const { z } = require('zod');
const { writeJsonAtomic } = require('../util/atomicFs.cjs');
const { needsYouPath } = require('../scheduler/schedulerPaths.cjs');
const { normalizeExternalRef } = require('../epic/externalRef.cjs');

const STORE_VERSION = 1;
const MAX_OPEN_PER_APP = 10;
const MAX_OPEN_TOTAL = 50;
const RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const STATUSES = /** @type {const} */ (['open', 'answered', 'withdrawn']);

/** App prefix of session notes (postSessionNote). */
const SESSION_APP_PREFIX = 'session.';
const MAX_APP_LENGTH = 40;

const AppSchema = z.string().regex(/^[A-Za-z0-9._-]{1,40}$/, 'app must be 1 to 40 letters, digits, . _ or -');

/**
 * Runs a value through normalizeExternalRef; `required` refuses absent values.
 * The input is `.optional()` so zod 4 lets a missing key reach the transform
 * (a bare z.unknown().transform() rejects it as "expected nonoptional").
 */
function refSchema(label, required) {
  return z.unknown().optional().transform((v, ctx) => {
    if (required && (v === undefined || v === null)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${label} is required.` });
      return z.NEVER;
    }
    const r = normalizeExternalRef(v);
    if (!r.ok) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: r.error.replace(/^externalRef/, label) });
      return z.NEVER;
    }
    return r.value;
  });
}

const TitleSchema = z.string().min(1).max(200).refine((s) => !/[\r\n]/.test(s), 'title must be one line');
const WhySchema = z.string().max(1000);
const LinkSchema = z.string().max(2000).regex(/^https?:\/\//, 'link must start with http:// or https://');
// Optional Epic link: an item posted with both epicId and cwd (the Epic's
// project root) also lands on that Epic's event log (job.needs_input on create,
// human.answer on answer). Stored only when given, so unlinked items keep their shape.
const EpicIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/, 'epicId must be a safe Epic id');
const CwdSchema = z.string().min(1).max(4096).refine((s) => path.isAbsolute(s), 'cwd must be an absolute path');
// Optional replacement key: a new item withdraws the other open items of its app + group.
const GroupSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,80}$/, 'group must be 1 to 80 letters, digits, . _ : or -');
const OptionsSchema = z.array(z.string().min(1).max(80)).min(2).max(5)
  .refine((opts) => new Set(opts).size === opts.length, 'options must be distinct');

const NeedsYouPostSchema = z.object({
  app: AppSchema,
  id: refSchema('id', true),
  title: TitleSchema,
  why: WhySchema.optional(),
  link: LinkSchema.optional(),
  options: OptionsSchema.optional(),
  externalRef: refSchema('externalRef', false),
  epicId: EpicIdSchema.optional(),
  cwd: CwdSchema.optional(),
  group: GroupSchema.optional(),
});

const KeySchema = z.object({ app: AppSchema, id: refSchema('id', true) });

/** Who wrote a session note: the session's own agent, or the app about that session. */
const NoteFromSchema = z.enum(['session', 'app']);
/** @typedef {z.infer<typeof NoteFromSchema>} NoteFrom */

const StoredItemSchema = z.object({
  app: AppSchema,
  id: z.string().min(1),
  title: TitleSchema,
  why: z.string(),
  link: LinkSchema.nullable(),
  options: OptionsSchema.nullable(),
  externalRef: z.string().nullable(),
  status: z.enum(STATUSES),
  answer: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  answeredAt: z.string().nullable(),
  epicId: EpicIdSchema.optional(),
  cwd: CwdSchema.optional(),
  group: GroupSchema.optional(),
  // Session notes only, set by postSessionNote; a note without it counts as 'session'.
  from: NoteFromSchema.optional(),
});

/** @typedef {z.infer<typeof StoredItemSchema>} NeedsYouItem */

// --- serialized writes ------------------------------------------------------

let writeChain = Promise.resolve();
/** @template T @param {() => Promise<T>} fn @returns {Promise<T>} */
function serialize(fn) {
  const run = writeChain.then(fn, fn);
  writeChain = run.then(() => undefined, () => undefined);
  return run;
}

// --- read / write -----------------------------------------------------------

/** Returns { state: 'missing'|'corrupt'|'unreadable'|'ok', items }. Never throws. */
async function readStore(filePath) {
  let text;
  try {
    text = await fsp.readFile(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return { state: 'missing', items: [] };
    console.warn(`[needsYouStore] cannot read ${filePath}:`, err && err.message);
    return { state: 'unreadable', items: [] };
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return { state: 'corrupt', items: [] };
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { state: 'corrupt', items: [] };
  const list = Array.isArray(raw.items) ? raw.items : [];
  const items = [];
  const seen = new Set();
  let dropped = 0;
  for (const entry of list) {
    const r = StoredItemSchema.safeParse(entry);
    const key = r.success ? `${r.data.app}\u0000${r.data.id}` : '';
    if (r.success && !seen.has(key)) {
      seen.add(key);
      items.push(r.data);
    } else {
      dropped++;
    }
  }
  if (dropped > 0) console.warn(`[needsYouStore] dropped ${dropped} invalid item(s) from ${filePath}`);
  return { state: 'ok', items };
}

/** Load for a write. MUST run inside serialize. Sets a corrupt file aside. */
async function loadForWrite(filePath) {
  const cur = await readStore(filePath);
  if (cur.state === 'unreadable') throw new Error(`needs-you store is unreadable: ${filePath}`);
  if (cur.state === 'corrupt') {
    const quarantine = `${filePath}.corrupt-${Date.now()}`;
    await fsp.rename(filePath, quarantine);
    console.warn(`[needsYouStore] ${filePath} is unparseable; preserved as ${quarantine}`);
  }
  return cur.items;
}

function prune(items, nowMs) {
  return items.filter((it) => {
    if (it.status === 'open') return true;
    const closedAt = Date.parse(it.answeredAt || it.updatedAt);
    return !(Number.isFinite(closedAt) && nowMs - closedAt > RETENTION_MS);
  });
}

async function writeStore(filePath, items) {
  await writeJsonAtomic(filePath, { version: STORE_VERSION, items: prune(items, Date.now()) });
}

/**
 * Append one event for an item linked to an Epic (epicId + cwd). Never throws:
 * an append failure is logged so the store write it follows still succeeds.
 * A session note is not a question, so it never appends one.
 * @param {NeedsYouItem} item
 * @param {Record<string, unknown>} event
 */
async function emitItemEvent(item, event) {
  if (!item || !item.epicId || !item.cwd || item.app.startsWith(SESSION_APP_PREFIX)) return;
  try {
    const { appendEpicEvent } = require('../epic/epicEventLog.cjs');
    await appendEpicEvent(item.cwd, item.epicId, event);
  } catch (err) {
    console.error('[needsYouStore] event append failed', item.epicId, event.kind, err && err.message ? err.message : err);
  }
}

function limitError(message) {
  const err = /** @type {Error & { code: string }} */ (new Error(message));
  err.code = 'NEEDS_YOU_LIMIT';
  return err;
}

// --- public API ---------------------------------------------------------------

/**
 * @param {{ app?: string, status?: string }} [filter]
 * @returns {Promise<NeedsYouItem[]>}
 */
async function listNeedsYou(filter = {}) {
  const { app, status } = filter || {};
  const { items } = await readStore(needsYouPath());
  return items.filter((it) => (app === undefined || it.app === app) && (status === undefined || it.status === status));
}

/** The caller fields a post may set on an open item. */
function callerKey(item) {
  return JSON.stringify([item.title, item.why, item.link, item.options, item.externalRef]);
}

/**
 * Create an open item, or replace title/why/link/options/externalRef of an
 * existing open item with the same app + id (a left-out field is cleared).
 * A closed item is returned unchanged. `changed` is decided inside the write
 * queue: true on create or when a stored field differs; an identical re-post
 * writes nothing and keeps updatedAt.
 * A new item with a `group` withdraws every other open item of its app + group
 * in the same write (`replaced`); a re-post never changes the stored group.
 * @param {unknown} input
 * @returns {Promise<{ item: NeedsYouItem, created: boolean, changed: boolean, replaced?: NeedsYouItem[] }>}
 */
async function postNeedsYou(input) {
  return postItem(input, (item) => ({
    kind: 'job.needs_input',
    app: item.app,
    id: item.id,
    title: item.title,
    ...(item.options ? { options: item.options } : {}),
  }));
}

/** Throws NEEDS_YOU_LIMIT when `app`, or the whole store, has no room for one more open item. */
function assertRoomFor(items, app) {
  const open = items.filter((it) => it.status === 'open');
  if (open.filter((it) => it.app === app).length >= MAX_OPEN_PER_APP) {
    throw limitError(`${app} already has ${MAX_OPEN_PER_APP} open Needs you items.`);
  }
  if (open.length >= MAX_OPEN_TOTAL) {
    throw limitError(`There are already ${MAX_OPEN_TOTAL} open Needs you items.`);
  }
}

/**
 * The stored shape of a new open item.
 * @param {z.infer<typeof NeedsYouPostSchema>} data
 * @param {string} now
 * @returns {NeedsYouItem}
 */
function newOpenItem(data, now) {
  return {
    app: data.app,
    id: /** @type {string} */ (data.id),
    title: data.title,
    why: data.why ?? '',
    link: data.link ?? null,
    options: data.options ?? null,
    externalRef: data.externalRef ?? null,
    status: 'open',
    answer: null,
    createdAt: now,
    updatedAt: now,
    answeredAt: null,
    ...(data.epicId && data.cwd ? { epicId: data.epicId, cwd: data.cwd } : {}),
    ...(data.group ? { group: data.group } : {}),
  };
}

/** postNeedsYou with the Epic event a NEW item appends built by `createdEvent`. */
async function postItem(input, createdEvent) {
  const data = NeedsYouPostSchema.parse(input);
  const filePath = needsYouPath();
  const result = await serialize(async () => {
    const items = await loadForWrite(filePath);
    const now = new Date().toISOString();
    const existing = items.find((it) => it.app === data.app && it.id === data.id);
    if (existing) {
      if (existing.status !== 'open') return { item: existing, created: false, changed: false };
      const before = callerKey(existing);
      existing.title = data.title;
      existing.why = data.why ?? '';
      existing.link = data.link ?? null;
      existing.options = data.options ?? null;
      existing.externalRef = data.externalRef ?? null;
      if (callerKey(existing) === before) return { item: existing, created: false, changed: false };
      existing.updatedAt = now;
      await writeStore(filePath, items);
      return { item: existing, created: false, changed: true };
    }
    const replaced = data.group === undefined ? [] : items.filter((it) => it.status === 'open'
      && it.app === data.app && it.group === data.group);
    withdrawAll(replaced, now);
    // Throws before the write, so a refused post leaves the replaced items open on disk.
    assertRoomFor(items, data.app);
    const item = newOpenItem(data, now);
    items.push(item);
    await writeStore(filePath, items);
    return { item, created: true, changed: true, replaced };
  });
  if (result.created) await emitItemEvent(result.item, createdEvent(result.item));
  return result;
}

// --- tool-risk confirmation requests -------------------------------------------

const CONFIRM_APP = 'tool-risk';
const DIGEST_RE = /^[0-9a-f]{64}$/;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/**
 * One request line written by scripts/hooks/lib/guard-tool-risk-policy.cjs.
 * epicId / cwd are optional: without both, the item is posted unlinked.
 */
const ConfirmationRequestSchema = z.object({
  tool: z.string().min(1).max(300),
  argsDigest: z.string().regex(DIGEST_RE, 'argsDigest must be a sha256 hex digest'),
  jobSlug: z.string().min(1).max(300).nullable().optional(),
  epicId: z.string().nullable().optional(),
  cwd: z.string().nullable().optional(),
  rule: z.string().max(500).optional(),
  summary: z.string().max(500).optional(),
});

/**
 * Needs-you id of a request: one item per (tool, argsDigest). The digest alone
 * is not enough — every argument-less MCP call shares the digest of `{}`.
 */
function confirmationItemId(tool, digest) {
  const key = require('node:crypto').createHash('sha256').update(`${tool}\u0000${digest}`).digest('hex');
  return `confirm-${key.slice(0, 40)}`;
}

function oneLine(s, max) {
  const t = String(s).replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/**
 * Post one confirmation request: one Needs-you item, and — only when the item
 * is new — one job.confirmation_requested event on the Epic's log. A repeat
 * request for the same tool + args digest (from any job) changes nothing.
 * @param {unknown} input
 * @returns {Promise<{ item: NeedsYouItem, created: boolean, changed: boolean }>}
 */
async function postConfirmationRequest(input) {
  const req = ConfirmationRequestSchema.parse(input);
  const id = confirmationItemId(req.tool, req.argsDigest);
  const linked = typeof req.epicId === 'string' && SAFE_ID_RE.test(req.epicId)
    && typeof req.cwd === 'string' && path.isAbsolute(req.cwd);
  const what = req.summary && req.summary !== req.tool ? `${req.tool}: ${req.summary}` : req.tool;
  const why = [
    `A headless job${req.jobSlug ? ` (${req.jobSlug})` : ''} tried \`${oneLine(what, 400)}\`, which is marked 'confirm'${req.rule ? ` by rule \`${req.rule}\`` : ''}, and was refused.`,
    `Args digest: ${req.argsDigest}.`,
    'Approve resumes that same job session and lets this exact call (same arguments) run once; Deny keeps the job parked (confirmation_denied).',
  ].join(' ');
  const existing = (await listNeedsYou({ app: CONFIRM_APP })).find((it) => it.id === id);
  if (existing) return { item: existing, created: false, changed: false };
  return postItem({
    app: CONFIRM_APP,
    id,
    title: oneLine(`Confirm ${what}`, 200),
    why: why.slice(0, 1000),
    options: ['Approve', 'Deny'],
    ...(linked ? { epicId: req.epicId, cwd: req.cwd } : {}),
  }, (item) => ({
    kind: 'job.confirmation_requested',
    app: item.app,
    id: item.id,
    tool: req.tool,
    argsDigest: req.argsDigest,
    ...(req.jobSlug ? { jobSlug: req.jobSlug } : {}),
    ...(req.rule ? { rule: req.rule } : {}),
  }));
}

/**
 * Drain the guard's confirmation-requests JSONL: the file is renamed aside
 * first (so a guard appending meanwhile starts a fresh file), every valid line
 * is posted via postConfirmationRequest, and the drained copy is removed.
 * A missing file is a no-op. Never throws; a bad line or a failed post is logged.
 * @param {{ file?: string }} [opts] default: schedulerHome()/tool-confirmation-requests.jsonl
 * @returns {Promise<{ read: number, posted: number, created: number }>}
 */
async function drainConfirmationRequests(opts = {}) {
  const out = { read: 0, posted: 0, created: 0 };
  let file;
  try {
    const { confirmationRequestsPath } = require('../claude/toolRiskMarks.cjs');
    file = opts.file || confirmationRequestsPath(require('../scheduler/schedulerPaths.cjs').schedulerHome());
  } catch (err) {
    console.error('[needsYouStore] confirmation requests path unavailable', err && err.message);
    return out;
  }
  const draining = `${file}.draining-${process.pid}-${Date.now()}`;
  try {
    await fsp.rename(file, draining);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') console.error('[needsYouStore] cannot drain', file, err && err.message);
    return out;
  }
  let text = '';
  try {
    text = await fsp.readFile(draining, 'utf8');
  } catch (err) {
    console.error('[needsYouStore] cannot read', draining, err && err.message);
    return out;
  }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    out.read++;
    try {
      const r = await postConfirmationRequest(JSON.parse(line));
      out.posted++;
      if (r.created) out.created++;
    } catch (err) {
      console.error('[needsYouStore] confirmation request dropped:', err && err.message ? err.message : err);
    }
  }
  await fsp.rm(draining, { force: true }).catch(() => {});
  return out;
}

/** Apply `mutate` to the open item app+id; returns it, or null when none / mutate refuses. */
async function updateOpen(app, id, mutate) {
  const key = KeySchema.parse({ app, id });
  const filePath = needsYouPath();
  return serialize(async () => {
    const items = await loadForWrite(filePath);
    const item = items.find((it) => it.app === key.app && it.id === key.id);
    if (!item || item.status !== 'open') return null;
    const now = new Date().toISOString();
    if (!mutate(item, now)) return null;
    item.updatedAt = now;
    await writeStore(filePath, items);
    return item;
  });
}

/**
 * @param {{ app: string, id: string }} args
 * @returns {Promise<NeedsYouItem | null>}
 */
async function withdrawNeedsYou({ app, id }) {
  return updateOpen(app, id, (item) => {
    item.status = 'withdrawn';
    return true;
  });
}

// --- session notes ---------------------------------------------------------------

const SessionIdSchema = z.string().min(1, 'sessionId is required.');

/** `session.<project folder name>`, made safe for AppSchema. */
function sessionApp(cwd) {
  const project = path.basename(cwd).replace(/[^A-Za-z0-9._-]+/g, '-');
  return `${SESSION_APP_PREFIX}${project}`.slice(0, MAX_APP_LENGTH);
}

/** The open notes of one session, whatever project each was posted for; `from` keeps one kind. */
function openSessionNotes(items, sessionId, from) {
  return items.filter((it) => it.status === 'open'
    && it.app.startsWith(SESSION_APP_PREFIX) && it.id.startsWith(`${sessionId}:`)
    && (from === undefined || (it.from ?? 'session') === from));
}

function withdrawAll(notes, now) {
  for (const it of notes) {
    it.status = 'withdrawn';
    it.updatedAt = now;
  }
}

/**
 * Keep one open note per session and `from`: a step only the owner can do. Another
 * text replaces the open note with the same `from` in one write, never the other
 * one; the same step and why writes nothing.
 * A refused post throws before the write, so the old note stays open. The id
 * carries the time because a closed item keeps its id for RETENTION_MS.
 * @param {{ cwd: string, epicId: string, sessionId: string, step: string, why?: string, from?: NoteFrom }} args
 * @returns {Promise<NeedsYouItem>}
 */
async function postSessionNote({ cwd, epicId, sessionId, step, why, from = 'session' }) {
  const sid = SessionIdSchema.parse(sessionId);
  const author = NoteFromSchema.parse(from);
  const data = NeedsYouPostSchema.parse({
    app: sessionApp(CwdSchema.parse(cwd)), id: `${sid}:${Date.now()}`, title: step, why, epicId, cwd,
  });
  const filePath = needsYouPath();
  return serialize(async () => {
    const items = await loadForWrite(filePath);
    const current = openSessionNotes(items, sid, author);
    const same = current.find((it) => it.title === data.title && it.why === (data.why ?? ''));
    if (same) return same;
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    withdrawAll(current, now);
    assertRoomFor(items, data.app);
    let stamp = nowMs;
    while (items.some((it) => it.id === `${sid}:${stamp}`)) stamp++;
    const item = { ...newOpenItem({ ...data, id: `${sid}:${stamp}` }, now), from: author };
    items.push(item);
    await writeStore(filePath, items);
    return item;
  });
}

/**
 * Withdraw the open notes of one session: both kinds, or only those of `from`. Runs on every owner message, so it
 * reads with readStore (which never sets a corrupt file aside) and writes only
 * when a note matched.
 * @param {{ sessionId: string, from?: NoteFrom }} args
 * @returns {Promise<number>} how many were withdrawn
 */
async function clearSessionNotes({ sessionId, from }) {
  const sid = SessionIdSchema.parse(sessionId);
  const author = NoteFromSchema.optional().parse(from);
  const filePath = needsYouPath();
  return serialize(async () => {
    const { items } = await readStore(filePath);
    const notes = openSessionNotes(items, sid, author);
    if (notes.length === 0) return 0;
    withdrawAll(notes, new Date().toISOString());
    await writeStore(filePath, items);
    return notes.length;
  });
}

/**
 * Delete every item, open or closed, linked to one session (epicId + the exact
 * stored cwd). For a purge, so a store that cannot be read is an error, never
 * "0 removed", and a corrupt file is left in place. Appends no Epic event.
 * @param {{ cwd: string, epicId: string, dryRun?: boolean }} args
 * @returns {Promise<{ removed: number, file: string }>}
 */
async function removeEpicItems({ cwd, epicId, dryRun = false }) {
  const root = CwdSchema.parse(cwd);
  const epic = EpicIdSchema.parse(epicId);
  const file = needsYouPath();
  return serialize(async () => {
    const { state, items } = await readStore(file);
    if (state === 'corrupt' || state === 'unreadable') throw new Error(`needs-you store is ${state}: ${file}`);
    const kept = items.filter((it) => it.epicId !== epic || it.cwd !== root);
    const removed = items.length - kept.length;
    if (removed > 0 && !dryRun) await writeStore(file, kept);
    return { removed, file };
  });
}

/** The one answer an item without options accepts: the owner has read it and cleared it. */
const DONE_ANSWER = 'Done';

/** A tool-risk item is a clearance request, so it never closes through DONE_ANSWER. */
function acceptsAnswer(item, answer) {
  if (typeof answer !== 'string') return false;
  if (item.options) return item.options.includes(answer);
  return answer === DONE_ANSWER && item.app !== CONFIRM_APP;
}

/**
 * @param {{ app: string, id: string, answer: string }} args
 * @returns {Promise<NeedsYouItem | null>}
 */
async function answerNeedsYou({ app, id, answer }) {
  const item = await updateOpen(app, id, (it, now) => {
    if (!acceptsAnswer(it, answer)) return false;
    it.status = 'answered';
    it.answer = answer;
    it.answeredAt = now;
    return true;
  });
  if (item) {
    await emitItemEvent(item, { kind: 'human.answer', app: item.app, id: item.id, answer: item.answer });
  }
  return item;
}

module.exports = {
  NeedsYouPostSchema,
  listNeedsYou,
  postNeedsYou,
  withdrawNeedsYou,
  postSessionNote,
  clearSessionNotes,
  removeEpicItems,
  answerNeedsYou,
  postConfirmationRequest,
  drainConfirmationRequests,
  confirmationItemId,
  CONFIRM_APP,
  DONE_ANSWER,
  MAX_OPEN_PER_APP,
  MAX_OPEN_TOTAL,
  RETENTION_MS,
};
