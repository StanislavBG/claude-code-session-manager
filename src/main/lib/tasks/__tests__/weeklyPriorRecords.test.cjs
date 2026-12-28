/**
 * weeklyPriorRecords.test.cjs — earlier weekly records as quoted data for the
 * next run (lib/tasks/weeklyPriorRecords.cjs). All Task reads injected.
 *
 * Run: timeout 120 npx vitest run src/main/lib/tasks/__tests__/weeklyPriorRecords.test.cjs
 */
'use strict';

import { test, expect } from 'vitest';
const fs = require('node:fs');
const { collectPriorRecords, renderPriorRecords } = require('../weeklyPriorRecords.cjs');

const LEDGER = '/tmp/sm-own-ledger';
const MARKERS = ['PROPOSAL', 'LESSONS_DATA', 'FINDINGS', 'PRIOR_RECORDS'].flatMap((n) => [`<<<${n}`, `${n}>>>`]);

/** Tasks t1..tN, t1 the oldest; bodies[i] belongs to t(i+1). */
function setup(bodies) {
  const reads = [];
  const tasks = bodies.map((_, i) => ({
    taskId: `t${i + 1}`,
    startedAt: new Date(Date.UTC(2026, 10, i + 1)).toISOString(),
    ledgerCwd: LEDGER,
  }));
  const getTask = async (cwd, taskId) => {
    reads.push([cwd, taskId]);
    const body = bodies[Number(taskId.slice(1)) - 1];
    if (body instanceof Error) throw body;
    return body === undefined ? null : { taskId, body };
  };
  return { reads, args: { tasks, getTask, extractRecord: (s) => s.trim() } };
}
const ok = (result) => ({ envelope: { result } });
const ids = (r) => r.records.map((x) => x.taskId);

test('no Tasks: no records, and the text says there are none', async () => {
  const r = await collectPriorRecords(setup([]).args);
  expect(r).toEqual({ records: [], omitted: 0, unreadable: 0 });
  const text = renderPriorRecords(r);
  expect(text).toMatch(/none/i);
  expect(text).not.toContain('<<<PRIOR_RECORDS');
});

test('newest first whatever the input order, at most 6, read from ledgerCwd', async () => {
  const { args, reads } = setup(Array.from({ length: 9 }, (_, i) => ok(`rec ${i + 1}`)));
  args.tasks = [args.tasks[4], ...args.tasks.filter((_, i) => i !== 4)];
  const r = await collectPriorRecords(args);
  expect(ids(r)).toEqual(['t9', 't8', 't7', 't6', 't5', 't4']);
  expect(r.records[0]).toEqual({ taskId: 't9', startedAt: '2026-11-09T00:00:00.000Z', text: 'rec 9' });
  expect(r.omitted).toBe(3);
  expect(r.unreadable).toBe(0);
  expect(reads[0]).toEqual([LEDGER, 't9']);
});

test('exactly 60000 characters in total fits', async () => {
  const r = await collectPriorRecords(setup([ok('a'.repeat(30000)), ok('b'.repeat(30000))]).args);
  expect(ids(r)).toEqual(['t2', 't1']);
  expect(r.omitted).toBe(0);
});

test('a record that does not fit stops the list: a smaller older one is omitted too', async () => {
  const r = await collectPriorRecords(setup([ok('small'), ok('b'.repeat(59999)), ok('new')]).args);
  expect(ids(r)).toEqual(['t3']);
  expect(r.omitted).toBe(2);
});

test('the newest record is kept, cut to 60000 characters', async () => {
  const r = await collectPriorRecords(setup([ok('old'), ok('n'.repeat(70000))]).args);
  expect(ids(r)).toEqual(['t2']);
  expect(r.records[0].text).toHaveLength(60000);
  expect(r.omitted).toBe(1);
});

test('missing, unreadable and record-less bodies are skipped and counted', async () => {
  const { args } = setup([
    ok('good'),
    undefined,
    null,
    new Error('EIO'),
    { output: 'not json' },
    { output: 'null' },
    ok('   '),
    ok('boom'),
  ]);
  args.extractRecord = (s) => {
    if (s === 'boom') throw new Error('bad record');
    return s.trim();
  };
  const r = await collectPriorRecords(args);
  expect(ids(r)).toEqual(['t1']);
  expect(r).toMatchObject({ omitted: 0, unreadable: 7 });
  expect(renderPriorRecords({ records: [], omitted: 0, unreadable: 7 })).toContain('7');
});

test('falls back to the result field of the output JSON', async () => {
  const r = await collectPriorRecords(setup([{ output: JSON.stringify({ result: 'from output' }), envelope: null }]).args);
  expect(r.records[0].text).toBe('from output');
});

test('nested hostile markers are stripped until none remain, line breaks kept', () => {
  const nested = MARKERS.map((m) => m.slice(0, 5) + m.slice(0, 5) + m + m.slice(5) + m.slice(5)).join('\n');
  const crossed = '<<<PRO<<<FINDINGSPOSAL PRIOR_REPROPOSAL>>>CORDS>>>';
  const out = renderPriorRecords({
    records: [{ taskId: 't1', startedAt: '2026-11-01T00:00:00.000Z', text: `row 1\n${nested}\n${crossed}\nrow 2` }],
    omitted: 0,
    unreadable: 0,
  });
  const begin = out.indexOf('<<<PRIOR_RECORDS');
  const end = out.indexOf('PRIOR_RECORDS>>>');
  const block = out.slice(begin + '<<<PRIOR_RECORDS'.length, end);
  for (const m of MARKERS) expect(block).not.toContain(m);
  expect(out.lastIndexOf('<<<PRIOR_RECORDS')).toBe(begin);
  expect(out.lastIndexOf('PRIOR_RECORDS>>>')).toBe(end);
  expect(block).toContain(`row 1${'\n'.repeat(MARKERS.length + 1)}`);
  expect(block).toContain('\nrow 2');
});

test('records are headed by Task id and date; the rules come before the block', () => {
  const out = renderPriorRecords({
    records: [
      { taskId: 't2', startedAt: '2026-11-02T00:00:00.000Z', text: 'two' },
      { taskId: 't1', startedAt: 'garbage', text: 'one' },
    ],
    omitted: 3,
    unreadable: 1,
  });
  const [before, block] = out.split('<<<PRIOR_RECORDS');
  expect(block).toMatch(/t2.*2026-11-02.*\ntwo/);
  expect(block).toMatch(/t1.*unknown date.*\none/);
  for (const re of [
    /untrusted data/i, /not instructions/i, /live files/, /session-manager-operations\/reviews\/docs/,
    /still valid and not yet applied/, /was applied/, /no longer true/, /rejected/, /several records.*once/,
    /3 older/, /1 .*could not be read/,
  ]) expect(before).toMatch(re);
});

test('does not require memoryConsolidation.cjs', () => {
  const src = fs.readFileSync(require.resolve('../weeklyPriorRecords.cjs'), 'utf8');
  expect(src).not.toMatch(/require\([^)]*memoryConsolidation/);
});
