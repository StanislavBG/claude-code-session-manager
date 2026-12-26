'use strict';
import { test, expect } from 'vitest';
const { detectSandboxEnvironmentLimit } = require('../sandboxEnvironmentLimit.cjs');

test('claude-dir-write', () => {
  const r = detectSandboxEnvironmentLimit('SCHEDULER_VERDICT: FAIL sandbox blocks writes under .claude/settings.json');
  expect(r.kind).toBe('claude-dir-write');
  expect(r.evidence).toContain('.claude');
});
test('unix-socket both orders', () => {
  expect(detectSandboxEnvironmentLimit('PermissionError: [Errno 1] Operation not permitted on socket(AF_UNIX)').kind).toBe('unix-socket');
  expect(detectSandboxEnvironmentLimit('socket(AF_UNIX) failed: Operation not permitted').kind).toBe('unix-socket');
});
test('readonly-tmp both orders', () => {
  expect(detectSandboxEnvironmentLimit("OSError: [Errno 30] Read-only file system: '/tmp/x'").kind).toBe('readonly-tmp');
  expect(detectSandboxEnvironmentLimit('cannot write /tmp/foo: Read-only file system').kind).toBe('readonly-tmp');
});
test('negatives', () => {
  expect(detectSandboxEnvironmentLimit("Error: EACCES: permission denied, open '/app/data.json'")).toBeNull();
  expect(detectSandboxEnvironmentLimit('the sandbox is a nice feature')).toBeNull();
  expect(detectSandboxEnvironmentLimit('Read-only file system: /etc/hosts')).toBeNull();
  expect(detectSandboxEnvironmentLimit('')).toBeNull();
  expect(detectSandboxEnvironmentLimit(null)).toBeNull();
});

// ── sandboxLimitFromStreamJson ──
const { sandboxLimitFromStreamJson, environmentLimitStamp, ENVIRONMENT_LIMIT_MESSAGE } = require('../sandboxEnvironmentLimit.cjs');
const nodefs = require('node:fs');
const nodepath = require('node:path');
const j = (o) => JSON.stringify(o);
const bashUse = (id) => j({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: {} }] } });
const readUse = (id) => j({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Read', input: {} }] } });
const toolRes = (id, content, is_error = true) => j({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error, content }] } });

test('stream: PRD_AUTHORING sandbox section read via Read -> null', () => {
  const doc = nodefs.readFileSync(nodepath.join(__dirname, '../../../templates/PRD_AUTHORING.md'), 'utf8');
  const i = doc.indexOf('Job sandbox limits');
  expect(i).toBeGreaterThan(-1);
  const section = doc.slice(i, i + 3000);
  const log = [readUse('r1'), toolRes('r1', section, false)].join('\n');
  expect(sandboxLimitFromStreamJson(log)).toBeNull();
});
test('stream: Bash error tool_result -> unix-socket', () => {
  const log = [bashUse('b1'), toolRes('b1', [{ type: 'text', text: 'Traceback\nPermissionError: [Errno 1] Operation not permitted on socket(AF_UNIX)\n' }])].join('\n');
  expect(sandboxLimitFromStreamJson(log).kind).toBe('unix-socket');
});
test('stream: final result FAIL reason -> claude-dir-write', () => {
  const log = ['not json', j({ type: 'result', result: 'done\nSCHEDULER_VERDICT: FAIL sandbox blocks writes under .claude/skills, so the git mv could not run' })].join('\n');
  expect(sandboxLimitFromStreamJson(log).kind).toBe('claude-dir-write');
});
test('stream: assistant text quoting the strings -> null', () => {
  const log = j({ type: 'assistant', message: { content: [{ type: 'text', text: 'sandbox blocks writes under .claude/skills\nOperation not permitted socket(AF_UNIX)' }] } });
  expect(sandboxLimitFromStreamJson(log)).toBeNull();
});
test('environmentLimitStamp', () => {
  const lim = { kind: 'unix-socket', evidence: 'x' };
  expect(environmentLimitStamp(lim, 'failed')).toEqual({ environmentLimit: lim, error: ENVIRONMENT_LIMIT_MESSAGE });
  expect(environmentLimitStamp(lim, 'completed').environmentLimit).toBeNull();
  expect(environmentLimitStamp(null, 'failed').environmentLimit).toBeNull();
});

test('stream: successful Bash cat of the sandbox section -> null; is_error + AF_UNIX -> unix-socket', () => {
  const doc = nodefs.readFileSync(nodepath.join(__dirname, '../../../templates/PRD_AUTHORING.md'), 'utf8');
  const section = doc.slice(doc.indexOf('Job sandbox limits'), doc.indexOf('Job sandbox limits') + 3000);
  expect(sandboxLimitFromStreamJson([bashUse('b1'), toolRes('b1', section, false)].join('\n'))).toBeNull();
  const absent = j({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b1', content: section }] } });
  expect(sandboxLimitFromStreamJson([bashUse('b1'), absent].join('\n'))).toBeNull();
  const err = section.split('\n').find((l) => l.includes('AF_UNIX')) + '\nPermissionError: [Errno 1] Operation not permitted on socket(AF_UNIX)\n';
  expect(sandboxLimitFromStreamJson([bashUse('b1'), toolRes('b1', err, true)].join('\n')).kind).toBe('unix-socket');
});
test('stream: structured_output FAIL failReason -> claude-dir-write', () => {
  const so = { schedulerVerdict: 'FAIL', failReason: 'sandbox blocks writes under .claude/skills' };
  for (const key of ['structured_output', 'structuredOutput']) {
    const log = j({ type: 'result', result: '{}', [key]: so });
    expect(sandboxLimitFromStreamJson(log).kind).toBe('claude-dir-write');
  }
});
test('claude-dir-write raw refusal', () => {
  const log = [bashUse('b1'), toolRes('b1', "mv: cannot move 'a' to '.claude/skills/b': Operation not permitted")].join('\n');
  expect(sandboxLimitFromStreamJson(log).kind).toBe('claude-dir-write');
  expect(sandboxLimitFromStreamJson([bashUse('b1'), toolRes('b1', 'Bash writes under .claude/ are refused')].join('\n'))).toBeNull();
  expect(sandboxLimitFromStreamJson([bashUse('b1'), toolRes('b1', 'cat: x: Permission denied')].join('\n'))).toBeNull();
});

// ── multi-line tracebacks (traceback-block scan) ──
// Fixtures: verbatim stdout/stderr of `python3 -I <script>` (CPython 3.12.3) run inside a job sandbox.
const TB_SOCKET = `Traceback (most recent call last):
  File "/tmp/smj-kFldD2/claude-1000/a.py", line 2, in <module>
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
  File "/usr/lib/python3.12/socket.py", line 233, in __init__
    _socket.socket.__init__(self, family, type, proto, fileno)
PermissionError: [Errno 1] Operation not permitted
`;
// Script: socket(AF_UNIX) then s.bind('x.sock'); the sandbox refuses at socket() so bind() is never reached,
// and the real traceback is the one below (line 2, the socket() call).
const TB_BIND = `Traceback (most recent call last):
  File "/tmp/smj-kFldD2/claude-1000/b.py", line 2, in <module>
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
  File "/usr/lib/python3.12/socket.py", line 233, in __init__
    _socket.socket.__init__(self, family, type, proto, fileno)
PermissionError: [Errno 1] Operation not permitted
`;
const TB_TMP = `Traceback (most recent call last):
  File "/tmp/smj-kFldD2/claude-1000/c.py", line 1, in <module>
    open('/tmp/x_sm4727','w')
OSError: [Errno 30] Read-only file system: '/tmp/x_sm4727'
`;
const TB_EPERM = `Traceback (most recent call last):
  File "/tmp/smj-kFldD2/claude-1000/d.py", line 2, in <module>
    os.setgroups([0])
PermissionError: [Errno 1] Operation not permitted
`;
const stream = (body, is_error = true) => [bashUse('b1'), toolRes('b1', body, is_error)].join('\n');
test('stream: verbatim socket(AF_UNIX) and bind() tracebacks -> unix-socket', () => {
  expect(sandboxLimitFromStreamJson(stream(TB_SOCKET)).kind).toBe('unix-socket');
  expect(sandboxLimitFromStreamJson(stream(TB_BIND)).kind).toBe('unix-socket');
});
test('stream: verbatim open(/tmp) Errno 30 traceback -> readonly-tmp', () => {
  expect(sandboxLimitFromStreamJson(stream(TB_TMP)).kind).toBe('readonly-tmp');
});
test('stream: Operation not permitted without AF_UNIX in block -> null; earlier separate block does not count', () => {
  expect(sandboxLimitFromStreamJson(stream(TB_EPERM))).toBeNull();
  const earlier = 'x = socket.AF_UNIX\n' + TB_EPERM;
  expect(sandboxLimitFromStreamJson(stream(earlier))).toBeNull();
  const sepBlocks = TB_SOCKET.replace('PermissionError: [Errno 1] Operation not permitted', 'ValueError: nope') + TB_EPERM;
  expect(sandboxLimitFromStreamJson(stream(sepBlocks))).toBeNull();
});
test('stream: FAIL-reason path is plain per-line (no block scan)', () => {
  const reason = 'SCHEDULER_VERDICT: FAIL socket.AF_UNIX\nPermissionError: [Errno 1] Operation not permitted';
  expect(sandboxLimitFromStreamJson(j({ type: 'result', result: reason }))).toBeNull();
  expect(sandboxLimitFromStreamJson(j({ type: 'result', result: 'SCHEDULER_VERDICT: FAIL Operation not permitted on socket(AF_UNIX)' })).kind).toBe('unix-socket');
});
test('stream: AF_UNIX and errno >3 lines apart -> null; success and Read -> null', () => {
  const far = 'socket.AF_UNIX\na\nb\nc\nPermissionError: [Errno 1] Operation not permitted\n';
  expect(sandboxLimitFromStreamJson([bashUse('b1'), toolRes('b1', far)].join('\n'))).toBeNull();
  const adj = 'socket.AF_UNIX\nPermissionError: [Errno 1] Operation not permitted\n';
  expect(sandboxLimitFromStreamJson([bashUse('b1'), toolRes('b1', adj, false)].join('\n'))).toBeNull();
  expect(sandboxLimitFromStreamJson([readUse('r1'), toolRes('r1', adj)].join('\n'))).toBeNull();
});
test('stream: AF_UNIX traceback ending in ValueError, then plain rm EPERM -> null', () => {
  const body = TB_SOCKET.replace('PermissionError: [Errno 1] Operation not permitted', 'ValueError: nope')
    + "rm: cannot remove y: Operation not permitted\n";
  expect(sandboxLimitFromStreamJson(stream(body))).toBeNull();
});
test('stream: chained tracebacks still classify (new header opens fresh block)', () => {
  const chained = TB_SOCKET.replace('PermissionError: [Errno 1] Operation not permitted', 'KeyError: 1')
    + '\nDuring handling of the above exception, another exception occurred:\n\n' + TB_SOCKET;
  expect(sandboxLimitFromStreamJson(stream(chained)).kind).toBe('unix-socket');
});

const CLAUDE_LINES = [
  "OSError: [Errno 30] Read-only file system: '.claude/agents/page-overview.md'",
  "touch: cannot touch '.claude/agents/x': Read-only file system",
  'SCHEDULER_VERDICT: FAIL ac-2 not done: .claude/agents is a read-only filesystem in this sandbox, so page-overview.md could not be written',
];
test('claude-dir-write: read-only lines for .claude/agents', () => {
  for (const l of CLAUDE_LINES) expect(detectSandboxEnvironmentLimit(l)?.kind).toBe('claude-dir-write');
  expect(detectSandboxEnvironmentLimit('Read-only file system: /etc/hosts')).toBeNull();
});
test('stream: python traceback Errno 30 on .claude/agents -> claude-dir-write', () => {
  const tb = 'Traceback (most recent call last):\n  File "x.py", line 1, in <module>\n    open(p, "w")\nOSError: [Errno 30] Read-only file system: \'.claude/agents/x.md\'\n';
  expect(sandboxLimitFromStreamJson(stream(tb)).kind).toBe('claude-dir-write');
});

test('claude-dir-write: benign line naming .claude then sandbox is not a limit', () => {
  expect(detectSandboxEnvironmentLimit('reading .claude/agents for the sandbox profile')).toBeNull();
  expect(detectSandboxEnvironmentLimit('sandbox profile lists .claude and more')).toBeNull();
  expect(detectSandboxEnvironmentLimit('sandbox: write to .claude/skills denied')?.kind).toBe('claude-dir-write');
});

test('claude-dir-write: error word before sandbox and .claude/', () => {
  expect(detectSandboxEnvironmentLimit('EPERM: operation refused by sandbox, path .claude/skills/x')?.kind).toBe('claude-dir-write');
});
test('claude-dir-write: error word after the path', () => {
  expect(detectSandboxEnvironmentLimit('sandbox policy for .claude/hooks/a.sh: write denied')?.kind).toBe('claude-dir-write');
});
test('claude-dir-write: plain "block" does not match', () => {
  expect(detectSandboxEnvironmentLimit('sandbox config block lists .claude/skills')).toBeNull();
});

const ROOTS = ['/home/u/wt', '/tmp/x'];
const KILN = "OSError: [Errno 30] Read-only file system: '/home/u/Self/finance/business/ideas/data/.kiln.lock'";
test('outside-write-roots: EROFS outside every root', () => {
  const r = sandboxLimitFromStreamJson(stream(KILN), { writeRoots: ROOTS });
  expect(r.kind).toBe('outside-write-roots');
  expect(r.evidence).toContain('.kiln.lock');
});
test('outside-write-roots: inside a root is a miss', () => {
  expect(sandboxLimitFromStreamJson(stream("OSError: [Errno 30] Read-only file system: '/home/u/wt/data/x'"), { writeRoots: ROOTS })).toBeNull();
  expect(sandboxLimitFromStreamJson(stream("OSError: [Errno 30] Read-only file system: '/home/u/wt'"), { writeRoots: ROOTS })).toBeNull();
});
test('outside-write-roots: no roots is a miss', () => {
  expect(sandboxLimitFromStreamJson(stream(KILN))).toBeNull();
  expect(sandboxLimitFromStreamJson(stream(KILN), { writeRoots: [] })).toBeNull();
});
test('outside-write-roots: path-prefix trap', () => {
  expect(sandboxLimitFromStreamJson(stream("OSError: [Errno 30] Read-only file system: '/home/u/wt2/x'"), { writeRoots: ROOTS })?.kind).toBe('outside-write-roots');
});
test('outside-write-roots: traceback block form', () => {
  const tb = `Traceback (most recent call last):\n  File "k.py", line 3, in <module>\n    open(p, "w")\n${KILN}\n`;
  expect(sandboxLimitFromStreamJson(stream(tb), { writeRoots: ROOTS })?.kind).toBe('outside-write-roots');
});
const COREUTILS = (p) => [
  `touch: cannot touch '${p}': Read-only file system`,
  `mkdir: cannot create directory '${p}': Read-only file system`,
  `bash: ${p}: Read-only file system`,
];
test('outside-write-roots: coreutils/bash forms outside roots', () => {
  for (const line of COREUTILS('/home/u/Self/data/x')) {
    expect(sandboxLimitFromStreamJson(stream(line), { writeRoots: ROOTS })?.kind).toBe('outside-write-roots');
  }
});
test('outside-write-roots: coreutils/bash forms inside roots are a miss', () => {
  for (const line of COREUTILS('/home/u/wt/data/x')) {
    expect(sandboxLimitFromStreamJson(stream(line), { writeRoots: ROOTS })).toBeNull();
  }
});

// --- network-allowlist / credential-denied (Self 1865) ---
{
  const m = require('../sandboxEnvironmentLimit.cjs');
  const { selectAutoFixTargets } = require('../../../scheduler/reviewLadder.cjs');
  const NET = '<sandbox_violations>\ndeny network-outbound stanislavbg.github.io:443 (host is not on the allow list)\n</sandbox_violations>';
  const GH = 'vis: To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token.';
  const log = (body, isErr, tool = 'Bash') => [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: tool, id: 't1' }] } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: isErr, content: body }] } }),
  ].join('\n');
  for (const isErr of [false, true]) {
    test(`network-allowlist is_error=${isErr}`, () => {
      const r = m.sandboxLimitFromStreamJson(log('curl output\n' + NET, isErr));
      expect(r.kind).toBe('network-allowlist');
      expect(r.evidence).toBe('deny network-outbound stanislavbg.github.io:443 (host is not on the allow list)');
    });
    test(`credential-denied is_error=${isErr}`, () => {
      expect(m.sandboxLimitFromStreamJson(log(GH, isErr)).kind).toBe('credential-denied');
      expect(m.sandboxLimitFromStreamJson(log(GH.replace(':  gh', ': gh'), isErr)).kind).toBe('credential-denied');
    });
  }
  test('new kinds negatives', () => {
    expect(m.sandboxLimitFromStreamJson(log('deny network-outbound x.io:443 (host is not on the allow list)', false))).toBeNull();
    expect(m.sandboxLimitFromStreamJson(log('To get started with GitHub CLI, please run:  gh auth login', false))).toBeNull();
    expect(m.sandboxLimitFromStreamJson(log(NET, false, 'Read'))).toBeNull();
    expect(m.environmentLimitStamp({ kind: 'network-allowlist', evidence: 'e' }, 'completed').environmentLimit).toBeNull();
  });
  test('environmentLimitMessage', () => {
    expect(m.environmentLimitMessage('network-allowlist', 'x')).toMatch(/allow-list.*http criterion.*\.claude\/environments/s);
    expect(m.environmentLimitMessage('credential-denied', 'x')).toMatch(/gh credentials.*gh criterion/s);
    expect(m.environmentLimitMessage('unix-socket', 'x')).toBe(m.ENVIRONMENT_LIMIT_MESSAGE);
  });
  test('1865 end-to-end: stamped row skipped by auto-fix', () => {
    const limit = m.sandboxLimitFromStreamJson(log(NET + '\n' + GH, false));
    const stamp = m.environmentLimitStamp(limit, 'failed');
    expect(stamp.error).toBe(m.environmentLimitMessage('network-allowlist', limit.evidence));
    const row = { slug: '1865-x', status: 'needs_review', runId: 'r', verifierVerdict: 'transcript_errors', cwd: '/x', ...stamp };
    expect(selectAutoFixTargets([row], { fixSlugExists: () => false })).toEqual([]);
  });
}

// --- the refused host named in the FAIL reason, looked up in the whole log ---
{
  const { mkdtempSync, writeFileSync, rmSync } = nodefs;
  const m = require('../sandboxEnvironmentLimit.cjs');
  const denyLine = (host) => `deny network-outbound ${host}:443 (host is not on the allow list)`;
  const block = (...hosts) => `curl: (56) CONNECT tunnel failed\n<sandbox_violations>\n${hosts.map(denyLine).join('\n')}\n</sandbox_violations>`;
  const result = (text, extra = {}) => j({ type: 'result', subtype: 'success', result: text, ...extra });
  const fail = (reason) => result(`Report.\nSCHEDULER_VERDICT: FAIL ${reason}`);
  const filler = Array.from({ length: 60 }, (_, i) => j({ type: 'assistant', message: { content: [{ type: 'text', text: `step ${i} ${'x'.repeat(500)}` }] } }));
  const denied = (...hosts) => [bashUse('b1'), toolRes('b1', block(...hosts), false)];
  const lines = (...parts) => parts.flat().join('\n') + '\n';
  const hit = (host) => ({ kind: 'network-allowlist', evidence: denyLine(host) });

  test('deniedHostInFailReason: the named host is found far above the end', () => {
    const text = lines(denied('other.io', 'x.org'), filler, fail('ac-2: X.org is not reachable from the sandbox'));
    expect(m.deniedHostInFailReason(text)).toEqual(hit('x.org'));
  });
  test('deniedHostInFailReason: array content, sentence end, port and URL forms', () => {
    const arr = [bashUse('b1'), toolRes('b1', [{ type: 'text', text: block('x.org') }])];
    for (const reason of ['cannot reach x.org.', 'x.org:443 refused', 'https://x.org/a refused', '(x.org) refused', 'no x.org']) {
      expect(m.deniedHostInFailReason(lines(arr, fail(reason)))).toEqual(hit('x.org'));
    }
  });
  test('deniedHostInFailReason: null when the host is only part of a longer name', () => {
    for (const name of ['max.org', 'x.org.example.com', 'a.x.org', 'my-x.org', 'x.org-mirror', 'xzorg']) {
      expect(m.deniedHostInFailReason(lines(denied('x.org'), fail(`${name} is down`)))).toBeNull();
    }
  });
  test('deniedHostInFailReason: null when no refused host is named or the run did not FAIL', () => {
    expect(m.deniedHostInFailReason(lines(denied('x.org'), fail('the unit tests are red')))).toBeNull();
    expect(m.deniedHostInFailReason(lines(denied('x.org'), result('x.org was refused, worked around\nSCHEDULER_VERDICT: PASS')))).toBeNull();
    expect(m.deniedHostInFailReason(lines(denied('x.org')))).toBeNull();
    const passed = result('SCHEDULER_VERDICT: FAIL x.org', { structured_output: { schedulerVerdict: 'PASS' } });
    expect(m.deniedHostInFailReason(lines(denied('x.org'), passed))).toBeNull();
    // The last result event is the run's own final say.
    expect(m.deniedHostInFailReason(lines(denied('x.org'), fail('x.org refused'), result('SCHEDULER_VERDICT: PASS')))).toBeNull();
    expect(m.deniedHostInFailReason('')).toBeNull();
    expect(m.deniedHostInFailReason(null)).toBeNull();
  });
  test('deniedHostInFailReason: a deny line in a Read result, in assistant text or outside a block does not count', () => {
    const end = fail('x.org refused');
    const quoted = j({ type: 'assistant', message: { content: [{ type: 'text', text: block('x.org') }] } });
    expect(m.deniedHostInFailReason(lines(readUse('r1'), toolRes('r1', block('x.org'), false), end))).toBeNull();
    expect(m.deniedHostInFailReason(lines(quoted, end))).toBeNull();
    expect(m.deniedHostInFailReason(lines(bashUse('b1'), toolRes('b1', denyLine('x.org'), false), end))).toBeNull();
  });
  test('deniedHostInFailReason: damaged lines are skipped', () => {
    const bad = ['{"type":"result","resu', '{"name":"Bash"', 'deny network-outbound x', 'null "type":"result"', j({ type: 'user', message: { content: [null, 'deny network-outbound '] } })];
    expect(m.deniedHostInFailReason(lines(bad, denied('x.org'), bad, fail('x.org refused'), bad))).toEqual(hit('x.org'));
  });

  const withLog = (text, fn) => {
    const dir = mkdtempSync(nodepath.join(require('node:os').tmpdir(), 'sm-limit-log-'));
    try {
      const file = nodepath.join(dir, 'run.log');
      writeFileSync(file, text);
      return fn(file);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  const claudeDirFail = [bashUse('b2'), toolRes('b2', "touch: cannot touch '.claude/agents/x': Read-only file system")];

  test('sandboxLimitFromLog: a log over 16 KB with the deny line near its start; the named host wins', () => {
    const text = lines(denied('x.org'), filler, claudeDirFail, fail('x.org refused'));
    expect(Buffer.byteLength(text)).toBeGreaterThan(2 * 16384);
    expect(m.sandboxLimitFromStreamJson(text.slice(-16384)).kind).toBe('claude-dir-write');
    expect(withLog(text, (f) => m.sandboxLimitFromLog(f))).toEqual(hit('x.org'));
  });
  test('sandboxLimitFromLog: a FAIL that stands only in structured_output', () => {
    const end = result('{}', { structured_output: { schedulerVerdict: 'FAIL', failReason: 'x.org is refused' } });
    expect(end).not.toContain('SCHEDULER_VERDICT');
    expect(withLog(lines(denied('x.org'), filler, end), (f) => m.sandboxLimitFromLog(f, {}))).toEqual(hit('x.org'));
  });
  test('sandboxLimitFromLog: otherwise the answer is the one of the 16 KB tail', () => {
    const early = lines(denied('x.org'), filler, fail('the unit tests are red'));
    expect(withLog(early, (f) => m.sandboxLimitFromLog(f))).toBeNull();
    const late = lines(filler, denied('x.org'), fail('the unit tests are red'));
    expect(withLog(late, (f) => m.sandboxLimitFromLog(f))).toEqual(hit('x.org'));
    const roots = lines(filler, bashUse('b1'), toolRes('b1', KILN), fail('lock'));
    expect(withLog(roots, (f) => m.sandboxLimitFromLog(f, { writeRoots: ROOTS })).kind).toBe('outside-write-roots');
    expect(withLog(roots, (f) => m.sandboxLimitFromLog(f))).toBeNull();
  });
  test('sandboxLimitFromLog: reads the whole log only when the tail shows a FAIL', () => {
    const fs = require('node:fs');
    const sizes = (text) => withLog(text, (f) => {
      const real = fs.readSync;
      const seen = [];
      fs.readSync = (...a) => { seen.push(a[3]); return real(...a); };
      try { m.sandboxLimitFromLog(f); } finally { fs.readSync = real; }
      return seen;
    });
    const passed = lines(denied('x.org'), filler, result('SCHEDULER_VERDICT: PASS'));
    const failed = lines(denied('x.org'), filler, fail('x.org'));
    expect(sizes(passed)).toEqual([16384]);
    expect(sizes(failed)).toEqual([16384, Buffer.byteLength(failed)]);
  });
  test('sandboxLimitFromLog: a missing or unreadable log gives null', () => {
    expect(m.sandboxLimitFromLog('/nonexistent/run.log')).toBeNull();
    expect(m.sandboxLimitFromLog(__dirname)).toBeNull();
    expect(m.sandboxLimitFromLog(undefined)).toBeNull();
  });
  test('environmentLimitMessage: network-allowlist names the session chat first', () => {
    expect(m.environmentLimitMessage('network-allowlist', 'x')).toMatch(/run that step from the session's chat.*http criterion.*\.claude\/environments/s);
  });
}
