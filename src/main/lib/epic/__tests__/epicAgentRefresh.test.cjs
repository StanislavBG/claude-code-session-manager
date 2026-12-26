/**
 * epicAgentRefresh.test.cjs — the explicit, audited refresh is the only path a
 * persona edit takes into an existing Epic; renameRetiredAgents moves waiting `architect` Epics to `sm`. Changed persona → new agentSnapshotId +
 * one audit record; unchanged persona → no-op, no record; missing Epic → error.
 *
 * Run: timeout 120 npx vitest run src/main/lib/epic/__tests__/epicAgentRefresh.test.cjs
 */
'use strict';

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { ensureEpic, readActiveIndex, writeActiveIndex, MINT_AUTHORITY_NEW_EPIC_UI } = require('../epicMint.cjs');
const { refreshEpicAgentSnapshot, renameRetiredAgents, AUDIT_KIND } = require('../epicAgentRefresh.cjs');
const { readAgentSnapshot } = require('../../claude/agentSnapshot.cjs');
const { getPersonaBody } = require('../../../agentLibrary.cjs');
const { epicMirrorPath } = require('../epicStatusMirror.cjs');

let cwd;
let persona;
let auditTarget;
beforeEach(() => {
  cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-agentrefresh-')));
  require('../../../config.cjs').addAllowedRoot(cwd);
  persona = `refresh-test-${crypto.randomUUID().slice(0, 8)}`;
  auditTarget = path.join(cwd, 'audit-log.jsonl');
});
afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));

function writePersona(model, body) {
  const dir = path.join(cwd, '.claude', 'agents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${persona}.md`), `---\nname: ${persona}\ndescription: refresh test persona\nmodel: ${model}\n---\n${body}\n`);
}

const mint = () => ensureEpic(cwd, { mintAuthority: MINT_AUTHORITY_NEW_EPIC_UI, goalText: 'refresh test', agentType: persona });
const refresh = (epicId) => refreshEpicAgentSnapshot({ cwd, epicId, deps: { auditOpts: { target: auditTarget } } });
const auditRecords = () => (fs.existsSync(auditTarget)
  ? fs.readFileSync(auditTarget, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  : []);

test('changed persona: new snapshot written, Epic re-stamped, one audit record', async () => {
  writePersona('opus', 'ORIGINAL BODY');
  const { epicId } = await mint();
  const from = readActiveIndex(cwd).sessions[epicId].agentSnapshotId;
  expect(from).toMatch(/^[0-9a-f]{64}$/);

  writePersona('haiku', 'EDITED BODY');
  const r = await refresh(epicId);
  expect(r.ok).toBe(true);
  expect(r.changed).toBe(true);
  expect(r.from).toBe(from);
  expect(r.to).not.toBe(from);

  const row = readActiveIndex(cwd).sessions[epicId];
  expect(row.agentSnapshotId).toBe(r.to);
  const mirror = JSON.parse(fs.readFileSync(epicMirrorPath(cwd, epicId), 'utf8'));
  expect(mirror.agentSnapshotId).toBe(r.to);
  const snap = await readAgentSnapshot(cwd, r.to);
  expect(snap.body).toContain('EDITED BODY');
  expect(snap.model).toBe('haiku');

  const recs = auditRecords().filter((x) => x.kind === AUDIT_KIND);
  expect(AUDIT_KIND).toBe('epic_agent_snapshot_updated');
  expect(recs).toHaveLength(1);
  expect(recs[0]).toMatchObject({ kind: 'epic_agent_snapshot_updated', epicId, from, to: r.to });
});

test('unchanged persona: no-op, same id, no audit record', async () => {
  writePersona('opus', 'BODY');
  const { epicId } = await mint();
  const before = readActiveIndex(cwd).sessions[epicId].agentSnapshotId;
  const r = await refresh(epicId);
  expect(r).toMatchObject({ ok: true, changed: false, from: before, to: before });
  expect(readActiveIndex(cwd).sessions[epicId].agentSnapshotId).toBe(before);
  expect(auditRecords().filter((x) => x.kind === AUDIT_KIND)).toHaveLength(0);
});

test('missing Epic: error, no audit record', async () => {
  const r = await refresh('no-such-epic-12345678');
  expect(r.ok).toBe(false);
  expect(r.code).toBe('not_found');
  expect(auditRecords()).toHaveLength(0);
});

describe('renameRetiredAgents', () => {
  let globalDir;
  let row;
  beforeEach(() => {
    globalDir = path.join(cwd, 'global-agents');
    fs.mkdirSync(globalDir, { recursive: true });
    installAgent('sm');
    row = (id, extra = {}) => ({
      id, cwd, goalText: `goal ${id}`, claudeSessionId: crypto.randomUUID(), status: 'proposed',
      agentType: 'architect', agentSnapshotId: 'a'.repeat(64), ...extra,
    });
  });

  function installAgent(name) {
    fs.writeFileSync(path.join(globalDir, `${name}.md`),
      `---\nname: ${name}\ndescription: test agent\nmodel: opus\neffort: medium\n---\n${name.toUpperCase()} BODY\n`);
  }
  const seed = (...rows) => writeActiveIndex(cwd, {
    sessions: Object.fromEntries(rows.map((r) => [r.id, r])),
    events: { [rows[0].id]: [{ id: 'ev1' }] },
    tombstones: { gone: 1 },
  });
  const rename = (deps = {}) => renameRetiredAgents(cwd, {
    snapshotDeps: { globalDir, getPersonaBody: (a) => getPersonaBody({ ...a, globalDir }) }, auditOpts: { target: auditTarget }, ...deps,
  });
  const indexFile = () => path.join(cwd, 'session-manager-operations', 'prompt-sessions', 'active-index.json');
  // An atomic write replaces the file, so the inode shows a write even when the bytes match.
  const stamp = () => ({ ino: fs.statSync(indexFile()).ino, text: fs.readFileSync(indexFile(), 'utf8') });

  test('a waiting architect session moves to sm, pinned with its own packs; nothing else changes', async () => {
    const plain = row('plain');
    const packed = row('packed', { packs: ['pack-a'], model: 'haiku' });
    seed(plain, packed);
    expect(await rename()).toMatchObject({ ok: true, changed: 2 });

    const index = readActiveIndex(cwd);
    expect(index.events).toEqual({ plain: [{ id: 'ev1' }] });
    expect(index.tombstones).toEqual({ gone: 1 });
    for (const before of [plain, packed]) {
      const after = index.sessions[before.id];
      expect(after).toEqual({ ...before, agentType: 'sm', agentSnapshotId: after.agentSnapshotId });
      const snap = await readAgentSnapshot(cwd, after.agentSnapshotId);
      expect(snap).toMatchObject({ name: 'sm', model: 'opus', effort: 'medium', packs: before.packs || [] });
      expect(snap.body).toContain('SM BODY');
      const mirror = JSON.parse(fs.readFileSync(epicMirrorPath(cwd, before.id), 'utf8'));
      expect(mirror).toMatchObject({ agentType: 'sm', agentSnapshotId: after.agentSnapshotId, status: 'proposed' });
      const recs = auditRecords().filter((r) => r.epicId === before.id);
      expect(recs).toHaveLength(1);
      expect(recs[0]).toMatchObject({ kind: AUDIT_KIND, from: before.agentSnapshotId, to: after.agentSnapshotId });
    }
  });

  test('active, other-agent and non-Claude sessions stay as they are', async () => {
    const others = [
      row('active', { status: 'active' }),
      row('other', { agentType: 'dev-lead' }),
      row('codex', { agentCli: 'codex' }),
      row('bare', { agentType: undefined }),
    ];
    seed(row('waiting'), ...others);
    const before = readActiveIndex(cwd).sessions;
    expect(await rename()).toMatchObject({ ok: true, changed: 1 });
    const after = readActiveIndex(cwd).sessions;
    for (const o of others) expect(after[o.id]).toEqual(before[o.id]);
    expect(auditRecords()).toHaveLength(1);
  });

  test('architect still installed: writes nothing', async () => {
    installAgent('architect');
    seed(row('waiting'));
    const before = stamp();
    expect(await rename()).toMatchObject({ ok: true, changed: 0 });
    expect(stamp()).toEqual(before);
    expect(auditRecords()).toHaveLength(0);
  });

  test('sm missing: refused without throwing, writes nothing', async () => {
    fs.rmSync(path.join(globalDir, 'sm.md'));
    seed(row('waiting'));
    const before = stamp();
    expect((await rename()).ok).toBe(false);
    expect((await rename({ buildAgentSnapshot: async () => { throw new Error('boom'); } })).ok).toBe(false);
    expect(stamp()).toEqual(before);
    expect(auditRecords()).toHaveLength(0);
  });

  test('a second call writes nothing', async () => {
    seed(row('waiting'));
    await rename();
    const before = stamp();
    expect(await rename()).toMatchObject({ ok: true, changed: 0 });
    expect(stamp()).toEqual(before);
    expect(auditRecords()).toHaveLength(1);
  });

  test('a session approved while the snapshot is written is left alone', async () => {
    seed(row('waiting'));
    let before;
    const writeAgentSnapshot = async () => {
      const index = readActiveIndex(cwd);
      index.sessions.waiting.status = 'active';
      writeActiveIndex(cwd, index);
      before = stamp();
    };
    expect(await rename({ writeAgentSnapshot })).toMatchObject({ ok: true, changed: 0 });
    expect(stamp()).toEqual(before);
    expect(auditRecords()).toHaveLength(0);
  });
});
