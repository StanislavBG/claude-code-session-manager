'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const s = require('../missionStore.cjs');

let cwd; let ext;
const A = () => ({ cwd, epicId: 'ep1', slug: 'm1' });
beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-proj-'));
  ext = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-ext-'));
});
afterEach(() => {
  fs.rmSync(cwd, { recursive: true, force: true });
  fs.rmSync(ext, { recursive: true, force: true });
});
const mk = (p, c = 'x') => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, c); };

describe('missionStore', () => {
  it('round-trips a mission; broken reads null', () => {
    const m = { version: 1, slug: 'm1', epicId: 'ep1', brief: 'Make it', sessionId: 's', forkSha: 'abc', status: 'running', stopReason: null, bestRound: 1, rounds: [{ n: 1, score: 7 }] };
    s.writeMission(cwd, m);
    expect(s.readMission(cwd, 'ep1', 'm1')).toEqual(m);
    expect(fs.readFileSync(path.join(s.missionDir(cwd, 'ep1', 'm1'), 'brief.md'), 'utf8')).toBe('Make it');
    expect(s.missionDir(cwd, 'ep1', 'm1')).toContain(path.join('scheduler', 'missions', 'ep1', 'm1'));
    fs.writeFileSync(path.join(s.missionDir(cwd, 'ep1', 'm1'), 'mission.json'), '{bad');
    expect(s.readMission(cwd, 'ep1', 'm1')).toBeNull();
    expect(s.readMission(cwd, 'ep1', 'nope')).toBeNull();
  });
  it('keeps the stored splits when a write leaves them out', () => {
    const splits = [{ requestHash: 'h', state: 'creating', children: [{ slug: 'a', share: 2 }], parentRounds: 1, slugs: [] }];
    s.writeMission(cwd, { slug: 'm1', epicId: 'ep1', splits });
    s.writeMission(cwd, { slug: 'm1', epicId: 'ep1', status: 'running', rounds: [{ n: 1 }] });
    expect(s.readMission(cwd, 'ep1', 'm1')).toMatchObject({ status: 'running', rounds: [{ n: 1 }], splits });
    s.writeMission(cwd, { slug: 'm1', epicId: 'ep1', splits: [{ ...splits[0], state: 'created' }] });
    expect(s.readMission(cwd, 'ep1', 'm1').splits[0].state).toBe('created');
    s.writeMission(cwd, { slug: 'm2', epicId: 'ep1' });
    expect(s.readMission(cwd, 'ep1', 'm2')).not.toHaveProperty('splits');
  });
  it('round-trips the split fields, and leaves unset ones out', () => {
    const fields = {
      roundBudget: 12, roundsSpent: 2, roundLimit: 0, pendingSplit: { n: 1, request: { children: [] } }, splitNote: 'no',
      waits: [{ state: 'waiting', afterRound: 1, slugs: ['m1-a'] }],
    };
    s.writeMission(cwd, { slug: 'm1', epicId: 'ep1', rounds: [{ n: 1, forkSha: 'abc' }], ...fields });
    expect(s.readMission(cwd, 'ep1', 'm1')).toMatchObject({ rounds: [{ n: 1, forkSha: 'abc' }], ...fields });
    s.writeMission(cwd, { slug: 'm1', epicId: 'ep1', pendingSplit: null, splitNote: null, waits: [] });
    for (const f of Object.keys(fields)) expect(s.readMission(cwd, 'ep1', 'm1')).not.toHaveProperty(f);
  });
  it('rejects unsafe ids', () => {
    expect(() => s.missionDir(cwd, '../x', 'm1')).toThrow();
    expect(() => s.missionDir(cwd, 'ep1', 'a/b')).toThrow();
  });
  it('collects evidence, refuses symlinks, reports skips', () => {
    s.writeMission(cwd, { slug: 'm1', epicId: 'ep1', brief: 'B' });
    mk(path.join(ext, 'ev', 'a.png'), 'bin');
    mk(path.join(ext, 'ev', 'sub', 'b.txt'), 'bb');
    mk(path.join(ext, 'secret'), 's');
    fs.symlinkSync(path.join(ext, 'secret'), path.join(ext, 'ev', 'link'));
    fs.symlinkSync(path.join(ext, 'sub2'), path.join(ext, 'ev', 'dirlink'));
    const r = s.collectEvidence({ ...A(), n: 1, evidenceDir: path.join(ext, 'ev') });
    expect(r.files).toBe(2);
    expect(r.bytes).toBe(5);
    expect(r.skipped.map((x) => x.reason)).toEqual(['symlink', 'symlink']);
    const j = path.join(s.missionDir(cwd, 'ep1', 'm1'), 'rounds', '1', 'judge');
    expect(fs.readFileSync(path.join(j, 'evidence', 'sub', 'b.txt'), 'utf8')).toBe('bb');
    expect(fs.readFileSync(path.join(j, 'brief.md'), 'utf8')).toBe('B');
  });
  it('handles missing, empty and symlinked evidence folders', () => {
    expect(s.collectEvidence({ ...A(), n: 1, evidenceDir: path.join(ext, 'none') })).toEqual({ files: 0, skipped: [], bytes: 0 });
    fs.mkdirSync(path.join(ext, 'empty'));
    expect(s.collectEvidence({ ...A(), n: 1, evidenceDir: path.join(ext, 'empty') })).toEqual({ files: 0, skipped: [], bytes: 0 });
    fs.mkdirSync(path.join(ext, 'real'));
    fs.symlinkSync(path.join(ext, 'real'), path.join(ext, 'lnk'));
    const r = s.collectEvidence({ ...A(), n: 1, evidenceDir: path.join(ext, 'lnk') });
    expect(r.files).toBe(0);
    expect(r.skipped[0].reason).toBe('symlink');
  });
  it('caps files per round', () => {
    for (let i = 0; i < s.MAX_FILES + 3; i++) mk(path.join(ext, 'ev', `f${String(i).padStart(3, '0')}`), 'x');
    const r = s.collectEvidence({ ...A(), n: 1, evidenceDir: path.join(ext, 'ev') });
    expect(r.files).toBe(s.MAX_FILES);
    expect(r.skipped).toHaveLength(3);
    expect(r.skipped[0].reason).toMatch(/cap/);
  });
  it('caps bytes per round', () => {
    const big = Math.floor(s.MAX_BYTES * 0.6);
    for (const name of ['a.bin', 'b.bin']) {
      mk(path.join(ext, 'ev', name), '');
      fs.truncateSync(path.join(ext, 'ev', name), big);
    }
    mk(path.join(ext, 'ev', 'c.txt'), 'x');
    const r = s.collectEvidence({ ...A(), n: 1, evidenceDir: path.join(ext, 'ev') });
    expect(r.files).toBe(2);
    expect(r.bytes).toBe(big + 1);
    expect(r.skipped).toEqual([{ path: path.join(ext, 'ev', 'b.bin'), reason: expect.stringMatching(/size cap/) }]);
  });
  it('copies references; refuses outside and missing', () => {
    mk(path.join(cwd, 'docs', 'ref.md'), 'R');
    mk(path.join(ext, 'out.md'), 'O');
    const ok = s.copyReferences({ ...A(), references: ['docs/ref.md'] });
    expect(ok.error).toBeUndefined();
    expect(fs.readFileSync(path.join(s.missionDir(cwd, 'ep1', 'm1'), 'references', 'docs__ref.md'), 'utf8')).toBe('R');
    expect(s.copyReferences({ ...A(), references: [path.join(ext, 'out.md')] }).error).toMatch(/leaves the project/);
    fs.symlinkSync(path.join(ext, 'out.md'), path.join(cwd, 'sneaky.md'));
    expect(s.copyReferences({ ...A(), references: ['sneaky.md'] }).error).toMatch(/leaves the project/);
    expect(s.copyReferences({ ...A(), references: ['gone.md'] }).error).toMatch(/gone\.md/);
  });
  it('builds a compare folder with x/ and y/ only', () => {
    mk(path.join(cwd, 'ref.md'), 'R');
    s.writeMission(cwd, { slug: 'm1', epicId: 'ep1', brief: 'B' });
    s.copyReferences({ ...A(), references: ['ref.md'] });
    mk(path.join(ext, 'e1', 'a.txt'), 'one');
    mk(path.join(ext, 'e2', 'a.txt'), 'two');
    s.collectEvidence({ ...A(), n: 1, evidenceDir: path.join(ext, 'e1') });
    s.collectEvidence({ ...A(), n: 2, evidenceDir: path.join(ext, 'e2') });
    const d = s.buildCompareDir({ ...A(), brief: 'B', n: 3, roundX: 2, roundY: 1 });
    expect(path.isAbsolute(d)).toBe(true);
    expect(fs.readFileSync(path.join(d, 'x', 'a.txt'), 'utf8')).toBe('two');
    expect(fs.readFileSync(path.join(d, 'y', 'a.txt'), 'utf8')).toBe('one');
    expect(fs.readFileSync(path.join(d, 'brief.md'), 'utf8')).toBe('B');
    expect(fs.existsSync(path.join(d, 'references', 'ref.md'))).toBe(true);
    expect(fs.readdirSync(d).sort()).toEqual(['brief.md', 'references', 'x', 'y']);
    mk(path.join(d, 'stale'), '1');
    const d2 = s.buildCompareDir({ ...A(), brief: 'B', n: 3, roundX: 1, roundY: 2 });
    expect(fs.existsSync(path.join(d2, 'stale'))).toBe(false);
    expect(fs.readFileSync(path.join(d2, 'x', 'a.txt'), 'utf8')).toBe('one');
  });
  it('saves notes: missing ok, symlink refused, newest read', () => {
    expect(s.readNotes(A())).toBe('');
    expect(s.saveNotes({ ...A(), n: 1, notesFile: path.join(ext, 'nope') }).saved).toBe(false);
    mk(path.join(ext, 'n1.md'), 'first');
    mk(path.join(ext, 'n2.md'), 'second');
    expect(s.saveNotes({ ...A(), n: 1, notesFile: path.join(ext, 'n1.md') }).saved).toBe(true);
    expect(s.saveNotes({ ...A(), n: 2, notesFile: path.join(ext, 'n2.md') }).saved).toBe(true);
    expect(s.readNotes(A())).toBe('second');
    fs.symlinkSync(path.join(ext, 'n1.md'), path.join(ext, 'ln.md'));
    expect(s.saveNotes({ ...A(), n: 3, notesFile: path.join(ext, 'ln.md') }).reason).toBe('symlink');
    expect(s.saveNotes({ ...A(), n: 3, notesFile: ext }).reason).toBe('not a regular file');
    expect(s.readNotes(A())).toBe('second');
  });
  it('keeps the last 64 KB of longer notes, cut at a character boundary, and says so', () => {
    const file = path.join(ext, 'big.md');
    const save = (text) => { mk(file, text); return s.saveNotes({ ...A(), n: 1, notesFile: file }); };
    const exact = 'x'.repeat(s.MAX_NOTES_BYTES);
    expect(save(exact)).toEqual({ saved: true });
    expect(s.readNotes(A())).toBe(exact);
    // A three-byte character straddles the cut for two of these three tails.
    for (const tail of ['', 'a', 'ab']) {
      const text = `OLD${'€'.repeat(30_000)}${tail}`;
      expect(save(text)).toEqual({ saved: true, cutFrom: Buffer.byteLength(text) });
      const [mark, ...rest] = s.readNotes(A()).split('\n');
      expect(mark).toMatch(/cut/);
      const kept = rest.join('\n');
      expect(text.endsWith(kept)).toBe(true);
      expect(Buffer.byteLength(kept)).toBeLessThanOrEqual(s.MAX_NOTES_BYTES);
      expect(Buffer.byteLength(kept)).toBeGreaterThan(s.MAX_NOTES_BYTES - 3);
    }
  });
  it('openMissionFolder: replaces a link or a file with a real folder, keeps a real one', () => {
    const outside = path.join(ext, 'outside');
    mk(path.join(outside, 'notes.md'), 'keep');
    const dir = path.join(ext, '.sm-mission');
    fs.symlinkSync(outside, dir);
    expect(s.openMissionFolder(dir)).toBe('a symlink');
    expect(fs.lstatSync(dir).isDirectory()).toBe(true);
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(fs.readdirSync(outside)).toEqual(['notes.md']);
    mk(path.join(dir, 'notes.md'), 'mine');
    expect(s.openMissionFolder(dir)).toBeNull();
    expect(fs.readdirSync(dir)).toEqual(['notes.md']);
    fs.rmSync(dir, { recursive: true });
    expect(s.openMissionFolder(dir)).toBeNull();
    fs.rmdirSync(dir);
    mk(dir, 'a file');
    expect(s.openMissionFolder(dir)).toBe('not a folder');
    expect(fs.lstatSync(dir).isDirectory()).toBe(true);
  });
  it('reads no notes and no evidence through a linked folder', () => {
    mk(path.join(ext, 'outside', 'notes.md'), 'secret');
    mk(path.join(ext, 'outside', 'evidence', 'x'), 'secret');
    const link = path.join(ext, '.sm-mission');
    fs.symlinkSync(path.join(ext, 'outside'), link);
    expect(s.saveNotes({ ...A(), n: 1, notesFile: path.join(link, 'notes.md') })).toEqual({ saved: false, reason: expect.stringMatching(/symlink/) });
    const r = s.collectEvidence({ ...A(), n: 1, evidenceDir: path.join(link, 'evidence') });
    expect(r).toMatchObject({ files: 0, skipped: [{ reason: expect.stringMatching(/symlink/) }] });
  });
});
