'use strict';

/**
 * videoReview.cjs — the one writer of a video entry's human review step:
 * session-manager-operations/project-pages/videos/<id>/review/ (namespace
 * 'project-pages', owner 'project-home' in lib/opsOwnership.cjs).
 *
 *   dispatch.json  — written by the app when a review-tool run is queued
 *   material.json  — + image-1.<ext> .. image-N.<ext>, written by the
 *                    agent-facing review write tool (writeMaterial)
 *   decision.json  — written by the human decision IPC or, for a scripted press, by the
 *                    auto-approval path in videoReviewIpc.cjs — both through this module
 *                    (writeDecision; single writer unchanged). 'Edit script & rebuild' of a finished
 *                    video records the owner's approval too (writeRebuildApproval). Carries `by` provenance:
 *                    { via: 'human' | 'script', caller?: { pipeline?, runId?, step? } }.
 *                    { decision: 'cancel' } is the owner's "do not build this draft": no note, no at,
 *                    nothing deleted; writeMaterial then refuses until a newer dispatch.
 *                    Also { decision: 'superseded', supersededBy } (writeSuperseded): a waiting
 *                    draft replaced by another entry for the same video. Internal only: never a
 *                    public decision, nothing is deleted, and the Video page's list
 *                    (videoReviewIpc.cjs listReviews) leaves the entry out.
 *   script.json    — the approved video-script/v1, when the Video Studio approve carries an
 *                    edited script or a scripted press auto-approves it (writeApprovedScript,
 *                    same paths, same `by` provenance); the build pass reads it
 *
 * reviewStatus() derives the state from those three records, purely.
 * Plain Node: no Electron import. Paths come from opsPath; every write goes
 * through assertOpsWrite + util/atomicFs.cjs (tmp+rename).
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { opsPath, assertOpsWrite } = require('../opsOwnership.cjs');
const { writeJsonAtomic, writeTextAtomic, readJsonOr } = require('../util/atomicFs.cjs');
const { ENTRY_ID_RE } = require('../../ipcSchemas.cjs');

const WRITER = 'project-home';
const REVIEW_MATERIAL_REL = 'session-manager-operations/project-pages/videos/{id}/review/material.json';
const REVIEW_TEXT_MAX = 32000;
const REVIEW_IMAGES_MAX = 6;
const REVIEW_IMAGE_BYTES_MAX = 2 * 1024 * 1024;
const NOTE_MAX = 2000;
const AT_MAX = 40;
const STAGE_MAX = 40;
const DECISIONS = Object.freeze(['approve', 'changes', 'cancel']);
const IMAGE_NAME_RE = /^image-\d+\.(png|jpg|webp)$/;

/** Strictly increasing ISO stamps, so records written in the same ms still order. */
let lastStampMs = 0;
function nowIso() {
  let ms = Date.now();
  if (ms <= lastStampMs) ms = lastStampMs + 1;
  lastStampMs = ms;
  return new Date(ms).toISOString();
}

function reviewDir(cwd, entryId) {
  return opsPath(cwd, 'project-pages', 'videos', entryId, 'review');
}

function validEntryId(entryId) {
  return typeof entryId === 'string' && ENTRY_ID_RE.test(entryId);
}

async function writeJson(abs, obj) {
  assertOpsWrite(abs, WRITER);
  await writeJsonAtomic(abs, obj);
}

/** -> 'png' | 'jpg' | 'webp' | null, by magic bytes only. */
function imageExt(buf) {
  if (!Buffer.isBuffer(buf)) return null;
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

async function readRecords(dir) {
  const [dispatch, material, decision] = await Promise.all([
    readJsonOr(path.join(dir, 'dispatch.json'), null),
    readJsonOr(path.join(dir, 'material.json'), null),
    readJsonOr(path.join(dir, 'decision.json'), null),
  ]);
  return { dispatch, material, decision };
}

const ms = (iso) => {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : -Infinity;
};

const DECISION_STATUS = new Map([['approve', 'approved'], ['cancel', 'cancelled'], ['superseded', 'superseded']]);

/**
 * reviewStatus({ dispatch, material, decision }) -> 'building' | 'waiting' |
 * 'approved' | 'changes-requested' | 'cancelled' | 'superseded' | null. Pure. The newest record
 * wins; ties go to the later lifecycle step. A 'final' dispatch never outranks a decision.
 */
function reviewStatus(records) {
  const { dispatch = null, material = null, decision = null } = records || {};
  const candidates = [];
  if (dispatch && !(dispatch.stage === 'final' && decision)) {
    candidates.push({ t: ms(dispatch.dispatchedAt), rank: 0, status: 'building' });
  }
  if (material) candidates.push({ t: ms(material.savedAt), rank: 1, status: 'waiting' });
  if (decision) {
    candidates.push({
      t: ms(decision.decidedAt),
      rank: 2,
      status: DECISION_STATUS.get(decision.decision) || 'changes-requested',
    });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => (b.t - a.t) || (b.rank - a.rank));
  return candidates[0].status;
}

/**
 * recordDispatch(cwd, entryId, { macroId, epicId, slug, stage, inputValues, extraInstructions })
 *   -> { ok: true, path, dispatch } | { ok: false, error }
 */
async function recordDispatch(cwd, entryId, input = {}) {
  if (!validEntryId(entryId)) return { ok: false, error: 'invalid entryId' };
  const { macroId, epicId = null, slug = '', stage, inputValues = {}, extraInstructions = '' } = input || {};
  if (typeof macroId !== 'string' || !macroId) return { ok: false, error: 'macroId required' };
  if (epicId !== null && typeof epicId !== 'string') return { ok: false, error: 'epicId must be a string or null' };
  if (typeof slug !== 'string') return { ok: false, error: 'slug must be a string' };
  if (typeof stage !== 'string' || !stage || stage.length > STAGE_MAX) return { ok: false, error: 'stage required (1-40 chars)' };
  if (!inputValues || typeof inputValues !== 'object' || Array.isArray(inputValues)) {
    return { ok: false, error: 'inputValues must be an object' };
  }
  if (typeof extraInstructions !== 'string') return { ok: false, error: 'extraInstructions must be a string' };
  const dispatch = { entryId, macroId, epicId, slug, stage, inputValues, extraInstructions, dispatchedAt: nowIso() };
  const abs = path.join(reviewDir(cwd, entryId), 'dispatch.json');
  await writeJson(abs, dispatch);
  return { ok: true, path: abs, dispatch };
}

/**
 * writeMaterial(cwd, entryId, { text, images: [{ bytes: Buffer }] })
 *   -> { ok: true, path, material } | { ok: false, error }
 * Replaces the previous material and images. Refused without dispatch.json, and while a
 * cancel is newer than the dispatch: the review job may still run after the cancel.
 */
async function writeMaterial(cwd, entryId, input = {}) {
  if (!validEntryId(entryId)) return { ok: false, error: 'invalid entryId' };
  const { text, images } = input || {};
  if (typeof text !== 'string' || text.length < 1 || text.length > REVIEW_TEXT_MAX) {
    return { ok: false, error: `text must be 1-${REVIEW_TEXT_MAX} chars` };
  }
  if (!Array.isArray(images) || images.length < 1 || images.length > REVIEW_IMAGES_MAX) {
    return { ok: false, error: `images must be 1-${REVIEW_IMAGES_MAX} items` };
  }
  const exts = [];
  for (let i = 0; i < images.length; i++) {
    const bytes = images[i] && images[i].bytes;
    if (!Buffer.isBuffer(bytes)) return { ok: false, error: `image ${i + 1}: bytes must be a Buffer` };
    if (bytes.length > REVIEW_IMAGE_BYTES_MAX) return { ok: false, error: `image ${i + 1}: larger than 2 MiB` };
    const ext = imageExt(bytes);
    if (!ext) return { ok: false, error: `image ${i + 1}: not a PNG, JPEG or WebP` };
    exts.push(ext);
  }
  const dir = reviewDir(cwd, entryId);
  const { dispatch, decision } = await readRecords(dir);
  if (!dispatch) return { ok: false, error: 'no dispatch for this entry' };
  if (decision && decision.decision === 'cancel' && ms(decision.decidedAt) > ms(dispatch.dispatchedAt)) {
    return { ok: false, error: 'this draft was cancelled' };
  }

  const names = exts.map((ext, i) => `image-${i + 1}.${ext}`);
  for (let i = 0; i < names.length; i++) {
    const abs = path.join(dir, names[i]);
    assertOpsWrite(abs, WRITER);
    // atomicFs.writeTextAtomic writes a Buffer verbatim (encoding is ignored for Buffers).
    await writeTextAtomic(abs, images[i].bytes);
  }
  let existing = [];
  try { existing = await fsp.readdir(dir); } catch { /* dir was just created */ }
  for (const name of existing) {
    if (IMAGE_NAME_RE.test(name) && !names.includes(name)) {
      const abs = path.join(dir, name);
      assertOpsWrite(abs, WRITER);
      await fsp.unlink(abs);
    }
  }
  const material = { entryId, text, images: names.map((name) => ({ name })), savedAt: nowIso() };
  const abs = path.join(dir, 'material.json');
  await writeJson(abs, material);
  return { ok: true, path: abs, material };
}

const AT_ERROR = `at must be a 1-${AT_MAX} char single line`;
const validAt = (at) => typeof at === 'string' && at.length >= 1 && at.length <= AT_MAX && !/[\r\n]/.test(at);

/** A finished entry: videos/<id>/meta.json exists. */
function hasSavedVideo(cwd, entryId) {
  return fs.existsSync(opsPath(cwd, 'project-pages', 'videos', entryId, 'meta.json'));
}

const BY_VIA = ['human', 'script'];
const BY_STR_MAX = 200;
const BY_ERROR = "by must be { via: 'human'|'script', caller?: { pipeline?, runId?, step?, attempt? } } (strings <= 200 chars; attempt a non-negative integer)";

/**
 * validBy(by) -> normalized provenance | null. Pure. Absent = { via: 'human' }.
 */
function validBy(by) {
  if (by === undefined || by === null) return { via: 'human' };
  if (typeof by !== 'object' || Array.isArray(by) || !BY_VIA.includes(by.via)) return null;
  const out = { via: by.via };
  if (by.caller !== undefined) {
    const c = by.caller;
    if (!c || typeof c !== 'object' || Array.isArray(c)) return null;
    const caller = {};
    for (const k of ['pipeline', 'runId', 'step']) {
      if (c[k] === undefined) continue;
      if (typeof c[k] !== 'string' || c[k].length > BY_STR_MAX) return null;
      caller[k] = c[k];
    }
    if (c.attempt !== undefined) {
      if (!Number.isInteger(c.attempt) || c.attempt < 0) return null;
      caller.attempt = c.attempt;
    }
    out.caller = caller;
  }
  return out;
}

/**
 * writeDecision(cwd, entryId, { decision, note, at, by? }) — the human decision.
 * 'changes' takes a note, 'approve' an at, 'cancel' neither.
 *   -> { ok: true, path, decision } | { ok: false, error }
 */
async function writeDecision(cwd, entryId, input = {}) {
  if (!validEntryId(entryId)) return { ok: false, error: 'invalid entryId' };
  const { decision, note, at } = input || {};
  const by = validBy(input && input.by);
  if (!by) return { ok: false, error: BY_ERROR };
  if (!DECISIONS.includes(decision)) return { ok: false, error: "decision must be 'approve', 'changes' or 'cancel'" };
  const record = { entryId, decision, by };
  if (decision === 'changes') {
    const n = typeof note === 'string' ? note.replace(/\s*[\r\n]+\s*/g, ' ').trim() : '';
    if (n.length < 1 || n.length > NOTE_MAX) return { ok: false, error: `note must be 1-${NOTE_MAX} chars` };
    record.note = n;
  } else if (decision === 'approve') {
    if (!validAt(at)) return { ok: false, error: AT_ERROR };
    record.at = at;
  }
  const dir = reviewDir(cwd, entryId);
  const { material, decision: prior } = await readRecords(dir);
  if (!material) return { ok: false, error: 'no material to decide on' };
  if (prior && ms(prior.decidedAt) >= ms(material.savedAt)) return { ok: false, error: 'already decided' };
  record.decidedAt = nowIso();
  const abs = path.join(dir, 'decision.json');
  await writeJson(abs, record);
  return { ok: true, path: abs, decision: record };
}

/**
 * writeSuperseded(cwd, entryId, { supersededBy, by? }) — a waiting draft that another entry replaces.
 *   -> { ok: true, path, decision } | { ok: false, error }
 * Writes decision.json only; every other file of the entry stays.
 */
async function writeSuperseded(cwd, entryId, input = {}) {
  if (!validEntryId(entryId)) return { ok: false, error: 'invalid entryId' };
  const { supersededBy } = input || {};
  if (!validEntryId(supersededBy)) return { ok: false, error: 'invalid supersededBy' };
  if (supersededBy === entryId) return { ok: false, error: 'an entry cannot supersede itself' };
  const by = validBy(input.by);
  if (!by) return { ok: false, error: BY_ERROR };
  const dir = reviewDir(cwd, entryId);
  const status = reviewStatus(await readRecords(dir));
  if (status !== 'waiting') return { ok: false, error: `entry ${entryId} is not waiting for review (${status || 'no review'})` };
  const record = { entryId, decision: 'superseded', supersededBy, by, decidedAt: nowIso() };
  const abs = path.join(dir, 'decision.json');
  await writeJson(abs, record);
  return { ok: true, path: abs, decision: record };
}

/**
 * writeRebuildApproval(cwd, entryId, { at, by? }) — the owner rebuilt a finished video, which approves it.
 *   -> { ok: true, path, decision } | { ok: false, error }
 * Replaces any earlier decision and needs no material; refused unless the entry has a saved video and
 * its latest dispatch is the final run. Call it after that dispatch, so it is the newest record.
 */
async function writeRebuildApproval(cwd, entryId, input = {}) {
  if (!validEntryId(entryId)) return { ok: false, error: 'invalid entryId' };
  const { at, by: rawBy } = input || {};
  const by = validBy(rawBy);
  if (!by) return { ok: false, error: BY_ERROR };
  if (!validAt(at)) return { ok: false, error: AT_ERROR };
  if (!hasSavedVideo(cwd, entryId)) return { ok: false, error: `entry ${entryId} is not a finished video` };
  const dir = reviewDir(cwd, entryId);
  const { dispatch } = await readRecords(dir);
  if (!dispatch || dispatch.stage !== 'final') return { ok: false, error: `entry ${entryId} has no final run` };
  const record = { entryId, decision: 'approve', at, by, decidedAt: nowIso() };
  const abs = path.join(dir, 'decision.json');
  await writeJson(abs, record);
  return { ok: true, path: abs, decision: record };
}

const SCRIPT_CONTRACT = 'video-script/v1';
const SCRIPT_REL = 'session-manager-operations/project-pages/videos/{id}/review/script.json';

/**
 * parseApprovedScript(json) -> { ok: true, script } | { ok: false, error }. Pure. A video-script/v1
 * object with 1-200 non-blank lines (each text 1-2000 chars) and at most 200 claims.
 */
function parseApprovedScript(json) {
  let raw;
  try { raw = JSON.parse(json); } catch { return { ok: false, error: 'script is not JSON' }; }
  if (!raw || typeof raw !== 'object' || raw.contract !== SCRIPT_CONTRACT) return { ok: false, error: `script must be a ${SCRIPT_CONTRACT} object` };
  const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
  const claims = (Array.isArray(raw.claims) ? raw.claims : []).slice(0, 200).filter((c) => c && typeof c === 'object')
    .map((c) => ({ id: str(c.id, 40), text: str(c.text, 2000), source: str(c.source, 400), ref: str(c.ref, 400) }));
  const lines = (Array.isArray(raw.lines) ? raw.lines : []).filter((l) => l && typeof l === 'object' && typeof l.text === 'string' && l.text.trim())
    .map((l) => ({
      id: str(l.id, 40),
      text: l.text.trim().slice(0, 2000),
      claimId: typeof l.claimId === 'string' && l.claimId ? l.claimId.slice(0, 40) : null,
      keystone: str(l.keystone, 80),
      seconds: typeof l.seconds === 'number' && Number.isFinite(l.seconds) && l.seconds > 0 ? Math.min(l.seconds, 600) : null,
    }));
  if (lines.length < 1 || lines.length > 200) return { ok: false, error: 'script must have 1-200 non-blank lines' };
  const script = { contract: SCRIPT_CONTRACT, claims, lines };
  const caption = str(raw.caption, 150).trim();
  if (caption) script.caption = caption;
  return { ok: true, script };
}

/**
 * writeApprovedScript(cwd, entryId, json, { by? }) -> { ok: true, path, rel } | { ok: false, error }
 * The owner's approved script; refused unless the entry has material waiting for a decision, or
 * opts.allowFinished is true and the entry is finished (videos/<id>/meta.json exists).
 */
async function writeApprovedScript(cwd, entryId, json, opts = {}) {
  if (!validEntryId(entryId)) return { ok: false, error: 'invalid entryId' };
  const by = validBy(opts && opts.by);
  if (!by) return { ok: false, error: BY_ERROR };
  const parsed = parseApprovedScript(json);
  if (!parsed.ok) return parsed;
  const dir = reviewDir(cwd, entryId);
  const finished = !!(opts && opts.allowFinished === true) && hasSavedVideo(cwd, entryId);
  if (!finished) {
    const { material } = await readRecords(dir);
    if (!material) return { ok: false, error: 'no material to decide on' };
  }
  const abs = path.join(dir, 'script.json');
  await writeJson(abs, { ...parsed.script, entryId, by, savedAt: nowIso() });
  return { ok: true, path: abs, rel: SCRIPT_REL.replace('{id}', entryId) };
}

/** readReview(cwd, entryId) -> { entryId, dispatch, material, decision, script, status } | null */
async function readReview(cwd, entryId) {
  if (!validEntryId(entryId)) return null;
  const dir = reviewDir(cwd, entryId);
  if (!fs.existsSync(dir)) return null;
  const records = await readRecords(dir);
  const script = await readJsonOr(path.join(dir, 'script.json'), null);
  let material = records.material;
  if (material) {
    const images = Array.isArray(material.images) ? material.images : [];
    material = {
      ...material,
      images: images
        .filter((img) => img && typeof img.name === 'string' && IMAGE_NAME_RE.test(img.name))
        .map((img) => ({ name: img.name, path: path.join(dir, img.name) })),
    };
  }
  return {
    entryId,
    dispatch: records.dispatch,
    material,
    decision: records.decision,
    script,
    status: reviewStatus(records),
  };
}

function newestStamp(r) {
  return Math.max(
    r.dispatch ? ms(r.dispatch.dispatchedAt) : -Infinity,
    r.material ? ms(r.material.savedAt) : -Infinity,
    r.decision ? ms(r.decision.decidedAt) : -Infinity,
  );
}

/** listReviews(cwd) -> every entry with a review folder, newest record first. */
async function listReviews(cwd) {
  const videosDir = opsPath(cwd, 'project-pages', 'videos');
  let names;
  try {
    names = await fsp.readdir(videosDir);
  } catch (e) {
    if (e && e.code === 'ENOENT') return [];
    throw e;
  }
  const out = [];
  for (const name of names) {
    if (!validEntryId(name)) continue;
    const r = await readReview(cwd, name);
    if (r) out.push(r);
  }
  out.sort((a, b) => newestStamp(b) - newestStamp(a));
  return out;
}

module.exports = {
  hasSavedVideo,
  REVIEW_MATERIAL_REL,
  REVIEW_TEXT_MAX,
  REVIEW_IMAGES_MAX,
  REVIEW_IMAGE_BYTES_MAX,
  recordDispatch,
  writeMaterial,
  writeDecision,
  writeSuperseded,
  writeRebuildApproval,
  writeApprovedScript,
  validBy,
  parseApprovedScript,
  readReview,
  listReviews,
  reviewStatus,
};
