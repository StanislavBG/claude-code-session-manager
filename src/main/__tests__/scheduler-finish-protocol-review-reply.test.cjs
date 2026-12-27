// A review command (e.g. built-in /security-review) may say its report must be
// the final reply. In a scheduled run it is not — Bilko job 1685 obeyed that and
// ended before VERIFY, COMMIT and the verdict line. The in-run review steps
// must say so; the deferred (no in-run review) variant must stay unchanged.
import { describe, it, expect } from 'vitest';
const { buildFinishProtocol } = require('../scheduler.cjs');

const RULE_MARKER = 'report must be your final reply';

describe('finish protocol: review report is not the final reply', () => {
  const inRun = buildFinishProtocol({ reviewInRun: true });
  const deferred = buildFinishProtocol({ reviewInRun: false });

  it('in-run protocol carries the rule before the VERIFY step', () => {
    const ruleAt = inRun.indexOf(RULE_MARKER);
    const securityAt = inRun.indexOf('SECURITY REVIEW');
    const verifyAt = inRun.indexOf('3. VERIFY');
    expect(ruleAt).toBeGreaterThan(-1);
    expect(verifyAt).toBeGreaterThan(-1);
    expect(ruleAt).toBeGreaterThan(securityAt);
    expect(ruleAt).toBeLessThan(verifyAt);
    const block = inRun.slice(ruleAt, verifyAt);
    expect(block).toMatch(/in this run it is not/i);
    expect(block).toMatch(/findings into your final report/);
    expect(block).toMatch(/next step/);
  });

  it('deferred protocol has no such rule', () => {
    expect(deferred).not.toContain(RULE_MARKER);
    expect(deferred).not.toMatch(/in this run it is not/i);
  });

  it('no protocol line starts with a verdict sentinel', () => {
    for (const text of [inRun, deferred]) {
      for (const line of text.split('\n')) {
        expect(line.startsWith('SCHEDULER_VERDICT:')).toBe(false);
        expect(line.startsWith('FOREIGN_WIP_PATHS:')).toBe(false);
      }
    }
  });
});

// Follow-ups named only in a run report vanish; commits are what the validator
// reads. The COMMIT step must ask for one `Follow-up:` trailer per item.
describe('finish protocol: COMMIT step asks for Follow-up trailers', () => {
  for (const reviewInRun of [true, false]) {
    it(`reviewInRun=${reviewInRun}`, () => {
      const text = buildFinishProtocol({ reviewInRun });
      const commitAt = text.search(/\d\. COMMIT/);
      const verdictAt = text.search(/\d\. VERDICT LINE/);
      expect(commitAt).toBeGreaterThan(-1);
      const step = text.slice(commitAt, verdictAt);
      expect(step).toContain('`Follow-up: <one line>` trailer per item');
      expect(step).toContain('-m "Follow-up: <item>"');
      expect(step).toMatch(/Do not do that work/);
    });
  }
});

// Both review skills compare with origin/HEAD unless told otherwise; main is often
// many commits ahead of it, so a job reviewed (and edited) other jobs' work.
describe('finish protocol: the review covers only this job\'s own changes', () => {
  const FORK = 'a1b2c3d4'.repeat(5);
  const steps = (text) => {
    const [one, two, three] = ['1. CODE REVIEW', '2. SECURITY REVIEW', '3. VERIFY'].map((m) => text.indexOf(m));
    return [text.slice(one, two), text.slice(two, three)];
  };
  const flat = (s) => s.replace(/\s+/g, ' ');

  it('a known base: both steps name the full commit, and /code-review gets it as its target', () => {
    const [code, security] = steps(buildFinishProtocol({ reviewBase: FORK })).map(flat);
    expect(code).toContain(`/code-review medium --fix git diff ${FORK} plus untracked files`);
    for (const step of [code, security]) expect(step).toContain(`\`git diff ${FORK}\` plus untracked files`);
  });

  it.each([[FORK], [undefined]])('base %s: no origin or upstream, no edits in code the job did not change', (reviewBase) => {
    const [code, security] = steps(buildFinishProtocol({ reviewBase })).map(flat);
    for (const step of [code, security]) expect(step).toMatch(/Do not compare with origin or the upstream branch/);
    expect(code).toMatch(/Do not edit a file only because the review found something in code this job did not change/);
    expect(code).toMatch(/Name such a finding in your final report instead/);
    expect(security).toMatch(/same rule/i);
  });

  it.each([undefined, null, '', 'not-a-commit', 'abc'])('no usable base (%s): the uncommitted changes, never undefined or null', (reviewBase) => {
    const text = buildFinishProtocol({ reviewBase });
    const [code, security] = steps(text).map(flat);
    expect(code).toContain('/code-review medium --fix git diff HEAD plus untracked files');
    for (const step of [code, security]) expect(step).toContain('your uncommitted changes: `git diff HEAD` plus untracked files');
    expect(text).not.toMatch(/undefined|null/);
    expect(text).toBe(buildFinishProtocol());
  });

  it('the deferred and report-handler variants do not change with a base', () => {
    for (const flags of [{ reviewInRun: false }, { reviewInRun: true, isReportHandler: true }, { reviewInRun: false, isReportHandler: true }]) {
      const text = buildFinishProtocol({ ...flags, reviewBase: FORK });
      expect(text).toBe(buildFinishProtocol(flags));
      expect(text).not.toMatch(/origin|upstream|git diff/);
    }
    expect(buildFinishProtocol({ reviewInRun: false })).toContain("1. REVIEW — skip it in this run. The plan's trailing validator job reviews code and security once, for the whole plan. Do NOT run /code-review or /security-review here.\n2. VERIFY");
  });
});

// /security-review runs `git diff origin/HEAD...` while it loads; a project with no
// remote (Self, 17 jobs in one week) has no such ref, so the skill never started.
describe('finish protocol: security step without origin/HEAD', () => {
  const FORK = 'a1b2c3d4'.repeat(5);
  const step = (text) => text.slice(text.indexOf('2. SECURITY REVIEW'), text.indexOf('3. VERIFY'));

  it('is done by hand over the same changes, and keeps the shared rules', () => {
    const s = step(buildFinishProtocol({ reviewBase: FORK, hasOriginHead: false }));
    expect(s).toContain('Do NOT run `/security-review`');
    expect(s).toContain(`\`git diff ${FORK}\` plus untracked files`);
    expect(s).toContain('injection, secrets, path');
    expect(s).toContain(RULE_MARKER);
  });

  it('runs the skill when the ref exists, and by default', () => {
    expect(step(buildFinishProtocol({ hasOriginHead: true }))).toContain('run `/security-review` and fix');
    expect(buildFinishProtocol({ hasOriginHead: true })).toBe(buildFinishProtocol());
  });

  it('hasOriginHead reads the real repo', async () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const { execFileSync } = require('node:child_process');
    const { hasOriginHead } = require('../scheduler/gitTreeGuard.cjs');
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'sm-origin-head-'));
    const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args]);
    try {
      git('init', '-q', '-b', 'main');
      git('commit', '-q', '--allow-empty', '-m', 'x');
      expect(await hasOriginHead(dir)).toBe(false);
      git('update-ref', 'refs/remotes/origin/main', 'HEAD');
      git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
      expect(await hasOriginHead(dir)).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('finish protocol: Bash rules', () => {
  it.each([true, false])('reviewInRun=%s: absolute paths, and the Write tool for long text', (reviewInRun) => {
    const text = buildFinishProtocol({ reviewInRun });
    expect(text).toContain('Use absolute paths. A `cd` in one Bash call stays in effect');
    expect(text).toContain('long text with the Write tool, not with a\n  heredoc');
  });
});
