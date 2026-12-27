/**
 * cliPromptHistory.test.cjs — removing one session's prompts from the CLI's
 * history file. Every test runs in a temp home; the real ~/.claude is never read.
 */
'use strict';

import { test, expect, beforeEach, afterEach, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { removeSessionPrompts } = require('../cliPromptHistory.cjs');

const ME = 'session-me';
const OTHER = 'session-other';
const H1 = '16ff2a9670dcf627';
const H2 = '30c66cc4cf540e54';
const H3 = '5617bdd8397ba08e';

let home;
let claude;
let file;
let lock;

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cph-')));
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  claude = path.join(home, '.claude');
  file = path.join(claude, 'history.jsonl');
  lock = `${file}.lock`;
  fs.mkdirSync(path.join(claude, 'paste-cache'), { recursive: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

const row = (sessionId, display, ...hashes) => `${JSON.stringify({
  display,
  pastedContents: Object.fromEntries(hashes.map((h, i) => [i + 1, { id: i + 1, type: 'text', contentHash: h }])),
  timestamp: 1,
  project: '/p',
  sessionId,
})}\n`;
const pastePath = (hash) => path.join(claude, 'paste-cache', `${hash}.txt`);
const paste = (hash) => { fs.writeFileSync(pastePath(hash), `text ${hash}`); return pastePath(hash); };
const seed = (...parts) => fs.writeFileSync(file, Buffer.concat(parts.map((p) => Buffer.from(p))), { mode: 0o600 });

/** Every path under the temp home with its content and times. */
function snapshot(dir = home, out = {}) {
  for (const name of fs.readdirSync(dir).sort()) {
    const p = path.join(dir, name);
    const st = fs.lstatSync(p);
    out[p] = [st.ino, st.mode, st.mtimeMs, st.isFile() ? fs.readFileSync(p, 'latin1') : null];
    if (st.isDirectory()) snapshot(p, out);
  }
  return out;
}

test('removes the rows of the named sessions, all else stays byte for byte', async () => {
  const keep = [
    row(OTHER, `mentions ${ME}`),
    `{broken "sessionId":"${ME}"\n`,
    Buffer.from([0xff, 0xfe, 0x20, 0x0a]),
    '\n',
    '{ "sessionId" : "x",  "display":"spaced" }\r\n',
    'null\n',
    '{"display":"no session, no newline"}',
  ];
  seed(row(ME, 'a'), keep[0], keep[1], row('session-two', 'b'), keep[2], keep[3], row(ME, 'c'), ...keep.slice(4));
  fs.chmodSync(file, 0o640);

  expect(await removeSessionPrompts({ ids: [ME, 'session-two', undefined] })).toEqual({ rows: 3, file, pastes: [] });
  expect(fs.readFileSync(file).equals(Buffer.concat(keep.map((k) => Buffer.from(k))))).toBe(true);
  expect(fs.statSync(file).mode & 0o777).toBe(0o640);
  expect(fs.readdirSync(claude).sort()).toEqual(['history.jsonl', 'paste-cache']);
});

test('no matching row or an empty list writes nothing', async () => {
  seed(row(OTHER, 'a', H1), '{"display":"no session"}\n');
  paste(H1);
  const before = fs.statSync(file);
  for (const ids of [['nobody'], [], [undefined]]) {
    expect(await removeSessionPrompts({ ids })).toEqual({ rows: 0, file, pastes: [] });
  }
  const after = fs.statSync(file);
  expect([after.ino, after.mtimeMs]).toEqual([before.ino, before.mtimeMs]);
  expect(fs.existsSync(pastePath(H1))).toBe(true);
  expect(fs.existsSync(lock)).toBe(false);
});

test('a missing file or a missing ~/.claude creates nothing and takes no lock', async () => {
  const mkdir = vi.spyOn(fs, 'mkdirSync');
  for (const gone of [null, claude]) {
    if (gone) fs.rmSync(gone, { recursive: true });
    const before = snapshot();
    expect(await removeSessionPrompts({ ids: [ME] })).toEqual({ rows: 0, file, pastes: [] });
    expect(snapshot()).toEqual(before);
  }
  expect(mkdir).not.toHaveBeenCalled();
});

test('a pasted text goes only when no remaining line names it', async () => {
  const H4 = 'aaaaaaaaaaaaaaaa';
  const gone = '0123456789abcdef';
  for (const h of [H1, H2, H3, H4]) paste(h);
  seed(
    row(ME, 'a', H1, H2, H3, gone),
    row(ME, 'b', H1),
    row(OTHER, 'c', H2, H4),
    `{broken "contentHash":"${H3}"\n`,
  );
  expect(await removeSessionPrompts({ ids: [ME] })).toEqual({ rows: 2, file, pastes: [pastePath(H1)] });
  expect(fs.readdirSync(path.join(claude, 'paste-cache')).sort()).toEqual([H2, H3, H4].map((h) => `${h}.txt`).sort());
});

test('a contentHash that is not plain lowercase hex removes nothing', async () => {
  const bad = ['../x', 'ABCDEF', `${H1}\n`, '', '../../y', 7, null, { a: 1 }];
  const victims = [path.join(claude, 'x.txt'), path.join(home, 'y.txt'), pastePath('ABCDEF'), pastePath(''), pastePath('7')];
  for (const v of victims) fs.writeFileSync(v, 'keep');
  paste(H1);
  seed(row(ME, 'a', ...bad), `{"sessionId":"${ME}","pastedContents":null}\n`, `{"sessionId":"${ME}","pastedContents":{"1":null}}\n`);
  expect(await removeSessionPrompts({ ids: [ME] })).toEqual({ rows: 3, file, pastes: [] });
  for (const v of [...victims, pastePath(H1)]) expect(fs.existsSync(v)).toBe(true);
});

test('a dry run changes nothing, ignores a held lock and gives the real result', async () => {
  seed(row(ME, 'a', H1, H2), row(OTHER, 'b', H2));
  paste(H1); paste(H2);
  fs.mkdirSync(lock);
  const before = snapshot();
  const dry = await removeSessionPrompts({ ids: [ME], dryRun: true });
  expect(snapshot()).toEqual(before);
  fs.rmdirSync(lock);
  const unlocked = snapshot();
  expect(await removeSessionPrompts({ ids: [ME], dryRun: true })).toEqual(dry);
  expect(snapshot()).toEqual(unlocked);
  expect(dry).toEqual({ rows: 1, file, pastes: [pastePath(H1)] });
  expect(await removeSessionPrompts({ ids: [ME] })).toEqual(dry);
});

test('a lock that stays held makes it throw in bounded time with nothing changed', async () => {
  seed(row(ME, 'a', H1));
  paste(H1);
  fs.mkdirSync(lock);
  const before = snapshot();
  const t0 = Date.now();
  await expect(removeSessionPrompts({ ids: [ME] })).rejects.toThrow(/lock/);
  expect(Date.now() - t0).toBeLessThan(4000);
  expect(snapshot()).toEqual(before);
});

test('a row appended by a writer that held the lock first survives', async () => {
  seed(row(ME, 'a', H1));
  paste(H1);
  fs.mkdirSync(lock);
  const pending = removeSessionPrompts({ ids: [ME] });
  await new Promise((r) => { setTimeout(r, 150); });
  const added = row(OTHER, 'late', H1);
  fs.appendFileSync(file, added);
  fs.rmdirSync(lock);
  expect(await pending).toEqual({ rows: 1, file, pastes: [] });
  expect(fs.readFileSync(file, 'utf8')).toBe(added);
  expect(fs.existsSync(pastePath(H1))).toBe(true);
  expect(fs.existsSync(lock)).toBe(false);
});

test('the lock is held from the read to the write, and released when the write fails', async () => {
  const fsp = require('node:fs/promises');
  const held = [];
  const read = fsp.readFile;
  vi.spyOn(fsp, 'readFile').mockImplementation((...a) => { held.push(fs.existsSync(lock)); return read(...a); });
  const unlink = fsp.unlink;
  vi.spyOn(fsp, 'unlink').mockImplementation((...a) => { held.push(fs.existsSync(lock)); return unlink(...a); });
  const rename = fsp.rename;
  const spy = vi.spyOn(fsp, 'rename').mockImplementationOnce(async () => { held.push(fs.existsSync(lock)); throw new Error('disk full'); });
  const text = row(ME, 'a', H1) + row(OTHER, 'b');
  seed(text);
  paste(H1);

  await expect(removeSessionPrompts({ ids: [ME] })).rejects.toThrow('disk full');
  expect(fs.readFileSync(file, 'utf8')).toBe(text);
  expect(fs.existsSync(lock)).toBe(false);

  // The rows still name the text, so a second run finishes the job.
  spy.mockImplementation((...a) => { held.push(fs.existsSync(lock)); return rename(...a); });
  expect((await removeSessionPrompts({ ids: [ME] })).rows).toBe(1);
  expect(fs.readFileSync(file, 'utf8')).toBe(row(OTHER, 'b'));
  expect(held.length).toBeGreaterThanOrEqual(5);
  expect(held.every(Boolean)).toBe(true);
});

test('a lock another process took over stops the run and is not released', async () => {
  const fsp = require('node:fs/promises');
  const text = row(ME, 'a', H1);
  seed(text);
  paste(H1);
  const read = fsp.readFile;
  vi.spyOn(fsp, 'readFile').mockImplementationOnce(async (...a) => {
    const raw = await read(...a);
    fs.rmdirSync(lock);
    fs.mkdirSync(lock);
    fs.utimesSync(lock, new Date(), new Date(Date.now() + 5000));
    return raw;
  });
  await expect(removeSessionPrompts({ ids: [ME] })).rejects.toThrow(/lock/);
  expect(fs.existsSync(lock)).toBe(true);
  expect(fs.readFileSync(file, 'utf8')).toBe(text);
  expect(fs.existsSync(pastePath(H1))).toBe(true);
});

test('a linked history file is rewritten at its target and the link stays', async () => {
  const target = path.join(home, 'dotfiles-history.jsonl');
  fs.writeFileSync(target, row(ME, 'a') + row(OTHER, 'b'));
  fs.symlinkSync(target, file);
  expect(await removeSessionPrompts({ ids: [ME] })).toEqual({ rows: 1, file: target, pastes: [] });
  expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
  expect(fs.readFileSync(target, 'utf8')).toBe(row(OTHER, 'b'));
});
