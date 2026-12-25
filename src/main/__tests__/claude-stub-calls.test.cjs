/**
 * claude-stub-calls.test.cjs — the reader of a stub `claude`'s calls.jsonl.
 * A test polls that file while the stub writes it, so its last line can be half there.
 *
 * Run: npx vitest run src/main/__tests__/claude-stub-calls.test.cjs
 */

'use strict';

import { test, expect, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const claudeStub = require('../../../tests/helpers/claudeStub.cjs');

let dir;
let file;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-stub-calls-'));
  file = path.join(dir, 'calls.jsonl');
});
afterEach(() => {
  claudeStub.reapClaudeStubs();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('no file yet and an empty file are no calls', () => {
  expect(claudeStub.readStubCalls(file)).toEqual([]);
  fs.writeFileSync(file, '');
  expect(claudeStub.readStubCalls(file)).toEqual([]);
});

test('every finished line is read, in order', () => {
  fs.writeFileSync(file, '{"kind":"maker"}\n{"kind":"judge"}\n');
  expect(claudeStub.readStubCalls(file)).toEqual([{ kind: 'maker' }, { kind: 'judge' }]);
});

test('an unfinished last line is ignored, even when it parses', () => {
  for (const tail of ['{"kind":"jud', '{"kind":"judge"}']) {
    fs.writeFileSync(file, `{"kind":"maker"}\n${tail}`);
    expect(claudeStub.readStubCalls(file)).toEqual([{ kind: 'maker' }]);
  }
});

test('a broken line that is finished still throws', () => {
  for (const text of ['{"kind":"mak\n{"kind":"judge"}\n', '{"kind":"mak\n{"kind":"jud', '{"kind":"maker"}\n{"kind":"jud\n']) {
    fs.writeFileSync(file, text);
    expect(() => claudeStub.readStubCalls(file)).toThrow(SyntaxError);
  }
});

test('a generated stub has the same reader', () => {
  const stub = claudeStub.writeClaudeStub({ seedPersona: false, body: 'process.stdout.write(JSON.stringify(readStubCalls(process.argv[2])));' });
  const run = () => JSON.parse(execFileSync(stub, [file], { encoding: 'utf8', stdio: 'pipe' }));
  fs.writeFileSync(file, '{"kind":"maker"}\n{"kind":"jud');
  expect(run()).toEqual([{ kind: 'maker' }]);
  fs.writeFileSync(file, '{"kind":"mak\n{"kind":"judge"}\n');
  expect(run).toThrow(/SyntaxError/);
});
