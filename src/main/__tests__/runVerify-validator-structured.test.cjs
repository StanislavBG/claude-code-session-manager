/**
 * runVerify-validator-structured.test.cjs — a validator run is read-only by
 * design: its deliverable is the structured output (`schedulerVerdict` +
 * `verdicts`), never a commit. A validator PASS with a non-empty `verdicts`
 * array must verify `pass_no_commit_validator_verdicts` (job 6341 incident:
 * parked silent_no_op); a structured FAIL, an empty `verdicts`, another
 * persona, or no structured output must not.
 */
import { test, beforeAll, afterAll, vi } from 'vitest';
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { verifyRun } = require('../runVerify.cjs');

let writeSpy;
beforeAll(() => {
  writeSpy = vi.spyOn(require('../config.cjs'), 'writeJsonSync').mockImplementation((abs, data) => {
    fs.writeFileSync(abs, JSON.stringify(data, null, 2) + '\n');
    return { ok: true, mtimeMs: 0 };
  });
});
afterAll(() => writeSpy.mockRestore());

const PASS = {
  schedulerVerdict: 'PASS',
  verdicts: [{ prd: '6340-restart-toast-once-everywhere', verdict: 'VERIFIED', evidence: 'gate green' }],
};

function writeLog(dir, slug, structuredOutput) {
  const result = { type: 'result', subtype: 'success', result: 'validation done' };
  if (structuredOutput !== undefined) result.structured_output = structuredOutput;
  const lines = [
    '[scheduler] starting ' + slug + ' at 2026-12-21T00:00:00.000Z',
    JSON.stringify(result),
    '[scheduler] exit code=0 (raw code=0 signal=null) duration=47s',
  ];
  fs.writeFileSync(path.join(dir, `${slug}.log`), lines.join('\n') + '\n');
}

async function run({ agentType, structuredOutput }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-validator-'));
  try {
    const slug = '6341-validate-restart-toast-once-everywhere';
    writeLog(tmp, slug, structuredOutput);
    const prdPath = path.join(tmp, `${slug}.md`);
    fs.writeFileSync(prdPath, `---\ntitle: Validate\ncwd: /tmp\nagentType: ${agentType}\n---\n# Body\n\n# Files\n\n- src/renderer/lib/ipcSkew.ts\n`);
    return await verifyRun({
      runDir: tmp,
      prdPath,
      queueEntry: { slug, status: 'running', agentType, cwd: tmp },
      allJobs: [],
      exitCode: 0,
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('(a) validator PASS with verdicts verifies pass_no_commit_validator_verdicts', { timeout: 10_000 }, async () => {
  const v = await run({ agentType: 'validator', structuredOutput: PASS });
  assert.equal(v.verdict, 'pass_no_commit_validator_verdicts');
  assert.equal(v.downgradeTo ?? null, null);
});

test('(b) validator structured FAIL stays sentinel_fail', { timeout: 10_000 }, async () => {
  const v = await run({ agentType: 'validator', structuredOutput: { ...PASS, schedulerVerdict: 'FAIL' } });
  assert.equal(v.verdict, 'sentinel_fail');
  assert.equal(v.downgradeTo, 'needs_review');
});

test('(c) validator PASS with empty verdicts does not get the new verdict', { timeout: 10_000 }, async () => {
  const v = await run({ agentType: 'validator', structuredOutput: { schedulerVerdict: 'PASS', verdicts: [] } });
  assert.notEqual(v.verdict, 'pass_no_commit_validator_verdicts');
});

test('(d) dev-lead with the same PASS object does not get the new verdict', { timeout: 10_000 }, async () => {
  const v = await run({ agentType: 'dev-lead', structuredOutput: PASS });
  assert.notEqual(v.verdict, 'pass_no_commit_validator_verdicts');
});

test('(e) validator with no structured output does not get the new verdict', { timeout: 10_000 }, async () => {
  const v = await run({ agentType: 'validator', structuredOutput: undefined });
  assert.notEqual(v.verdict, 'pass_no_commit_validator_verdicts');
});
