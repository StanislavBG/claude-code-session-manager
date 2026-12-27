'use strict';

/**
 * Unit test for exchanges.cjs.
 *
 * PRD 1391: exchanges now write to <cwd>/session-manager-operations/
 * prompt-sessions/exchanges.jsonl instead of the old global
 * ~/.claude/knowledge-log/exchanges/<encodeCwd(cwd)>.jsonl store — each test
 * uses a fresh tmp directory as its project `cwd` so no real project state is
 * touched.
 *
 * Stubs summarize.cjs to avoid any network calls.
 *
 * Run: timeout 300 npx vitest run src/main/__tests__/exchanges.test.cjs
 */

import { test, describe, beforeEach, afterEach } from 'vitest';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

function mkTmpProject() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'exchanges-test-'));
}

function exchangesLogPath(cwd) {
  return path.join(cwd, 'session-manager-operations', 'prompt-sessions', 'exchanges.jsonl');
}

function stubSummarize(fn) {
  const summarizePath = require.resolve('../lib/summarize.cjs');
  delete require.cache[summarizePath];
  require.cache[summarizePath] = {
    id: summarizePath,
    filename: summarizePath,
    loaded: true,
    exports: { summarize: fn },
  };
}

beforeEach(() => {
  delete require.cache[require.resolve('../exchanges.cjs')];
});

describe('recordExchange', () => {
  test('writes a complete record when summarize succeeds', async () => {
    stubSummarize(async () => ({ summary: 'Test summary.', model: 'claude-haiku-4-5' }));

    const { recordExchange } = require('../exchanges.cjs');

    const cwd = mkTmpProject();
    const sessionId = 'sess-abc-123';
    const prompt = 'What is 2+2?';
    const result = 'The answer is 4.';

    await recordExchange({ sessionId, cwd, prompt, result });

    const content = await fsp.readFile(exchangesLogPath(cwd), 'utf8');
    const lines = content.trim().split('\n').filter(Boolean);
    assert.equal(lines.length, 1, 'should write exactly one line');

    const record = JSON.parse(lines[0]);
    assert.equal(record.sessionId, sessionId);
    assert.equal(record.cwd, cwd);
    assert.equal(record.prompt, prompt);
    assert.equal(record.result, result);
    assert.equal(record.summary, 'Test summary.');
    assert.equal(record.model, 'claude-haiku-4-5');
    assert.ok(record.ts, 'ts field should be present');
    assert.equal(record.degraded, undefined, 'should not have degraded field on success');
  });

  test('still writes a record when summarize degrades (no_api_key)', async () => {
    stubSummarize(async (text) => ({
      summary: text.slice(0, 600),
      model: 'raw',
      degraded: 'no_api_key',
    }));

    const { recordExchange } = require('../exchanges.cjs');

    const cwd = mkTmpProject();
    const sessionId = 'sess-degrade-456';
    const result = 'Some verbatim result text from the assistant.';

    await recordExchange({ sessionId, cwd, prompt: 'do something', result });

    const content = await fsp.readFile(exchangesLogPath(cwd), 'utf8');
    const lines = content.trim().split('\n').filter(Boolean);
    assert.equal(lines.length, 1);

    const record = JSON.parse(lines[0]);
    assert.equal(record.sessionId, sessionId);
    assert.equal(record.result, result, 'verbatim result must be stored');
    assert.equal(record.degraded, 'no_api_key');
    assert.equal(record.model, 'raw');
    // summary is the raw slice of the result
    assert.equal(record.summary, result.slice(0, 600));
  });

  test('appends multiple records to the same file', async () => {
    stubSummarize(async () => ({ summary: 'ok', model: 'claude-haiku-4-5' }));

    const { recordExchange } = require('../exchanges.cjs');

    const cwd = mkTmpProject();

    await recordExchange({ sessionId: 's1', cwd, prompt: 'first', result: 'res1' });
    await recordExchange({ sessionId: 's2', cwd, prompt: 'second', result: 'res2' });

    const content = await fsp.readFile(exchangesLogPath(cwd), 'utf8');
    const lines = content.trim().split('\n').filter(Boolean);
    assert.equal(lines.length, 2);

    const r1 = JSON.parse(lines[0]);
    const r2 = JSON.parse(lines[1]);
    assert.equal(r1.sessionId, 's1');
    assert.equal(r2.sessionId, 's2');
  });
});

describe('formatAskedResult / resultAwaitsInput', () => {
  test('formatAskedResult builds the exact needs-input string', () => {
    const { formatAskedResult } = require('../exchanges.cjs');
    assert.equal(
      formatAskedResult('Here is my plan.', ['Which DB?', 'Ship today?']),
      'Here is my plan.\n\n[asked: Which DB? | Ship today?]',
    );
    assert.equal(formatAskedResult('Body', ['One?']), 'Body\n\n[asked: One?]');
  });

  test('resultAwaitsInput is true only for a string ending with the marker block', () => {
    const { formatAskedResult, resultAwaitsInput } = require('../exchanges.cjs');
    assert.equal(resultAwaitsInput(formatAskedResult('Body', ['Q1?', 'Q2?'])), true);
    assert.equal(resultAwaitsInput(formatAskedResult('', ['Q?'])), true);
    assert.equal(resultAwaitsInput('Plain answer.'), false);
    assert.equal(resultAwaitsInput('Body\n\n[asked: Q?]\n\nmore text after'), false);
    assert.equal(resultAwaitsInput('Body [asked: Q?]'), false);
    assert.equal(resultAwaitsInput(''), false);
    assert.equal(resultAwaitsInput(undefined), false);
    assert.equal(resultAwaitsInput(null), false);
    assert.equal(resultAwaitsInput(42), false);
  });
});

describe('awaitingInputSessions', () => {
  function writeRows(cwd, lines) {
    const p = exchangesLogPath(cwd);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, lines.join('\n') + '\n');
  }
  const row = (sessionId, result, ts = new Date().toISOString()) =>
    JSON.stringify({ ts, sessionId, cwd: '/x', prompt: 'p', result, summary: 's', model: 'm' });

  test('returns sessions whose newest row awaits input', async () => {
    const { awaitingInputSessions, formatAskedResult } = require('../exchanges.cjs');
    const cwd = mkTmpProject();
    writeRows(cwd, [
      row('waiting', formatAskedResult('Body', ['Q?'])),
      row('done', 'plain answer'),
    ]);
    const set = await awaitingInputSessions(cwd);
    assert.ok(set instanceof Set);
    assert.deepEqual([...set], ['waiting']);
  });

  test('a later unmarked row for the same session removes it', async () => {
    const { awaitingInputSessions, formatAskedResult } = require('../exchanges.cjs');
    const cwd = mkTmpProject();
    writeRows(cwd, [
      row('a', formatAskedResult('Body', ['Q?'])),
      row('b', formatAskedResult('Body', ['Q?'])),
      row('a', 'answered and finished'),
      row('c', 'plain'),
      row('c', formatAskedResult('Again', ['Q2?'])),
    ]);
    const set = await awaitingInputSessions(cwd);
    assert.deepEqual([...set].sort(), ['b', 'c']);
  });

  test('missing file gives an empty Set', async () => {
    const { awaitingInputSessions } = require('../exchanges.cjs');
    const set = await awaitingInputSessions(mkTmpProject());
    assert.ok(set instanceof Set);
    assert.equal(set.size, 0);
  });

  test('malformed lines are skipped', async () => {
    const { awaitingInputSessions, formatAskedResult } = require('../exchanges.cjs');
    const cwd = mkTmpProject();
    writeRows(cwd, [
      row('w', formatAskedResult('Body', ['Q?'])),
      '{not json',
      'garbage line',
      row('x', formatAskedResult('Body', ['Q?'])),
    ]);
    const set = await awaitingInputSessions(cwd);
    assert.deepEqual([...set].sort(), ['w', 'x']);
  });

  describe('answer kept while the log is unchanged', () => {
    const realOpen = fsp.open;
    /** Paths opened through fsp.open since the test began. */
    let opened;
    let mod;
    const asked = (id) => row(id, mod.formatAskedResult('Body', ['Q?']), '2026-01-01T00:00:00.000Z');
    const ids = async (cwd) => [...(await mod.awaitingInputSessions(cwd))].sort();
    const opensOf = (cwd) => opened.filter((p) => p === exchangesLogPath(cwd)).length;

    beforeEach(() => {
      mod = require('../exchanges.cjs');
      mod._resetAwaitingInputCache();
      opened = [];
      fsp.open = (p, ...rest) => {
        opened.push(p);
        return realOpen(p, ...rest);
      };
    });
    afterEach(() => { fsp.open = realOpen; });

    test('an unchanged log is opened once', async () => {
      const cwd = mkTmpProject();
      writeRows(cwd, [asked('a')]);
      assert.deepEqual(await ids(cwd), ['a']);
      assert.deepEqual(await ids(cwd), ['a']);
      assert.equal(opensOf(cwd), 1);
    });

    test('parallel callers share one read, first time and after a change', async () => {
      const cwd = mkTmpProject();
      writeRows(cwd, [asked('a')]);
      const first = await Promise.all([ids(cwd), ids(cwd), ids(cwd)]);
      assert.deepEqual(first, [['a'], ['a'], ['a']]);
      assert.equal(opensOf(cwd), 1);

      fs.appendFileSync(exchangesLogPath(cwd), asked('b') + '\n');
      const second = await Promise.all([ids(cwd), ids(cwd), ids(cwd)]);
      assert.deepEqual(second, [['a', 'b'], ['a', 'b'], ['a', 'b']]);
      assert.equal(opensOf(cwd), 2);
    });

    test('changing a returned Set never changes another answer', async () => {
      const cwd = mkTmpProject();
      writeRows(cwd, [asked('a')]);
      const [one, two] = await Promise.all([
        mod.awaitingInputSessions(cwd), mod.awaitingInputSessions(cwd),
      ]);
      one.add('intruder');
      one.delete('a');
      assert.deepEqual([...two], ['a']);
      assert.deepEqual(await ids(cwd), ['a']);
      assert.equal(opensOf(cwd), 1);
    });

    test('an append gives a fresh answer', async () => {
      const cwd = mkTmpProject();
      writeRows(cwd, [asked('a')]);
      assert.deepEqual(await ids(cwd), ['a']);
      fs.appendFileSync(exchangesLogPath(cwd), row('a', 'answered') + '\n');
      assert.deepEqual(await ids(cwd), []);
    });

    test('a same-size rewrite gives a fresh answer', async () => {
      const cwd = mkTmpProject();
      const p = exchangesLogPath(cwd);
      writeRows(cwd, [asked('a')]);
      const { size } = fs.statSync(p);
      assert.deepEqual(await ids(cwd), ['a']);
      writeRows(cwd, [asked('b')]);
      fs.utimesSync(p, new Date(1000), new Date(1000));
      assert.equal(fs.statSync(p).size, size);
      assert.deepEqual(await ids(cwd), ['b']);
    });

    test('a replaced file with the same size and mtime gives a fresh answer', async () => {
      const cwd = mkTmpProject();
      const p = exchangesLogPath(cwd);
      const when = new Date(1000);
      writeRows(cwd, [asked('a')]);
      fs.utimesSync(p, when, when);
      const before = fs.statSync(p);
      assert.deepEqual(await ids(cwd), ['a']);
      fs.writeFileSync(`${p}.new`, asked('b') + '\n');
      fs.utimesSync(`${p}.new`, when, when);
      fs.renameSync(`${p}.new`, p);
      const after = fs.statSync(p);
      assert.equal(after.size, before.size);
      assert.equal(after.mtimeMs, before.mtimeMs);
      assert.notEqual(after.ino, before.ino);
      assert.deepEqual(await ids(cwd), ['b']);
    });

    test('a missing file is not remembered once the file appears', async () => {
      const cwd = mkTmpProject();
      assert.deepEqual(await ids(cwd), []);
      writeRows(cwd, [asked('a')]);
      assert.deepEqual(await ids(cwd), ['a']);
      fs.rmSync(exchangesLogPath(cwd));
      assert.deepEqual(await ids(cwd), []);
    });

    test('a failed open or read gives an empty Set and the next call reads again', async () => {
      const cwd = mkTmpProject();
      writeRows(cwd, [asked('a')]);
      const countingOpen = fsp.open;

      fsp.open = async () => { throw new Error('EMFILE'); };
      assert.deepEqual(await ids(cwd), []);
      assert.deepEqual(await mod.listExchanges({ cwd }), []);

      fsp.open = async () => ({
        read: async () => { throw new Error('EIO'); },
        close: async () => {},
      });
      assert.deepEqual(await ids(cwd), []);

      fsp.open = countingOpen;
      assert.deepEqual(await ids(cwd), ['a']);
      assert.equal(opensOf(cwd), 1);
    });

    test('keeps at most 50 logs, dropping the oldest', async () => {
      const cwds = Array.from({ length: 51 }, () => mkTmpProject());
      for (const cwd of cwds) {
        writeRows(cwd, [asked('a')]);
        await ids(cwd);
      }
      await ids(cwds[1]);
      assert.equal(opensOf(cwds[1]), 1, 'the 50 newest are kept');
      await ids(cwds[0]);
      assert.equal(opensOf(cwds[0]), 2, 'the oldest was dropped');
    });
  });
});

describe('removeSessionExchanges', () => {
  const realReadFile = fsp.readFile;
  const realRename = fsp.rename;
  const realHome = process.env.HOME;
  let home;
  let cwd;
  let log;
  let mod;

  const row = (sessionId, result = 'r') =>
    JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', sessionId, cwd: '/x', prompt: 'p', result, summary: 's' });
  const oldStorePath = () => path.join(
    home, '.claude', 'knowledge-log', 'exchanges', `${cwd.replace(/[^a-zA-Z0-9]/g, '-')}.jsonl`,
  );
  function write(file, content) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }

  beforeEach(() => {
    stubSummarize(async () => ({ summary: 'ok', model: 'm' }));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'exchanges-home-'));
    process.env.HOME = home;
    cwd = mkTmpProject();
    log = exchangesLogPath(cwd);
    mod = require('../exchanges.cjs');
  });
  afterEach(() => {
    fsp.readFile = realReadFile;
    fsp.rename = realRename;
    if (realHome === undefined) delete process.env.HOME;
    else process.env.HOME = realHome;
  });

  test('removes only the rows of that chat; everything else stays byte for byte', async () => {
    // Invalid JSON, odd spacing, a blank line, CRLF, invalid UTF-8, a mention
    // of the id outside sessionId, JSON that is no object, a torn last line.
    const keepA = Buffer.from(`${row('other', 'talks about gone')}\n{not json "sessionId":"gone"\n\n`);
    const keepB = Buffer.concat([
      Buffer.from('{ "sessionId" : "other",  "x": "é" }\r\nnull\n"gone"\n'),
      Buffer.from([0x7b, 0xff, 0xfe, 0x0a]),
      Buffer.from('{"sessionId":"gone","torn'),
    ]);
    write(log, Buffer.concat([
      Buffer.from(`${row('gone')}\n`), keepA, Buffer.from(`${row('gone', 'é')}\n`), keepB,
    ]));
    fs.chmodSync(log, 0o600);

    const res = await mod.removeSessionExchanges({ cwd, sessionId: 'gone' });

    assert.deepEqual(res, { removed: 2, files: [log] });
    assert.ok(fs.readFileSync(log).equals(Buffer.concat([keepA, keepB])));
    assert.equal(fs.statSync(log).mode & 0o777, 0o600, 'permissions are kept');
    assert.deepEqual(fs.readdirSync(path.dirname(log)), ['exchanges.jsonl'], 'no tmp file left');
  });

  test('removes a matching last row that has no newline', async () => {
    write(log, `${row('other')}\n${row('gone')}`);
    assert.equal((await mod.removeSessionExchanges({ cwd, sessionId: 'gone' })).removed, 1);
    assert.equal(fs.readFileSync(log, 'utf8'), `${row('other')}\n`);
  });

  test('no matching row writes nothing', async () => {
    write(log, `${row('other')}\n`);
    const { ino } = fs.statSync(log);
    assert.deepEqual(await mod.removeSessionExchanges({ cwd, sessionId: 'gone' }), { removed: 0, files: [] });
    assert.equal(fs.statSync(log).ino, ino);
  });

  test('missing files are nothing to remove and are not created', async () => {
    assert.deepEqual(await mod.removeSessionExchanges({ cwd, sessionId: 'gone' }), { removed: 0, files: [] });
    assert.equal(fs.existsSync(path.dirname(log)), false);
    assert.equal(fs.existsSync(oldStorePath()), false);
  });

  test('also removes the rows in the old store; dryRun answers the same and writes nothing', async () => {
    const content = `${row('gone')}\n${row('other')}\n`;
    write(log, content);
    write(oldStorePath(), `${row('gone')}\n${content}`);
    const inos = [log, oldStorePath()].map((f) => fs.statSync(f).ino);

    const dry = await mod.removeSessionExchanges({ cwd, sessionId: 'gone', dryRun: true });
    assert.equal(dry.removed, 3);
    assert.deepEqual([...dry.files].sort(), [log, oldStorePath()].sort());
    assert.equal(fs.readFileSync(log, 'utf8'), content);
    assert.deepEqual([log, oldStorePath()].map((f) => fs.statSync(f).ino), inos);

    assert.deepEqual(await mod.removeSessionExchanges({ cwd, sessionId: 'gone' }), dry);
    assert.equal(fs.readFileSync(log, 'utf8'), `${row('other')}\n`);
    assert.equal(fs.readFileSync(oldStorePath(), 'utf8'), `${row('other')}\n`);
  });

  test('a read error other than ENOENT rejects, for either file', async () => {
    const content = `${row('gone')}\n`;
    write(log, content);
    write(oldStorePath(), content);
    for (const bad of [log, oldStorePath()]) {
      fsp.readFile = async (p, ...rest) => {
        if (p === bad) throw Object.assign(new Error('denied'), { code: 'EACCES' });
        return realReadFile(p, ...rest);
      };
      await assert.rejects(mod.removeSessionExchanges({ cwd, sessionId: 'gone', dryRun: true }), /denied/);
      await assert.rejects(mod.removeSessionExchanges({ cwd, sessionId: 'gone' }), /denied/);
      assert.equal(fs.readFileSync(bad, 'utf8'), content);
      write(oldStorePath(), content);
    }
  });

  test('a write error rejects, leaves the file unchanged and does not block the queue', async () => {
    const content = `${row('gone')}\n`;
    write(log, content);
    fsp.rename = async () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); };
    await assert.rejects(mod.removeSessionExchanges({ cwd, sessionId: 'gone' }), /disk full/);
    assert.equal(fs.readFileSync(log, 'utf8'), content);
    fsp.rename = realRename;
    await mod.recordExchange({ sessionId: 'later', cwd, prompt: 'p', result: 'r' });
    assert.equal((await mod.removeSessionExchanges({ cwd, sessionId: 'gone' })).removed, 1);
    assert.equal(JSON.parse(fs.readFileSync(log, 'utf8')).sessionId, 'later');
  });

  test('a missing or empty sessionId is refused', async () => {
    const content = `{"ts":"t"}\n{"sessionId":""}\n{"sessionId":null}\n`;
    write(log, content);
    for (const sessionId of [undefined, null, '', '  ', 42]) {
      await assert.rejects(mod.removeSessionExchanges({ cwd, sessionId }), /sessionId/);
    }
    assert.equal(fs.readFileSync(log, 'utf8'), content);
  });

  test('a row recorded between the read and the rename is kept', async () => {
    write(log, `${row('gone')}\n${row('other')}\n`);
    let recording;
    fsp.readFile = async (p, ...rest) => {
      const data = await realReadFile(p, ...rest);
      if (p === log && !recording) {
        recording = mod.recordExchange({ sessionId: 'new', cwd, prompt: 'p', result: 'r' });
        // Give an unqueued append ample time to land before the rename.
        await Promise.race([recording, new Promise((r) => { setTimeout(r, 200); })]);
      }
      return data;
    };
    const res = await mod.removeSessionExchanges({ cwd, sessionId: 'gone' });
    assert.ok(recording, 'the append was forced into the removal');
    await recording;
    assert.equal(res.removed, 1);
    const ids = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l).sessionId);
    assert.deepEqual(ids, ['other', 'new']);
  });

  test('the rewrite asserts the single-writer law', async () => {
    const ops = require('../lib/opsOwnership.cjs');
    const realAssert = ops.assertOpsWrite;
    const content = `${row('gone')}\n`;
    write(log, content);
    const calls = [];
    ops.assertOpsWrite = (...args) => { calls.push(args); throw new Error('not the owner'); };
    try {
      delete require.cache[require.resolve('../exchanges.cjs')];
      const fresh = require('../exchanges.cjs');
      await assert.rejects(fresh.removeSessionExchanges({ cwd, sessionId: 'gone' }), /not the owner/);
    } finally {
      ops.assertOpsWrite = realAssert;
      delete require.cache[require.resolve('../exchanges.cjs')];
    }
    assert.deepEqual(calls, [[log, 'epics']]);
    assert.equal(fs.readFileSync(log, 'utf8'), content);
  });
});
