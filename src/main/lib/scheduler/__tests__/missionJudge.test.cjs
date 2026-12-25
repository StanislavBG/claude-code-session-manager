'use strict';
import { describe, it, expect, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { judgeSchemaFor, runMissionJudge, runMissionCompare } = require('../missionJudge.cjs');
const schedulerPaths = require('../schedulerPaths.cjs');

const brief = { qualities: [{ id: 'look', pass: 7 }, { id: 'feel', pass: 6 }], maxRounds: 3, noGainRounds: 2 };
const good = { scores: [{ quality: 'look', score: 7.5 }, { quality: 'feel', score: 6 }], fixes: ['a', 'b'], note: 'n' };
const mission = { fm: { model: 'opus' }, body: 'JUDGE BODY' };

function mkDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-src-'));
  fs.writeFileSync(path.join(d, 'brief.md'), 'x');
  return d;
}
function fake(results, seen = []) {
  let i = 0;
  return { seen, fn: async (prompt, opts) => { seen.push({ prompt, opts, exists: fs.existsSync(opts.cwd), files: fs.readdirSync(opts.cwd) }); return results[Math.min(i++, results.length - 1)]; } };
}
const deps = (f, m = mission) => ({ runClaudeP: f.fn, resolveMission: () => m });

describe('missionJudge', () => {
  it('schema enumerates qualities, half steps, max 3 fixes', () => {
    const s = judgeSchemaFor(brief);
    expect(s.properties.scores.items.properties.quality.enum).toEqual(['look', 'feel']);
    expect(s.properties.scores.items.properties.score.enum).toHaveLength(19);
    expect(s.properties.fixes.maxItems).toBe(3);
  });

  it('succeeds with the right call options and no leaked identifiers', async () => {
    const f = fake([{ ok: true, structured: good, costUsd: 0.1 }]);
    const dir = mkDir();
    const r = await runMissionJudge({ brief, judgeDir: dir, projectCwd: '/p/epic-abc123', deps: deps(f) });
    expect(r).toMatchObject({ ok: true, fixes: ['a', 'b'], note: 'n', costUsd: 0.1, model: 'opus' });
    expect(r.scored.total).toBe(13.5);
    const { prompt, opts } = f.seen[0];
    expect(opts).toMatchObject({ systemPrompt: 'JUDGE BODY', tools: 'Read,Grep,Glob', model: 'opus', timeoutMs: 900000, env: 'clean', ledger: { step: 'mission-judge' } });
    expect(prompt).toContain('the current folder');
    expect(prompt).toContain('look');
    expect(prompt + opts.cwd).not.toMatch(/epic|abc123|round|session|slug|mj-src/i);
    expect(opts.cwd.startsWith(os.tmpdir())).toBe(true);
    expect(f.seen[0].files).toContain('brief.md');
  });

  it('retries once on a bad answer', async () => {
    const f = fake([{ ok: true, structured: { scores: [] } }, { ok: true, structured: good }]);
    const r = await runMissionJudge({ brief, judgeDir: mkDir(), projectCwd: '/p', deps: deps(f) });
    expect(r.ok).toBe(true);
    expect(f.seen).toHaveLength(2);
    expect(f.seen[0].opts.cwd).not.toBe(undefined);
  });

  it('returns ok:false after two failures', async () => {
    const f = fake([{ ok: true, structured: null }]);
    const r = await runMissionJudge({ brief, judgeDir: mkDir(), projectCwd: '/p', deps: deps(f) });
    expect(r.ok).toBe(false);
    expect(r.error).toBeTruthy();
    expect(f.seen).toHaveLength(2);
  });

  it('timeout is a failure, retried once', async () => {
    const f = fake([{ ok: false, error: 'timeout' }]);
    const r = await runMissionJudge({ brief, judgeDir: mkDir(), projectCwd: '/p', deps: deps(f) });
    expect(r).toMatchObject({ ok: false, error: 'timeout' });
    expect(r.retryLater).toBeUndefined();
    expect(f.seen).toHaveLength(2);
  });

  it('rate limit is not retried', async () => {
    const f = fake([{ ok: false, error: 'exit 1', out: "You've hit your usage limit" }]);
    const r = await runMissionJudge({ brief, judgeDir: mkDir(), projectCwd: '/p', deps: deps(f) });
    expect(r).toMatchObject({ ok: false, retryLater: true });
    expect(f.seen).toHaveLength(1);
  });

  it.each(['out', 'err'])('a network error in res.%s is told apart and not retried', async (field) => {
    const f = fake([{ ok: false, code: 1, [field]: 'API Error: Unable to connect to API (ENOTFOUND)' }]);
    const r = await runMissionJudge({ brief, judgeDir: mkDir(), projectCwd: '/p', deps: deps(f) });
    expect(r).toMatchObject({ ok: false, networkError: true });
    expect(r.retryLater).toBeUndefined();
    expect(r.error).toMatch(/network/);
    expect(f.seen).toHaveLength(1);
  });

  it('a comparison tells a network error apart from any other failure', async () => {
    const compare = (res) => runMissionCompare({ brief, compareDir: mkDir(), projectCwd: '/p', order: ['new', 'best'], deps: deps(fake([res])) });
    for (const field of ['out', 'err']) {
      const r = await compare({ ok: false, code: 1, [field]: 'API Error: Unable to connect to API (ENOTFOUND)' });
      expect(r).toMatchObject({ ok: false, networkError: true });
      expect(r.error).toMatch(/network/);
    }
    const others = [
      { ok: false, error: 'exit 1' }, { ok: false, error: 'timeout', err: 'ETIMEDOUT' }, { ok: true, out: 'ECONNREFUSED', structured: null },
      { ok: false, error: 'exit 1', err: 'Permission deny rule (/t/s.json): Glob(//p/raw\\[ab\\]c/ENOTFOUND/**) is not matched by file permission checks\n' },
    ];
    for (const res of others) {
      const r = await compare(res);
      expect(r.ok).toBe(false);
      expect(r.networkError).toBeUndefined();
    }
  });

  it('a timeout or a bad answer is no network error, whatever the output says', async () => {
    for (const res of [{ ok: false, error: 'timeout', err: 'ETIMEDOUT' }, { ok: true, out: 'ECONNREFUSED', structured: null }]) {
      const f = fake([res]);
      const r = await runMissionJudge({ brief, judgeDir: mkDir(), projectCwd: '/p', deps: deps(f) });
      expect(r.ok).toBe(false);
      expect(r.networkError).toBeUndefined();
      expect(f.seen).toHaveLength(2);
    }
  });

  it('a stopped judge or comparison reads as cancelled and is not retried', async () => {
    const stop = new AbortController();
    const seen = [];
    const run = async (_p, o) => { seen.push(o.signal); stop.abort(); return { ok: false, error: 'cancelled', cancelled: true }; };
    const d = { runClaudeP: run, resolveMission: () => mission };
    const j = await runMissionJudge({ brief, judgeDir: mkDir(), projectCwd: '/p', signal: stop.signal, deps: d });
    const c = await runMissionCompare({ brief, compareDir: mkDir(), projectCwd: '/p', order: ['new', 'best'], signal: stop.signal, deps: d });
    for (const r of [j, c]) expect(r).toEqual({ ok: false, cancelled: true, error: 'cancelled' });
    expect(seen).toEqual([stop.signal, stop.signal]);
  });

  it('missing judge mission', async () => {
    const f = fake([{ ok: true, structured: good }]);
    const r = await runMissionJudge({ brief, judgeDir: mkDir(), projectCwd: '/p', deps: { runClaudeP: f.fn, resolveMission: () => null } });
    expect(r.ok).toBe(false);
    expect(f.seen).toHaveLength(0);
  });

  it('removes the temp copy after success and after an error', async () => {
    const f = fake([{ ok: true, structured: good }]);
    await runMissionJudge({ brief, judgeDir: mkDir(), projectCwd: '/p', deps: deps(f) });
    expect(fs.existsSync(f.seen[0].opts.cwd)).toBe(false);
    const seen = [];
    const boom = { runClaudeP: async (_p, o) => { seen.push(o.cwd); throw new Error('boom'); }, resolveMission: () => mission };
    const r = await runMissionJudge({ brief, judgeDir: mkDir(), projectCwd: '/p', deps: boom });
    expect(r.ok).toBe(false);
    expect(fs.existsSync(seen[0])).toBe(false);
  });

  it('compares in both orders and reports failure', async () => {
    const f = fake([{ ok: true, structured: { closer: 'x' } }]);
    const a = await runMissionCompare({ brief, compareDir: mkDir(), projectCwd: '/p', order: ['new', 'best'], deps: deps(f) });
    expect(a).toMatchObject({ ok: true, closer: 'new' });
    const b = await runMissionCompare({ brief, compareDir: mkDir(), projectCwd: '/p', order: ['best', 'new'], deps: deps(f) });
    expect(b.closer).toBe('best');
    expect(f.seen[0].opts).toMatchObject({ tools: 'Read,Grep,Glob', timeoutMs: 900000, ledger: { step: 'mission-compare' } });
    expect(f.seen[0].prompt).not.toMatch(/\bnew\b|\bolder\b|\bnewer\b|\bbest\b|latest|previous/i);
    expect(fs.existsSync(f.seen[0].opts.cwd)).toBe(false);
    const bad = fake([{ ok: false, error: 'x' }]);
    const c = await runMissionCompare({ brief, compareDir: mkDir(), projectCwd: '/p', order: ['new', 'best'], deps: deps(bad) });
    expect(c.ok).toBe(false);
  });

  const calls = {
    judge: (projectCwd, d) => runMissionJudge({ brief, judgeDir: mkDir(), projectCwd, deps: d }),
    compare: (projectCwd, d) => runMissionCompare({ brief, compareDir: mkDir(), projectCwd, order: ['new', 'best'], deps: d }),
  };
  const answer = { ok: true, structured: { ...good, closer: 'x' } };

  for (const [name, call] of Object.entries(calls)) {
    it(`${name}: denies the project, worktrees, ~/.claude and scheduler home, as given and real`, async () => {
      const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mj-deny-')));
      const real = path.join(base, 'real');
      const link = path.join(base, 'link');
      fs.mkdirSync(real);
      fs.symlinkSync(real, link);
      const prev = process.env.SM_SCHEDULER_HOME;
      const home = path.join(base, 'home-link');
      fs.mkdirSync(path.join(base, 'home-real'));
      fs.symlinkSync(path.join(base, 'home-real'), home);
      process.env.SM_SCHEDULER_HOME = home;
      try {
        const f = fake([answer]);
        expect((await call(link, deps(f))).ok).toBe(true);
        const { denyRead } = f.seen[0].opts;
        for (const d of [link, real, home, path.join(base, 'home-real'), schedulerPaths.worktreeRoot('job'), schedulerPaths.worktreeRoot('epic'), schedulerPaths.claudeHome()]) {
          expect(denyRead).toContain(d);
        }
        expect(new Set(denyRead).size).toBe(denyRead.length);
      } finally {
        if (prev === undefined) delete process.env.SM_SCHEDULER_HOME; else process.env.SM_SCHEDULER_HOME = prev;
      }
    });

    it(`${name}: denies the artifact staging folder, as given and real, and temp folders jobs left behind`, async () => {
      const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mj-base-')));
      const [real, link] = [path.join(base, 'real'), path.join(base, 'link')];
      fs.mkdirSync(path.join(real, 'artifact-staging'), { recursive: true });
      fs.symlinkSync(real, link);
      const left = fs.mkdtempSync(path.join(os.tmpdir(), 'smj-'));
      // A link is not a job's folder; this one would make the judge refuse its own copy.
      const trap = path.join(os.tmpdir(), `smj-link-${path.basename(base)}`);
      fs.symlinkSync(os.tmpdir(), trap);
      const prev = process.env.SM_WORKTREE_ROOT;
      process.env.SM_WORKTREE_ROOT = link;
      try {
        const f = fake([answer]);
        expect((await call('/p', deps(f))).ok).toBe(true);
        const { denyRead } = f.seen[0].opts;
        for (const d of [path.join(link, 'artifact-staging'), path.join(real, 'artifact-staging'), left, fs.realpathSync(left)]) expect(denyRead).toContain(d);
        expect(denyRead).not.toContain(trap);
      } finally {
        if (prev === undefined) delete process.env.SM_WORKTREE_ROOT; else process.env.SM_WORKTREE_ROOT = prev;
        fs.rmSync(trap);
        fs.rmSync(left, { recursive: true });
        fs.rmSync(base, { recursive: true });
      }
    });

    it(`${name}: refuses when the temp copy would be inside a denied folder, and leaves nothing behind`, async () => {
      const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mj-tmp-')), 'link');
      fs.symlinkSync(os.tmpdir(), link);
      const f = fake([answer]);
      const mk = vi.spyOn(fs, 'mkdtempSync');
      try {
        for (const projectCwd of [os.tmpdir(), link]) {
          const r = await call(projectCwd, deps(f));
          expect(r.ok).toBe(false);
          expect(r.error).toMatch(/inside a folder the judge must not read/);
          expect(r.error).toContain(projectCwd);
        }
        const copies = mk.mock.results.map((m) => m.value).filter((d) => path.basename(d).startsWith('review-'));
        expect(copies).toHaveLength(2);
        for (const d of copies) expect(fs.existsSync(d)).toBe(false);
      } finally { mk.mockRestore(); }
      expect(f.seen).toHaveLength(0);
    });
  }

  it('a folder name echoed in a CLI rule warning is not read as a sign-in or limit error', async () => {
    const err = 'Permission deny rule (/t/s.json): Glob(//p/authentication/**) is not matched by file permission checks\n';
    const f = fake([{ ok: false, error: 'exit 1', err }]);
    const r = await runMissionJudge({ brief, judgeDir: mkDir(), projectCwd: '/p/authentication', deps: deps(f) });
    expect(r.ok).toBe(false);
    expect(r.retryLater).toBeUndefined();
  });
});
