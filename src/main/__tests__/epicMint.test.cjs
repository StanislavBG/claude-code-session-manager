/**
 * epicMint.test.cjs — unit tests for ensureEpic's two behaviors: JOIN (every
 * automated caller, by explicit epicId) and MINT (the New Epic UI alone, via
 * mintAuthority — epicMint.cjs's SINGLE-CREATOR LAW), including a New Epic
 * mint that adopts an existing CLI session (restoreSessionId).
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/epicMint.test.cjs
 */

'use strict';

import { test, expect, afterEach } from 'vitest';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  ensureEpic,
  removeEpic,
  readActiveIndex,
  MINT_AUTHORITY_NEW_EPIC_UI,
  MINT_AUTHORITY_CROSS_PROJECT_FEEDBACK,
  personaFileExists,
} = require('../lib/epic/epicMint.cjs');
const { encodeCwd } = require('../lib/util/encodeCwd.cjs');

const tmpDirs = [];
afterEach(async () => {
  while (tmpDirs.length) {
    const d = tmpDirs.pop();
    await fsp.rm(d, { recursive: true, force: true });
  }
});

async function mkCwd() {
  const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), 'sm-epicmint-cwd-'));
  tmpDirs.push(cwd);
  return cwd;
}

/** The New Epic UI's call shape — the only caller allowed to mint. */
function mint(cwd, opts = {}, deps = {}) {
  return ensureEpic(cwd, { mintAuthority: MINT_AUTHORITY_NEW_EPIC_UI, ...opts }, deps);
}

function writeIndex(cwd, index) {
  fs.writeFileSync(
    path.join(cwd, 'session-manager-operations', 'prompt-sessions', 'active-index.json'),
    JSON.stringify(index, null, 2),
  );
}

function readAuditRecordsForCwd(auditLog, cwd) {
  if (!fs.existsSync(auditLog.auditLogPath())) return [];
  return fs.readFileSync(auditLog.auditLogPath(), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter((record) => record && record.cwd === cwd);
}

test('ensureEpic persists developLoop only when exactly false', async () => {
  const cwd = await mkCwd();
  const off = await mint(cwd, { goalText: 'loop off', developLoop: false });
  const on = await mint(cwd, { goalText: 'loop on', developLoop: true });
  const none = await mint(cwd, { goalText: 'loop omitted' });
  const sessions = readActiveIndex(cwd).sessions;
  expect(sessions[off.epicId].developLoop).toBe(false);
  expect('developLoop' in sessions[on.epicId]).toBe(false);
  expect('developLoop' in sessions[none.epicId]).toBe(false);
});

// ─── SINGLE-CREATOR LAW ──────────────────────────────────────────────────────

test('ensureEpic refuses to mint without mintAuthority, and appends an epic_mint_refused audit event', async () => {
  const cwd = await mkCwd();
  const auditLog = require('../lib/telemetry/auditLog.cjs');

  await expect(ensureEpic(cwd, { goalText: 'agent wants work done' }))
    .rejects.toThrow(/no open Epic to join/);

  expect(Object.keys(readActiveIndex(cwd).sessions)).toHaveLength(0);
  const records = readAuditRecordsForCwd(auditLog, cwd);
  expect(records).toHaveLength(1);
  expect(records[0].kind).toBe('epic_mint_refused');
});

test('ensureEpic refuses to mint when mintAuthority is a wrong/guessed value', async () => {
  const cwd = await mkCwd();

  await expect(ensureEpic(cwd, { goalText: 'sneaky', mintAuthority: 'agent' }))
    .rejects.toThrow(/no open Epic to join/);

  expect(Object.keys(readActiveIndex(cwd).sessions)).toHaveLength(0);
});

test('ensureEpic mints when the New Epic UI presents mintAuthority', async () => {
  const cwd = await mkCwd();

  const minted = await mint(cwd, { goalText: 'human-created epic' });

  expect(minted.created).toBe(true);
  const index = readActiveIndex(cwd);
  expect(index.sessions[minted.epicId].status).toBe('proposed');
  expect(index.events[minted.epicId]).toHaveLength(1);
});

test('a mint never joins a near-identical open Epic — the human asked for a new one', async () => {
  const cwd = await mkCwd();

  const first = await mint(cwd, { goalText: 'Fix the login button color' });
  const second = await mint(cwd, { goalText: 'Fix login button colour issue' });

  expect(second.created).toBe(true);
  expect(second.epicId).not.toBe(first.epicId);
  expect(Object.keys(readActiveIndex(cwd).sessions)).toHaveLength(2);
});

// ─── JOIN ────────────────────────────────────────────────────────────────────

test('ensureEpic joins the existing Epic when explicit epicId equals its promptSessionId', async () => {
  const cwd = await mkCwd();

  const first = await mint(cwd, { goalText: 'initial epic goal' });
  const second = await ensureEpic(cwd, { goalText: 'a different PRD title', epicId: first.epicId });

  expect(second.created).toBe(false);
  expect(second.epicId).toBe(first.epicId);
  expect(second.prdDir).toBe(first.prdDir);
  expect(Object.keys(readActiveIndex(cwd).sessions)).toHaveLength(1);
});

test('ensureEpic joins an already-active Epic via explicit epicId', async () => {
  const cwd = await mkCwd();
  const first = await mint(cwd, { goalText: 'already running epic' });
  const index = readActiveIndex(cwd);
  index.sessions[first.epicId].status = 'active';
  writeIndex(cwd, index);

  const second = await ensureEpic(cwd, { goalText: 'unrelated text', epicId: first.epicId });

  expect(second.created).toBe(false);
  expect(second.epicId).toBe(first.epicId);
});

test('ensureEpic refuses to join a completed Epic and does NOT mint a replacement', async () => {
  const cwd = await mkCwd();
  const first = await mint(cwd, { goalText: 'completed epic' });
  const index = readActiveIndex(cwd);
  index.sessions[first.epicId].status = 'completed';
  writeIndex(cwd, index);
  const auditLog = require('../lib/telemetry/auditLog.cjs');

  await expect(ensureEpic(cwd, { goalText: 'follow-up work', epicId: first.epicId }))
    .rejects.toThrow(/no open Epic to join/);

  expect(Object.keys(readActiveIndex(cwd).sessions)).toHaveLength(1);
  const refusal = readAuditRecordsForCwd(auditLog, cwd).find((r) => r.kind === 'epic_mint_refused');
  expect(refusal).toBeDefined();
});

test('ensureEpic refuses an unknown explicit epicId rather than minting a sibling', async () => {
  const cwd = await mkCwd();

  await expect(ensureEpic(cwd, { goalText: 'do the thing', epicId: 'ticket-abc123' }))
    .rejects.toThrow(/no open Epic to join/);

  expect(Object.keys(readActiveIndex(cwd).sessions)).toHaveLength(0);
});

// A plain object's bracket lookup with a prototype-chain key like
// "__proto__"/"constructor" returns a truthy Object.prototype member even
// when no such Epic was ever written — without an own-property check, this
// would make the join gate falsely report a match.
for (const pollutedKey of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
  test(`ensureEpic refuses to "join" the prototype-chain key "${pollutedKey}"`, async () => {
    const cwd = await mkCwd();

    await expect(ensureEpic(cwd, { epicId: pollutedKey })).rejects.toThrow(/no open Epic to join/);

    expect(Object.keys(readActiveIndex(cwd).sessions)).toHaveLength(0);
  });
}

// ─── removeEpic ──────────────────────────────────────────────────────────────

test('removeEpic deletes a minted Epic from both sessions and events maps', async () => {
  const cwd = await mkCwd();
  const minted = await mint(cwd, { goalText: 'to be rolled back' });

  const removed = await removeEpic(cwd, minted.epicId);

  expect(removed).toBe(true);
  const index = readActiveIndex(cwd);
  expect(index.sessions[minted.epicId]).toBeUndefined();
  expect(index.events[minted.epicId]).toBeUndefined();
});

test('removeEpic is a no-op (returns false) for an unknown epicId', async () => {
  const cwd = await mkCwd();
  await mint(cwd, { goalText: 'unrelated epic' });

  expect(await removeEpic(cwd, 'nonexistent-epic-id')).toBe(false);
  expect(Object.keys(readActiveIndex(cwd).sessions)).toHaveLength(1);
});

test('removeEpic refuses to report success for the prototype-chain key "__proto__"', async () => {
  const cwd = await mkCwd();
  expect(await removeEpic(cwd, '__proto__')).toBe(false);
});

// ─── written record ──────────────────────────────────────────────────────────

test('ensureEpic persists the passed source onto the written active-index.json session record', async () => {
  const cwd = await mkCwd();
  const source = { producer: 'new-epic-ui' };

  const minted = await mint(cwd, { goalText: 'epic with source', source });

  expect(readActiveIndex(cwd).sessions[minted.epicId].source).toEqual(source);
});

test('ensureEpic omits source from the written record when not passed', async () => {
  const cwd = await mkCwd();

  const minted = await mint(cwd, { goalText: 'sourceless epic' });

  expect('source' in readActiveIndex(cwd).sessions[minted.epicId]).toBe(false);
});

test('ensureEpic mints successfully for a real-world call shape carrying tag, openingPrompt, and source', async () => {
  const cwd = await mkCwd();

  const minted = await mint(cwd, {
    goalText: 'Fix the merge validation',
    tag: 'bug',
    openingPrompt: 'full opening prompt text',
    source: { producer: 'new-epic-ui' },
  });

  const session = readActiveIndex(cwd).sessions[minted.epicId];
  expect(session.tag).toBe('bug');
  expect(session.openingPrompt).toBe('full opening prompt text');
  expect(session.source).toEqual({ producer: 'new-epic-ui' });
});

// ─── BORN-PROPOSED LAW ───────────────────────────────────────────────────────

test('ensureEpic mints with status "proposed" by default', async () => {
  const cwd = await mkCwd();

  const minted = await mint(cwd, { goalText: 'default status epic' });

  expect(readActiveIndex(cwd).sessions[minted.epicId].status).toBe('proposed');
});

test('ensureEpic throws when a mint is requested with status "active", and appends an audit event', async () => {
  const cwd = await mkCwd();
  const auditLog = require('../lib/telemetry/auditLog.cjs');

  await expect(mint(cwd, { goalText: 'should never mint active', status: 'active' }))
    .rejects.toThrow(/born 'proposed'/);

  expect(Object.keys(readActiveIndex(cwd).sessions)).toHaveLength(0);
  const records = readAuditRecordsForCwd(auditLog, cwd);
  expect(records).toHaveLength(1);
  expect(records[0].kind).toBe('epic_mint_refused');
  expect(records[0].status).toBe('active');
});

test('ensureEpic refuses the mint and appends an epic_mint_refused audit event when the constructed session object fails schema validation', async () => {
  const cwd = await mkCwd();
  const auditLog = require('../lib/telemetry/auditLog.cjs');
  const schema = require('../lib/promptSessionSchema.cjs');

  // The real construction in ensureEpic is hardcoded and always produces a
  // valid PromptSession, so to exercise the fail-closed wiring we simulate
  // a corrupted construction by monkeypatching the schema module's exported
  // validator in place — epicMint.cjs reads `schema.assertValidPromptSession`
  // off the same exports object at call time (property lookup, not a
  // destructured copy), so mutating it here is visible to ensureEpic.
  const original = schema.assertValidPromptSession;
  schema.assertValidPromptSession = () => {
    throw new Error('assertValidPromptSession: invalid PromptSession shape — forced test failure');
  };
  try {
    await expect(mint(cwd, { goalText: 'should be refused by schema validation' }))
      .rejects.toThrow(/forced test failure/);
  } finally {
    schema.assertValidPromptSession = original;
  }

  expect(Object.keys(readActiveIndex(cwd).sessions)).toHaveLength(0);
  const records = readAuditRecordsForCwd(auditLog, cwd);
  expect(records).toHaveLength(1);
  expect(records[0].kind).toBe('epic_mint_refused');
  expect(records[0].reason).toMatch(/forced test failure/);
});

// ─── AGENTTYPE → PERSONA FK (write-time existence check) ────────────────────
// "throw on write, report on read" — a mint whose agentType names a persona
// that doesn't resolve is refused outright; a persona that goes dangling
// LATER (renamed/deleted after the Epic was minted) is legitimate history,
// left to agentModelResolve.cjs's readPersonaModel (stays
// permissive) and the ops-hygiene sweep to report.

test('minting with an unknown agentType throws and names the two paths checked', async () => {
  const cwd = await mkCwd();

  await expect(mint(cwd, { goalText: 'bad persona ref', agentType: 'no-such-persona' }))
    .rejects.toThrow(/no-such-persona/);
  await expect(mint(cwd, { goalText: 'bad persona ref', agentType: 'no-such-persona' }))
    .rejects.toThrow(new RegExp(path.join(cwd, '.claude', 'agents', 'no-such-persona.md').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  expect(Object.keys(readActiveIndex(cwd).sessions)).toHaveLength(0);
});

test('minting with a valid (globally-resolvable) agentType succeeds via an injected personaExists dep', async () => {
  const cwd = await mkCwd();

  const minted = await mint(cwd, {
    goalText: 'good persona ref',
    agentType: 'architect',
  }, {
    personaExists: () => true,
    // The mint also pins an AgentSnapshot; feed it the same "globally-resolvable" persona.
    snapshotDeps: { getPersonaBody: async () => ({ path: '/global/architect.md', fm: { name: 'architect', model: 'opus' }, body: 'Architect body' }) },
  });

  expect(minted.created).toBe(true);
  expect(readActiveIndex(cwd).sessions[minted.epicId].agentType).toBe('architect');
  expect(readActiveIndex(cwd).sessions[minted.epicId].agentSnapshotId).toMatch(/^[0-9a-f]{64}$/);
});

test('minting with a project-only agent succeeds', async () => {
  const cwd = await mkCwd();
  const overlayDir = path.join(cwd, '.claude', 'agents');
  fs.mkdirSync(overlayDir, { recursive: true });
  fs.writeFileSync(path.join(overlayDir, 'overlay-only.md'), '---\nname: overlay-only\nmodel: sonnet\n---\nbody\n');
  // Opened as a TAB in the app — makes the project-only agent readable to the snapshot's persona read.
  require('../config.cjs').addAllowedRoot(cwd);

  const minted = await mint(cwd, { goalText: 'overlay persona ref', agentType: 'overlay-only' });

  expect(minted.created).toBe(true);
  expect(readActiveIndex(cwd).sessions[minted.epicId].agentType).toBe('overlay-only');
});

test('minting with no agentType at all is unaffected by the persona check', async () => {
  const cwd = await mkCwd();
  const minted = await mint(cwd, { goalText: 'no persona at all' });
  expect(minted.created).toBe(true);
});

// ─── RESTORE (adopt an existing CLI session) ────────────────────────────────
// restoreSessionId lets the New Epic mint adopt a Claude Code session already
// on disk instead of minting a fresh claudeSessionId. EPIC : claude-session
// stays 1:1, so an id any Epic of this project holds is refused, as is any
// authority but the New Epic UI. Transcripts live under a temp HOME, reached
// through deps.homeDir (restorableSessions.cjs's test seam).

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

async function mkHome() {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'sm-epicmint-home-'));
  tmpDirs.push(home);
  return home;
}

function promptSessionsDir(cwd) {
  const dir = path.join(cwd, 'session-manager-operations', 'prompt-sessions');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** A CLI transcript for `sessionId`, recorded in `cwd`, as `claude` writes it. */
function writeCliTranscript(home, cwd, sessionId) {
  const dir = path.join(home, '.claude', 'projects', encodeCwd(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const rows = [
    { type: 'user', cwd, sessionId, entrypoint: 'cli', isSidechain: false, message: { role: 'user', content: 'pick up the refactor' } },
    { type: 'assistant', cwd, sessionId, entrypoint: 'cli', isSidechain: false, message: { role: 'assistant', content: [{ type: 'text', text: 'on it' }] } },
  ];
  fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

/** A project cwd plus a temp HOME holding one restorable CLI transcript. */
async function restoreFixture(id = sid(1)) {
  const cwd = await mkCwd();
  const home = await mkHome();
  writeCliTranscript(home, cwd, id);
  return { cwd, id, deps: { homeDir: home } };
}

function refusalsFor(cwd) {
  const auditLog = require('../lib/telemetry/auditLog.cjs');
  return readAuditRecordsForCwd(auditLog, cwd).filter((r) => r.kind === 'epic_mint_refused');
}

test('a New Epic mint with restoreSessionId adopts that CLI session and marks the record restoredSession', async () => {
  const { cwd, id, deps } = await restoreFixture();
  const auditLog = require('../lib/telemetry/auditLog.cjs');

  const minted = await mint(cwd, { goalText: 'carry on the CLI refactor', restoreSessionId: id }, deps);

  expect(minted.created).toBe(true);
  const session = readActiveIndex(cwd).sessions[minted.epicId];
  expect(session.claudeSessionId).toBe(id);
  expect(session.restoredSession).toBe(true);
  expect(session.status).toBe('proposed');
  const mintEvent = readAuditRecordsForCwd(auditLog, cwd).find((r) => r.kind === 'epic_mint');
  expect(mintEvent).toBeDefined();
  expect(mintEvent.epicId).toBe(minted.epicId);
  expect(mintEvent.restoredSession).toBe(true);
});

test('a mint without restoreSessionId keeps today\'s record shape: fresh claudeSessionId, no restoredSession key', async () => {
  const cwd = await mkCwd();
  const auditLog = require('../lib/telemetry/auditLog.cjs');

  const minted = await mint(cwd, { goalText: 'plain new epic' });

  const session = readActiveIndex(cwd).sessions[minted.epicId];
  expect(Object.keys(session)).toEqual(['id', 'cwd', 'goalText', 'claudeSessionId', 'status', 'createdAt', 'completedAt']);
  expect(session.claudeSessionId).toMatch(UUID_RE);
  const mintEvent = readAuditRecordsForCwd(auditLog, cwd).find((r) => r.kind === 'epic_mint');
  expect(mintEvent).toBeDefined();
  expect('restoredSession' in mintEvent).toBe(false);
});

test('a restore of a claudeSessionId an active-index Epic already holds is refused and audited', async () => {
  const { cwd, id, deps } = await restoreFixture();
  promptSessionsDir(cwd);
  writeIndex(cwd, {
    sessions: {
      'owner-epic-1': {
        id: 'owner-epic-1',
        cwd,
        goalText: 'already owns this session',
        claudeSessionId: id,
        status: 'active',
        createdAt: '2026-11-07T12:00:00.000Z',
        completedAt: null,
      },
    },
    events: {},
  });

  await expect(mint(cwd, { goalText: 'restore it again', restoreSessionId: id }, deps))
    .rejects.toThrow(/^ensureEpic: .*owner-epic-1/);

  expect(Object.keys(readActiveIndex(cwd).sessions)).toEqual(['owner-epic-1']);
  const refusals = refusalsFor(cwd);
  expect(refusals).toHaveLength(1);
  expect(refusals[0].epicId).toBe(null);
  expect(refusals[0].reason).toContain(id);
  expect(refusals[0].reason).toContain('owner-epic-1');
});

test('a restore of a claudeSessionId an archived Epic holds is refused with restorableSessions\' message', async () => {
  const { cwd, id, deps } = await restoreFixture();
  fs.writeFileSync(
    path.join(promptSessionsDir(cwd), 'archived-epic-1.json'),
    JSON.stringify({ session: { id: 'archived-epic-1', cwd, claudeSessionId: id, status: 'completed' }, events: [], status: 'completed' }),
  );

  await expect(mint(cwd, { goalText: 'restore an archived one', restoreSessionId: id }, deps))
    .rejects.toThrow(/^ensureEpic: .*already belongs to an Epic in this project/);

  expect(Object.keys(readActiveIndex(cwd).sessions)).toHaveLength(0);
  const refusals = refusalsFor(cwd);
  expect(refusals).toHaveLength(1);
  expect(refusals[0].reason).toMatch(/already belongs to an Epic in this project/);
});

test('a restore with no transcript on disk is refused', async () => {
  const cwd = await mkCwd();
  const home = await mkHome();

  await expect(mint(cwd, { goalText: 'restore a ghost', restoreSessionId: sid(7) }, { homeDir: home }))
    .rejects.toThrow(/^ensureEpic: No CLI transcript for session/);

  expect(Object.keys(readActiveIndex(cwd).sessions)).toHaveLength(0);
  const refusals = refusalsFor(cwd);
  expect(refusals).toHaveLength(1);
  expect(refusals[0].reason).toContain(sid(7));
});

for (const bad of ['not-a-uuid', `../${sid(1)}`, `${sid(1)}.jsonl`, '']) {
  test(`a restore with the non-UUID id ${JSON.stringify(bad)} is refused before any path is built`, async () => {
    const { cwd, deps } = await restoreFixture();

    await expect(mint(cwd, { goalText: 'restore a bad id', restoreSessionId: bad }, deps))
      .rejects.toThrow(/^ensureEpic: .*not a Claude session UUID/);

    expect(Object.keys(readActiveIndex(cwd).sessions)).toHaveLength(0);
    expect(refusalsFor(cwd)).toHaveLength(1);
  });
}

test('only the New Epic UI may restore: the cross-project-feedback authority and no authority are refused', async () => {
  const { cwd, id, deps } = await restoreFixture();

  await expect(ensureEpic(cwd, {
    goalText: 'inbound proposal tries to adopt a session',
    restoreSessionId: id,
    mintAuthority: MINT_AUTHORITY_CROSS_PROJECT_FEEDBACK,
  }, deps)).rejects.toThrow(/^ensureEpic: .*New Epic UI/);
  await expect(ensureEpic(cwd, { goalText: 'agent tries to adopt a session', restoreSessionId: id }, deps))
    .rejects.toThrow(/no open Epic to join/);

  expect(Object.keys(readActiveIndex(cwd).sessions)).toHaveLength(0);
  const refusals = refusalsFor(cwd);
  expect(refusals).toHaveLength(2);
  expect(refusals[0].reason).toContain(MINT_AUTHORITY_CROSS_PROJECT_FEEDBACK);
});

test('two concurrent restores of the same session id mint exactly one Epic', async () => {
  const { cwd, id, deps } = await restoreFixture();

  const [first, second] = await Promise.allSettled([
    mint(cwd, { goalText: 'first press', restoreSessionId: id }, deps),
    mint(cwd, { goalText: 'second press', restoreSessionId: id }, deps),
  ]);

  expect(first.status).toBe('fulfilled');
  expect(second.status).toBe('rejected');
  expect(second.reason.message).toMatch(/^ensureEpic: .*already belongs to Epic/);
  const owners = Object.values(readActiveIndex(cwd).sessions).filter((s) => s.claudeSessionId === id);
  expect(owners).toHaveLength(1);
  expect(owners[0].id).toBe(first.value.epicId);
  expect(refusalsFor(cwd)).toHaveLength(1);
});

test('PromptSessionSchema keeps restoredSession: true and rejects any other value', () => {
  const { PromptSessionSchema } = require('../lib/promptSessionSchema.cjs');
  const base = {
    id: 'epic-1',
    cwd: '/home/user/project',
    goalText: 'g',
    claudeSessionId: sid(1),
    status: 'proposed',
    createdAt: '2026-11-07T12:00:00.000Z',
    completedAt: null,
  };

  expect(PromptSessionSchema.parse({ ...base, restoredSession: true }).restoredSession).toBe(true);
  expect('restoredSession' in PromptSessionSchema.parse(base)).toBe(false);
  expect(PromptSessionSchema.safeParse({ ...base, restoredSession: false }).success).toBe(false);
  expect(PromptSessionSchema.safeParse({ ...base, restoredSession: 'yes' }).success).toBe(false);
});

// ─── AGENT CLI (non-Claude agent CLIs) ───────────────────────────────────────

test('agentCli claude / null / undefined records no agentCli key — byte-identical to today\'s record', async () => {
  const cwd = await mkCwd();
  const legacy = await mint(cwd, { goalText: 'plain' });
  const asClaude = await mint(cwd, { goalText: 'plain', agentCli: 'claude' });
  const asNull = await mint(cwd, { goalText: 'plain', agentCli: null, agentCliModel: null });
  const asUndef = await mint(cwd, { goalText: 'plain', agentCli: undefined });
  const sessions = readActiveIndex(cwd).sessions;
  const strip = (s) => JSON.stringify({ ...s, id: '', claudeSessionId: '', createdAt: '' });
  const base = strip(sessions[legacy.epicId]);
  expect(Object.keys(sessions[legacy.epicId])).toEqual(['id', 'cwd', 'goalText', 'claudeSessionId', 'status', 'createdAt', 'completedAt']);
  for (const m of [asClaude, asNull, asUndef]) {
    expect(Object.keys(sessions[m.epicId])).toEqual(Object.keys(sessions[legacy.epicId]));
    expect(strip(sessions[m.epicId])).toBe(base);
  }
});

for (const bad of ['copilot', 'Codex', '', 42]) {
  test(`an unknown agentCli ${JSON.stringify(bad)} throws naming the id before anything is written`, async () => {
    const cwd = await mkCwd();
    await expect(mint(cwd, { goalText: 'bad cli', agentCli: bad }))
      .rejects.toThrow(new RegExp(`unknown agentCli '${String(bad)}'`));
    expect(fs.existsSync(path.join(cwd, 'session-manager-operations', 'prompt-sessions', 'active-index.json'))).toBe(false);
    expect(fs.existsSync(path.join(cwd, 'session-manager-operations', 'scheduler'))).toBe(false);
  });
}

for (const cli of ['codex', 'gemini', 'antigravity', 'cursor', 'opencode']) {
  test(`a ${cli} Epic records agentCli and is forced to developLoop:false`, async () => {
    const cwd = await mkCwd();
    const on = await mint(cwd, { goalText: `${cli} epic`, agentCli: cli, developLoop: true });
    const omitted = await mint(cwd, { goalText: `${cli} epic 2`, agentCli: cli });
    const sessions = readActiveIndex(cwd).sessions;
    for (const m of [on, omitted]) {
      expect(sessions[m.epicId].agentCli).toBe(cli);
      expect(sessions[m.epicId].developLoop).toBe(false);
      expect('agentCliModel' in sessions[m.epicId]).toBe(false);
    }
  });
}

test('a non-Claude Epic records a valid agentCliModel, trimmed', async () => {
  const cwd = await mkCwd();
  const a = await mint(cwd, { goalText: 'm1', agentCli: 'codex', agentCliModel: '  gpt-5.1-codex  ' });
  const b = await mint(cwd, { goalText: 'm2', agentCli: 'opencode', agentCliModel: 'anthropic/claude-x@v1+[beta]:2' });
  const sessions = readActiveIndex(cwd).sessions;
  expect(sessions[a.epicId].agentCliModel).toBe('gpt-5.1-codex');
  expect(sessions[b.epicId].agentCliModel).toBe('anthropic/claude-x@v1+[beta]:2');
});

for (const bad of ['', '   ', 'has space', 'semi;colon', 'x'.repeat(129), 7]) {
  test(`an invalid agentCliModel ${JSON.stringify(bad).slice(0, 20)} throws and writes nothing`, async () => {
    const cwd = await mkCwd();
    await expect(mint(cwd, { goalText: 'bad model', agentCli: 'gemini', agentCliModel: bad }))
      .rejects.toThrow(/invalid agentCliModel/);
    expect(fs.existsSync(path.join(cwd, 'session-manager-operations', 'prompt-sessions', 'active-index.json'))).toBe(false);
  });
}

for (const cli of [undefined, null, 'claude']) {
  test(`agentCliModel without a non-Claude agentCli (${String(cli)}) throws`, async () => {
    const cwd = await mkCwd();
    await expect(mint(cwd, { goalText: 'orphan model', agentCli: cli, agentCliModel: 'gpt-5' }))
      .rejects.toThrow(/agentCliModel requires a non-Claude agentCli/);
    expect(fs.existsSync(path.join(cwd, 'session-manager-operations', 'prompt-sessions', 'active-index.json'))).toBe(false);
  });
}

test('a non-Claude agentCli with restoreSessionId throws: Restore a session is Claude Code only', async () => {
  const { cwd, id, deps } = await restoreFixture();
  await expect(mint(cwd, { goalText: 'restore into codex', agentCli: 'codex', restoreSessionId: id }, deps))
    .rejects.toThrow(/Restore a session is Claude Code only/);
  expect(Object.keys(readActiveIndex(cwd).sessions)).toHaveLength(0);
});

test.each([['directory'], ['ELOOP symlink']])('personaFileExists is false for an unusable global (%s) even with a project file', (kind) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-pfe-'));
  const globalDir = path.join(root, 'g'); const projectDir = path.join(root, 'p');
  fs.mkdirSync(globalDir); fs.mkdirSync(projectDir);
  const g = path.join(globalDir, 'x.md');
  if (kind === 'directory') fs.mkdirSync(g); else fs.symlinkSync(g, g);
  fs.writeFileSync(path.join(projectDir, 'x.md'), '---\nname: x\n---\n');
  expect(personaFileExists(root, 'x', { globalDir, projectDir })).toBe(false);
  fs.rmSync(g, { recursive: true, force: true });
  expect(personaFileExists(root, 'x', { globalDir, projectDir })).toBe(true);
  fs.rmSync(root, { recursive: true, force: true });
});

test('personaFileExists: a shipped mission always counts; a project mission only when no global agent path exists', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-pfe-mission-'));
  const missionsDir = path.join(root, 'm'); const globalDir = path.join(root, 'g');
  const projectMissions = path.join(root, '.claude', 'missions');
  for (const d of [missionsDir, globalDir, projectMissions]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(missionsDir, 'shipped.md'), '---\nname: shipped\n---\nbody\n');
  fs.writeFileSync(path.join(projectMissions, 'local.md'), '---\nname: local\n---\nbody\n');
  const deps = { missionsDir, globalDir, validatePath: (p) => p };
  fs.mkdirSync(path.join(globalDir, 'shipped.md'));
  expect(personaFileExists(root, 'shipped', deps)).toBe(true);
  expect(personaFileExists(root, 'local', deps)).toBe(true);
  expect(personaFileExists(root, 'absent', deps)).toBe(false);
  fs.mkdirSync(path.join(globalDir, 'local.md')); // exists but unusable: never falls back
  expect(personaFileExists(root, 'local', deps)).toBe(false);
  fs.rmSync(root, { recursive: true, force: true });
});

// ─── FIRST-USE INSTALL of an opt-in bundled persona ─────────────────────────

async function withTempHome(fn) {
  const home = await mkHome();
  const prev = process.env.HOME;
  const prevDisable = process.env.SM_SEED_AGENT_PERSONAS_DISABLE;
  process.env.HOME = home;
  delete process.env.SM_SEED_AGENT_PERSONAS_DISABLE;
  try { return await fn(home); } finally {
    process.env.HOME = prev;
    if (prevDisable === undefined) delete process.env.SM_SEED_AGENT_PERSONAS_DISABLE;
    else process.env.SM_SEED_AGENT_PERSONAS_DISABLE = prevDisable;
  }
}

test('a mint naming a bundled persona not yet installed installs it via the real ensureBundledPersona and pins it', async () => {
  const cwd = await mkCwd();
  await withTempHome(async (home) => {
    const dest = path.join(home, '.claude', 'agents', 'competitive-researcher.md');
    expect(fs.existsSync(dest)).toBe(false);
    // config.cjs fixes its write boundary (~/.claude) at load time, so load a fresh
    // config + seeder under the temp HOME and hand the REAL ensureBundledPersona in.
    const cfgPath = require.resolve('../config.cjs');
    const seedPath = require.resolve('../seedAgentPersonas.cjs');
    const saved = [require.cache[cfgPath], require.cache[seedPath]];
    delete require.cache[cfgPath]; delete require.cache[seedPath];
    let ensureBundledPersona;
    try {
      ({ ensureBundledPersona } = require('../seedAgentPersonas.cjs'));
      require('../config.cjs').addAllowedRoot(home);
    } finally {
      require.cache[cfgPath] = saved[0]; require.cache[seedPath] = saved[1];
    }
    require('../config.cjs').addAllowedRoot(home);
    const minted = await mint(cwd, { goalText: 'first-use install', agentType: 'competitive-researcher' }, { ensureBundledPersona });
    expect(minted.created).toBe(true);
    expect(fs.existsSync(dest)).toBe(true);
    const s = readActiveIndex(cwd).sessions[minted.epicId];
    expect(s.agentType).toBe('competitive-researcher');
    expect(s.agentSnapshotId).toMatch(/^[0-9a-f]{64}$/);
  });
});

test('a throwing ensureBundledPersona falls through to the normal persona-missing refusal', async () => {
  const cwd = await mkCwd();
  await withTempHome(async () => {
    await expect(mint(cwd, { goalText: 'unknown persona', agentType: 'no-such-persona-xyz' }, {
      ensureBundledPersona: () => { throw new Error('boom'); },
    })).rejects.toThrow(/does not resolve to a readable persona file/);
  });
});

test('a mint whose persona resolves via the project overlay installs nothing globally', async () => {
  const cwd = await mkCwd();
  const overlayDir = path.join(cwd, '.claude', 'agents');
  fs.mkdirSync(overlayDir, { recursive: true });
  fs.writeFileSync(path.join(overlayDir, 'sm.md'), '---\nname: sm\nmodel: sonnet\n---\nbody\n');
  require('../config.cjs').addAllowedRoot(cwd);
  await withTempHome(async (home) => {
    const minted = await mint(cwd, { goalText: 'overlay sm', agentType: 'sm' });
    expect(minted.created).toBe(true);
    expect(fs.existsSync(path.join(home, '.claude', 'agents'))).toBe(false);
  });
});
