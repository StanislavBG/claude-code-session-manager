'use strict';
import { describe, it, expect } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { judgeSchemaFor, runMissionJudge, runMissionCompare } = require('../missionJudge.cjs');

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
});
