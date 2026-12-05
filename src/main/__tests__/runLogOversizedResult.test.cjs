'use strict';

// Run: timeout 300 npx vitest run src/main/__tests__/runLogOversizedResult.test.cjs
import { beforeAll, afterAll, describe, expect, test } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { clearMainModuleCache } = require('./_helpers/schedulerHarness.cjs');

let sched;
let reaper;
let rca;
let dir;

const SO = { schedulerVerdict: 'PASS', notes: 'x'.repeat(70 * 1024) };
const resultEvent = {
  type: 'result', subtype: 'success', is_error: false,
  result: JSON.stringify(SO), structured_output: SO,
  modelUsage: { 'claude-opus-5-5': { inputTokens: 1 } },
};
const resultLine = JSON.stringify(resultEvent);
const trailer = ['[scheduler] exit code 0', '[scheduler] run finished', ''].join('\n');

function writeLog(name, body) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, body);
  return p;
}

beforeAll(() => {
  clearMainModuleCache();
  sched = require('../scheduler.cjs');
  reaper = require('../lib/scheduler/reaperHelpers.cjs');
  rca = require('../lib/scheduler/rcaReport.cjs');
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-log-oversized-'));
});
afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('oversized (> 64 KB) result line', () => {
  test('fixture line exceeds 64 KB', () => {
    expect(Buffer.byteLength(resultLine)).toBeGreaterThan(64 * 1024);
  });

  test('scheduler readers return the written values', () => {
    const log = writeLog('a.log', `{"type":"system","subtype":"init"}\n${resultLine}\n${trailer}`);
    expect(sched.extractStructuredOutputFromLog(log)).toEqual(SO);
    expect(sched.extractResultTextFromLog(log)).toBe(resultEvent.result);
    expect(sched.extractModelFromLog(log)).toBe('claude-opus-5-5');
  });

  test('classifyRunOutcome returns success', () => {
    const log = writeLog('b.log', `${resultLine}\n${trailer}`);
    expect(reaper.classifyRunOutcome(log)).toBe('success');
  });

  test('rca log tail holds the whole result line (structured PASS seen)', () => {
    const log = writeLog('c.log', `{"type":"system","subtype":"init"}\n${resultLine}\n${trailer}`);
    const tail = rca.readRcaLogTail(log);
    expect(tail).toContain(resultLine);
    expect(tail.split('\n').some((l) => rca.structuredPassLine(l))).toBe(true);
    expect(typeof rca.classifyFailure({ verdict: 'FAIL', logTail: tail })).toBe('string');
  });

  test('missing log: readers return null, never throw', () => {
    const missing = path.join(dir, 'nope.log');
    expect(sched.extractStructuredOutputFromLog(missing)).toBeNull();
    expect(sched.extractResultTextFromLog(missing)).toBeNull();
    expect(sched.extractModelFromLog(missing)).toBeNull();
  });
});

describe('extractResultTextFromLog reads only the LAST result event', () => {
  test('last result event without string result → null (no fallback)', () => {
    const first = JSON.stringify({ type: 'result', subtype: 'success', result: 'earlier' });
    const last = JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true });
    const log = writeLog('d.log', `${first}\n${last}\n${trailer}`);
    expect(sched.extractResultTextFromLog(log)).toBeNull();
  });
});
