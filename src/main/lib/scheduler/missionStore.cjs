'use strict';

/**
 * missionStore.cjs — a mission's record under
 * `<ops>/scheduler/missions/<epicId>/<slug>/`: brief, rounds, evidence.
 * `rounds/<n>/judge/` (brief, references, evidence) is the only folder a judge
 * is given. Writes go through opsPath + assertOpsWrite as the 'scheduler'
 * owner. Bytes are copied, never decoded. Never throws on bad input where a
 * result shape can say why; unsafe ids throw (programmer error).
 */

const fs = require('node:fs');
const path = require('node:path');
const { opsPath, checkOpsWrite, assertOpsWrite } = require('../opsOwnership.cjs');
const { writeJsonAtomicSync, tmpPathFor } = require('../util/atomicFs.cjs');

const WRITER = 'scheduler';
const ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const MAX_FILES = 200;
const MAX_BYTES = 50 * 1024 * 1024;
const MAX_NOTES_BYTES = 64 * 1024;

const errMsg = (e) => (e && e.message ? e.message : String(e));

function checkIds(epicId, slug) {
  if (typeof epicId !== 'string' || !ID_RE.test(epicId)) throw new Error(`unsafe epic id: ${String(epicId)}`);
  if (typeof slug !== 'string' || !ID_RE.test(slug)) throw new Error(`unsafe mission slug: ${String(slug)}`);
}
function checkRound(n) {
  if (!Number.isInteger(n) || n < 0) throw new Error(`bad round number: ${String(n)}`);
}

/** Why `dir` must not be read or written through: 'a symlink', 'not a folder', or null (a real folder, or nothing there). */
function folderProblem(dir) {
  let st;
  try { st = fs.lstatSync(dir); } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  if (st.isSymbolicLink()) return 'a symlink';
  return st.isDirectory() ? null : 'not a folder';
}

/**
 * Makes `dir` a real folder. A link or a file in its place is removed (never what
 * the link points to). The maker owns `.sm-mission`, so this runs before every use of it.
 * @returns {string | null} what was replaced; throws when there is no real folder after all
 */
function openMissionFolder(dir) {
  const problem = folderProblem(dir);
  if (problem) fs.unlinkSync(dir);
  try { fs.mkdirSync(dir); } catch (e) {
    if (e.code !== 'EEXIST' || folderProblem(dir)) throw e;
  }
  return problem;
}

/** missionDir(cwd, epicId, slug) → absolute folder of the mission record. */
function missionDir(cwd, epicId, slug) {
  checkIds(epicId, slug);
  return opsPath(cwd, 'scheduler', 'missions', epicId, slug);
}
const roundDir = (cwd, epicId, slug, n) => { checkRound(n); return path.join(missionDir(cwd, epicId, slug), 'rounds', String(n)); };

/** Write bytes atomically (tmp + rename) after the ownership check. */
function putBytes(dest, buf) {
  assertOpsWrite(dest, WRITER);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = tmpPathFor(dest);
  try {
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, dest);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* gone */ }
    throw e;
  }
}

function readMission(cwd, epicId, slug) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(missionDir(cwd, epicId, slug), 'mission.json'), 'utf8'));
    return m && typeof m === 'object' && !Array.isArray(m) ? m : null;
  } catch { return null; }
}

/**
 * writeMission(cwd, mission) — mission.json plus brief.md (when brief is text).
 * `splits` (missionChildren.cjs) is kept from the stored record when the caller
 * leaves it out: losing it would create the children a second time.
 * The split fields (missionLoop.cjs) are written only when set.
 */
function writeMission(cwd, mission) {
  const { slug, epicId } = mission || {};
  const dir = missionDir(cwd, epicId, slug);
  const file = path.join(dir, 'mission.json');
  assertOpsWrite(file, WRITER);
  const splits = mission.splits ?? readMission(cwd, epicId, slug)?.splits;
  const rec = {
    version: 1,
    slug,
    epicId,
    brief: mission.brief ?? null,
    sessionId: mission.sessionId ?? null,
    forkSha: mission.forkSha ?? null,
    status: mission.status ?? null,
    stopReason: mission.stopReason ?? null,
    bestRound: mission.bestRound ?? null,
    rounds: Array.isArray(mission.rounds) ? mission.rounds : [],
    ...(mission.note ? { note: mission.note } : {}),
    ...(splits ? { splits } : {}),
    ...(mission.roundBudget ? { roundBudget: mission.roundBudget } : {}),
    ...(mission.roundsSpent ? { roundsSpent: mission.roundsSpent } : {}),
    ...(Number.isInteger(mission.roundLimit) ? { roundLimit: mission.roundLimit } : {}),
    ...(mission.pendingSplit ? { pendingSplit: mission.pendingSplit } : {}),
    ...(mission.splitNote ? { splitNote: mission.splitNote } : {}),
    ...(mission.waits?.length ? { waits: mission.waits } : {}),
  };
  writeJsonAtomicSync(file, rec);
  const text = typeof rec.brief === 'string' ? rec.brief : (rec.brief && typeof rec.brief.text === 'string' ? rec.brief.text : null);
  if (text !== null) putBytes(path.join(dir, 'brief.md'), Buffer.from(text, 'utf8'));
  return file;
}

/**
 * copyReferences({ cwd, epicId, slug, references }) → { copied, error? }
 * Copies project files into references/ once (existing copies are kept).
 */
function copyReferences({ cwd, epicId, slug, references } = {}) {
  const copied = [];
  try {
    const dest = path.join(missionDir(cwd, epicId, slug), 'references');
    let root;
    try { root = fs.realpathSync(cwd); } catch (e) { return { copied, error: `project folder unreadable: ${errMsg(e)}` }; }
    for (const ref of Array.isArray(references) ? references : []) {
      if (typeof ref !== 'string' || !ref || ref.includes('\0')) return { copied, error: `bad reference path: ${String(ref)}` };
      const abs = path.resolve(root, ref);
      let real;
      try { real = fs.realpathSync(abs); } catch { return { copied, error: `reference file missing: ${ref}` }; }
      const rel = path.relative(root, real);
      if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return { copied, error: `reference leaves the project: ${ref}` };
      if (!fs.statSync(real).isFile()) return { copied, error: `reference is not a file: ${ref}` };
      const target = path.join(dest, path.relative(root, abs).split(path.sep).join('/').replace(/\//g, '__'));
      if (!fs.existsSync(target)) putBytes(target, fs.readFileSync(real));
      copied.push(target);
    }
    return { copied };
  } catch (e) {
    return { copied, error: errMsg(e) };
  }
}

function copyTree(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const name of fs.readdirSync(src)) {
    const s = path.join(src, name);
    const st = fs.lstatSync(s);
    if (st.isDirectory()) copyTree(s, path.join(dest, name));
    else if (st.isFile()) putBytes(path.join(dest, name), fs.readFileSync(s));
  }
}

/**
 * collectEvidence({ cwd, epicId, slug, n, evidenceDir })
 *   → { files, skipped: { path, reason }[], bytes }
 */
function collectEvidence({ cwd, epicId, slug, n, evidenceDir } = {}) {
  const out = { files: 0, skipped: [], bytes: 0 };
  const judge = path.join(roundDir(cwd, epicId, slug, n), 'judge');
  const destRoot = path.join(judge, 'evidence');
  const skip = (p, reason) => out.skipped.push({ path: p, reason });
  try {
    assertOpsWrite(path.join(destRoot, 'x'), WRITER);
    const dir = missionDir(cwd, epicId, slug);
    if (fs.existsSync(path.join(dir, 'brief.md'))) putBytes(path.join(judge, 'brief.md'), fs.readFileSync(path.join(dir, 'brief.md')));
    const refs = path.join(dir, 'references');
    if (fs.existsSync(refs)) copyTree(refs, path.join(judge, 'references'));
    if (typeof evidenceDir !== 'string' || !evidenceDir) return out;
    const linked = folderProblem(path.dirname(evidenceDir));
    if (linked) { skip(evidenceDir, `its folder is ${linked}`); return out; }
    let top;
    try { top = fs.lstatSync(evidenceDir); } catch (e) {
      if (e.code !== 'ENOENT') skip(evidenceDir, `cannot stat: ${errMsg(e)}`);
      return out;
    }
    if (top.isSymbolicLink()) { skip(evidenceDir, 'symlink'); return out; }
    if (!top.isDirectory()) { skip(evidenceDir, 'not a directory'); return out; }
    const walk = (src, rel) => {
      let names;
      try { names = fs.readdirSync(src).sort(); } catch (e) { skip(src, `cannot list: ${errMsg(e)}`); return; }
      for (const name of names) {
        const s = path.join(src, name);
        const r = rel ? `${rel}/${name}` : name;
        let st;
        try { st = fs.lstatSync(s); } catch (e) { skip(s, `cannot stat: ${errMsg(e)}`); continue; }
        if (st.isSymbolicLink()) { skip(s, 'symlink'); continue; }
        if (st.isDirectory()) { walk(s, r); continue; }
        if (!st.isFile()) { skip(s, 'not a regular file'); continue; }
        if (out.files >= MAX_FILES) { skip(s, `file cap reached (${MAX_FILES})`); continue; }
        if (out.bytes + st.size > MAX_BYTES) { skip(s, `size cap reached (${MAX_BYTES} bytes)`); continue; }
        try {
          putBytes(path.join(destRoot, ...r.split('/')), fs.readFileSync(s));
          out.files += 1;
          out.bytes += st.size;
        } catch (e) { skip(s, `copy failed: ${errMsg(e)}`); }
      }
    };
    walk(evidenceDir, '');
  } catch (e) {
    skip(String(evidenceDir), `collect failed: ${errMsg(e)}`);
  }
  return out;
}

/** buildCompareDir({ cwd, epicId, slug, brief, n, roundX, roundY }) → absolute folder. */
function buildCompareDir({ cwd, epicId, slug, brief, n, roundX, roundY } = {}) {
  const dir = path.join(roundDir(cwd, epicId, slug, n), 'compare');
  assertOpsWrite(path.join(dir, 'x'), WRITER);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const text = typeof brief === 'string' ? brief : (brief && typeof brief.text === 'string' ? brief.text : '');
  putBytes(path.join(dir, 'brief.md'), Buffer.from(text, 'utf8'));
  const refs = path.join(missionDir(cwd, epicId, slug), 'references');
  if (fs.existsSync(refs)) copyTree(refs, path.join(dir, 'references'));
  for (const [label, r] of [['x', roundX], ['y', roundY]]) {
    const src = path.join(roundDir(cwd, epicId, slug, r), 'judge', 'evidence');
    if (fs.existsSync(src)) copyTree(src, path.join(dir, label));
    else fs.mkdirSync(path.join(dir, label), { recursive: true });
  }
  return dir;
}

/** The last `max` bytes of a file and its full size. A link at `file` is not followed. */
function readTail(file, max) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const { size } = fs.fstatSync(fd);
    const buf = Buffer.alloc(Math.min(size, max));
    let got = 0;
    while (got < buf.length) {
      const n = fs.readSync(fd, buf, got, buf.length - got, size - buf.length + got);
      if (!n) break;
      got += n;
    }
    return { buf: buf.subarray(0, got), size };
  } finally { fs.closeSync(fd); }
}

/**
 * saveNotes({ cwd, epicId, slug, n, notesFile }) → { saved, reason?, cutFrom? }
 * Notes over MAX_NOTES_BYTES keep their end, under a first line that says so;
 * `cutFrom` is then their full size. Not saved without a reason = there are no notes.
 */
function saveNotes({ cwd, epicId, slug, n, notesFile } = {}) {
  const dest = path.join(roundDir(cwd, epicId, slug, n), 'notes.md');
  try {
    if (typeof notesFile !== 'string' || !notesFile) return { saved: false };
    const linked = folderProblem(path.dirname(notesFile));
    if (linked) return { saved: false, reason: `its folder is ${linked}` };
    let st;
    try { st = fs.lstatSync(notesFile); } catch (e) {
      return e.code === 'ENOENT' ? { saved: false } : { saved: false, reason: errMsg(e) };
    }
    if (st.isSymbolicLink()) return { saved: false, reason: 'symlink' };
    if (!st.isFile()) return { saved: false, reason: 'not a regular file' };
    const verdict = checkOpsWrite(dest, WRITER);
    if (!verdict.ok) return { saved: false, reason: `write refused: ${verdict.error}` };
    const { buf, size } = readTail(notesFile, MAX_NOTES_BYTES);
    if (size <= MAX_NOTES_BYTES) {
      putBytes(dest, buf);
      return { saved: true };
    }
    // Skip the rest of a UTF-8 character the cut went through.
    let from = 0;
    while (from < 3 && (buf[from] & 0xc0) === 0x80) from += 1;
    const mark = `[... notes cut: only the last ${MAX_NOTES_BYTES / 1024} KB of ${size} bytes were saved ...]\n`;
    putBytes(dest, Buffer.concat([Buffer.from(mark, 'utf8'), buf.subarray(from)]));
    return { saved: true, cutFrom: size };
  } catch (e) {
    return { saved: false, reason: errMsg(e) };
  }
}

/** readNotes({ cwd, epicId, slug }) → the newest round's notes, or ''. */
function readNotes({ cwd, epicId, slug } = {}) {
  try {
    const rounds = path.join(missionDir(cwd, epicId, slug), 'rounds');
    const ns = fs.readdirSync(rounds).filter((d) => /^\d+$/.test(d)).map(Number).sort((a, b) => b - a);
    for (const n of ns) {
      try { return fs.readFileSync(path.join(rounds, String(n), 'notes.md'), 'utf8'); } catch { /* none this round */ }
    }
  } catch { /* no rounds */ }
  return '';
}

module.exports = {
  missionDir, readMission, writeMission, copyReferences, collectEvidence, buildCompareDir,
  saveNotes, readNotes, folderProblem, openMissionFolder, MAX_FILES, MAX_BYTES, MAX_NOTES_BYTES,
};
