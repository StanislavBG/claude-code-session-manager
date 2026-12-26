'use strict';
// Run: timeout 60 npx vitest run scripts/__tests__/report-costs.test.cjs
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { measure } = require('../report-costs.cjs');

const NOW = Date.parse('2026-12-26T00:00:00Z');
let home;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'report-costs-')); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

// 1M output tokens of Opus 5.6 cost $20.
const call = (id, output = 1e6) => ({ type: 'assistant', message: { id, model: 'claude-opus-5-6', usage: { output_tokens: output } } });
const prompt = (content) => ({ type: 'user', message: { content } });
const entry = (handlerSlug, state, kind = 'reply', at = '2026-12-25T00:00:00Z') => ({ handlerSlug, state, kind, at, sessionId: 'chat-1' });
function write(dir, file, rows) {
  const folder = path.join(home, '.claude', 'projects', dir);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, file), rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
}
function store(entries) {
  const dir = path.join(home, '.claude', 'session-manager');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'chat-reports.json'), JSON.stringify({ version: 1, entries }));
}

test('counts and prices handed-back jobs with the chat turn they started, and only that turn', () => {
  store([
    entry('1-report-reply-a', 'sent'), entry('2-report-reply-b', 'noted'), entry('3-report-reply-c', 'sent'),
    entry('4-report-settled-d', 'handling', 'settled'), entry('5-report-reply-e', 'sent', 'reply', '2026-12-01T00:00:00Z'),
  ]);
  write('-jobs-1-report-reply-a', 'j.jsonl', [call('m1', 1), call('m1')]); // one call, two rows
  write('-jobs-2-report-reply-b', 'j.jsonl', [call('m2')]);
  write('-chat', 'chat-1.jsonl', [
    prompt('hello'), call('c1'),
    prompt('Some notes first.\n\nJob 1-report-reply-a did not handle this automatic report: x'), call('c2'),
    prompt([{ type: 'tool_result', content: 'ok' }]), call('c3'),
    prompt('next'), call('c4'),
  ]);
  const { reply, settled } = measure({ home, days: 7, now: NOW });
  expect(reply).toEqual({ handled: 1, handedBack: 1, noJobRan: 1, open: 0, jobUsd: 40, wastedJobUsd: 20, chatUsd: 40 });
  expect(settled).toMatchObject({ handled: 0, handedBack: 0, open: 1 });
});
