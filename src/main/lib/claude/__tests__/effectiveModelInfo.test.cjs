/**
 * effectiveModelInfo.test.cjs — the main-process half of "what will this
 * Epic actually run as": global persona alias resolution (same-name project file ignored) plus
 * evidence-based concrete model id (scheduler run log, then session
 * transcript), never fabricated when there's no evidence.
 *
 * All fixtures live under a per-test mkdtemp'd $HOME (never the real
 * ~/.claude) so persona lookup (which reads os.homedir()), scheduler run
 * logs, and transcripts all resolve consistently.
 *
 * Run: timeout 120 npx vitest run src/main/lib/claude/__tests__/effectiveModelInfo.test.cjs
 */

'use strict';

import { test, expect, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { encodeCwd } = require('../../util/encodeCwd.cjs');
const { resolveEffectiveModelInfo, isConcreteModelId, computeEffortEnvReachable } = require('../effectiveModelInfo.cjs');
// config.cjs's `allowedRoots` is a module-level singleton seeded from
// os.homedir() at FIRST require — since this test's HOME changes every test
// (fresh mkdtemp), a persona lookup (getPersonaBody -> validatePath) would
// only pass for whichever tmpHome happened to be active the first time
// config.cjs got lazily required. addAllowedRoot mutates the live Set
// instead, so every test's own tmpHome is explicitly admitted.
const { addAllowedRoot } = require('../../../config.cjs');

let tmpHome;
let originalHome;
let cwd;

beforeEach(() => {
  originalHome = process.env.HOME;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-effective-model-home-'));
  process.env.HOME = tmpHome;
  addAllowedRoot(tmpHome);
  cwd = path.join(tmpHome, 'project');
  fs.mkdirSync(cwd, { recursive: true });
});

afterEach(() => {
  process.env.HOME = originalHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function writePersona(dir, name, frontmatterLines) {
  fs.mkdirSync(dir, { recursive: true });
  const lines = ['---', ...frontmatterLines, '---', 'Body text.'];
  fs.writeFileSync(path.join(dir, `${name}.md`), lines.join('\n'));
}

function writeGlobalPersona(name, frontmatterLines) {
  writePersona(path.join(tmpHome, '.claude', 'agents'), name, frontmatterLines);
}

function writeOverlayPersona(name, frontmatterLines) {
  writePersona(path.join(cwd, '.claude', 'agents'), name, frontmatterLines);
}

function writeActiveIndex(sessions) {
  const dir = path.join(cwd, 'session-manager-operations', 'prompt-sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'active-index.json'), JSON.stringify({ sessions, events: {} }, null, 2));
}

function writeQueueJobs(jobs) {
  const dir = path.join(cwd, 'session-manager-operations', 'scheduler', 'state');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'queue.json'), JSON.stringify({ jobs }, null, 2));
}

function writeHistoryEntries(entries) {
  const dir = path.join(cwd, 'session-manager-operations', 'scheduler', 'state');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'history.jsonl'), entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
}

function writeRunLog(runId, slug, text) {
  const dir = path.join(tmpHome, '.claude', 'session-manager', 'scheduled-plans', 'runs', runId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${slug}.log`), text);
}

function writeTranscript(sessionId, lines) {
  const dir = path.join(tmpHome, '.claude', 'projects', encodeCwd(cwd));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

// ---------- persona alias resolution ----------

test('resolves a global persona alias with modelSource "persona" and no fabricated evidence', async () => {
  writeGlobalPersona('writer', ['model: sonnet']);
  const info = await resolveEffectiveModelInfo({ cwd, agentType: 'writer' });
  expect(info.modelAlias).toBe('sonnet');
  expect(info.modelSource).toBe('persona');
  expect(info.resolvedModelId).toBeNull();
  expect(info.resolvedFrom).toBeNull();
});

test('a persona model of "inherit" reports modelAlias null and modelSource "inherit"', async () => {
  writeGlobalPersona('inheriting', ['model: inherit']);
  const info = await resolveEffectiveModelInfo({ cwd, agentType: 'inheriting' });
  expect(info.modelAlias).toBeNull();
  expect(info.modelSource).toBe('inherit');
});

test('a persona with no model field at all is treated the same as inherit', async () => {
  writeGlobalPersona('bare', ['description: no model key']);
  const info = await resolveEffectiveModelInfo({ cwd, agentType: 'bare' });
  expect(info.modelAlias).toBeNull();
  expect(info.modelSource).toBe('inherit');
});

test('a persona pinned to an already-concrete model id echoes it back with resolvedFrom null, ignoring conflicting evidence', async () => {
  writeGlobalPersona('pinned', ['model: claude-opus-5-2027']);
  // Conflicting scheduler evidence exists but must never override an
  // already-concrete alias — no evidence lookup should even be attempted.
  writeQueueJobs([{ slug: 'x', runId: 'r1', agentType: 'pinned', finishedAt: new Date().toISOString() }]);
  writeRunLog('r1', 'x', '[scheduler] agentType=pinned persona=/whatever model=claude-sonnet-1\n');

  const info = await resolveEffectiveModelInfo({ cwd, agentType: 'pinned' });
  expect(info.modelAlias).toBe('claude-opus-5-2027');
  expect(info.modelSource).toBe('persona');
  expect(info.resolvedModelId).toBe('claude-opus-5-2027');
  expect(info.resolvedFrom).toBeNull();
});

test('a same-name project persona file is ignored: the global model wins with modelSource "persona"', async () => {
  writeGlobalPersona('shared-name', ['model: sonnet']);
  writeOverlayPersona('shared-name', ['model: opus']);
  const info = await resolveEffectiveModelInfo({ cwd, agentType: 'shared-name' });
  expect(info.modelAlias).toBe('sonnet');
  expect(info.modelSource).toBe('persona');
  expect(info).not.toHaveProperty('personaProvenance');
});

test('a dangling agentType (no persona file anywhere) resolves modelSource "fallback" without throwing', async () => {
  await expect(resolveEffectiveModelInfo({ cwd, agentType: 'ghost-persona' })).resolves.toBeTruthy();
  const info = await resolveEffectiveModelInfo({ cwd, agentType: 'ghost-persona' });
  expect(info.modelAlias).toBeNull();
  expect(info.modelSource).toBe('fallback');
  expect(info.resolvedModelId).toBeNull();
});

// ---------- concrete-model-id evidence ----------

test('evidence hit via the scheduler run record: reads the model logged in the most recent matching job\'s run log', async () => {
  writeGlobalPersona('runner', ['model: sonnet']);
  writeQueueJobs([
    { slug: 'older', runId: 'run-older', agentType: 'runner', finishedAt: '2026-01-01T00:00:00.000Z' },
    { slug: 'newer', runId: 'run-newer', agentType: 'runner', finishedAt: '2026-02-01T00:00:00.000Z' },
  ]);
  writeRunLog('run-older', 'older', '[scheduler] agentType=runner persona=/p/runner.md model=claude-sonnet-old-1\n');
  writeRunLog('run-newer', 'newer', '[scheduler] agentType=runner persona=/p/runner.md model=claude-sonnet-5\n');

  const info = await resolveEffectiveModelInfo({ cwd, agentType: 'runner' });
  expect(info.resolvedModelId).toBe('claude-sonnet-5');
  expect(info.resolvedFrom).toBe('scheduler-run');
});

test('scheduler-run evidence also matches jobs already archived into history.jsonl', async () => {
  writeGlobalPersona('archived-runner', ['model: opus']);
  writeHistoryEntries([
    { slug: 'old-hist', runId: 'run-hist', agentType: 'archived-runner', finishedAt: '2026-01-01T00:00:00.000Z' },
  ]);
  writeRunLog('run-hist', 'old-hist', '[scheduler] agentType=archived-runner persona=/p/x.md model=claude-opus-5\n');

  const info = await resolveEffectiveModelInfo({ cwd, agentType: 'archived-runner' });
  expect(info.resolvedModelId).toBe('claude-opus-5');
  expect(info.resolvedFrom).toBe('scheduler-run');
});

test('evidence hit via transcript when no scheduler run exists: takes the LAST "model" occurrence', async () => {
  writeGlobalPersona('chatty', ['model: opus']);
  writeActiveIndex({
    'epic-1': { id: 'epic-1', claudeSessionId: 'sess-1', agentType: 'chatty', createdAt: '2026-03-01T00:00:00.000Z' },
  });
  writeTranscript('sess-1', [
    { type: 'assistant', message: { model: 'claude-opus-4' } },
    { type: 'assistant', message: { model: 'claude-opus-5' } },
  ]);

  const info = await resolveEffectiveModelInfo({ cwd, agentType: 'chatty' });
  expect(info.resolvedModelId).toBe('claude-opus-5');
  expect(info.resolvedFrom).toBe('transcript');
});

test('transcript evidence prefers the most recently created matching Epic', async () => {
  writeGlobalPersona('multi-epic', ['model: haiku']);
  writeActiveIndex({
    'epic-old': { id: 'epic-old', claudeSessionId: 'sess-old', agentType: 'multi-epic', createdAt: '2026-01-01T00:00:00.000Z' },
    'epic-new': { id: 'epic-new', claudeSessionId: 'sess-new', agentType: 'multi-epic', createdAt: '2026-05-01T00:00:00.000Z' },
  });
  writeTranscript('sess-old', [{ type: 'assistant', message: { model: 'claude-haiku-old' } }]);
  writeTranscript('sess-new', [{ type: 'assistant', message: { model: 'claude-haiku-new' } }]);

  const info = await resolveEffectiveModelInfo({ cwd, agentType: 'multi-epic' });
  expect(info.resolvedModelId).toBe('claude-haiku-new');
  expect(info.resolvedFrom).toBe('transcript');
});

test('evidence miss (no scheduler run, no transcript) reports resolvedModelId/resolvedFrom as null — never a guessed pricing-key fallback', async () => {
  writeGlobalPersona('unseen', ['model: haiku']);
  const info = await resolveEffectiveModelInfo({ cwd, agentType: 'unseen' });
  expect(info.resolvedModelId).toBeNull();
  expect(info.resolvedFrom).toBeNull();
});

function writeLargeHistory(rows, bytes) {
  const dir = path.join(cwd, 'session-manager-operations', 'scheduler', 'state');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'history.jsonl');
  const pad = JSON.stringify({ slug: 'filler', runId: 'none', agentType: 'other', pad: 'x'.repeat(900) }) + '\n';
  const fd = fs.openSync(file, 'w');
  try {
    // rows[0] first (oldest), then filler to >= bytes, then the rest.
    fs.writeSync(fd, JSON.stringify(rows[0]) + '\n');
    let written = 0;
    const chunk = pad.repeat(1000);
    while (written < bytes) { fs.writeSync(fd, chunk); written += chunk.length; }
    for (const r of rows.slice(1)) fs.writeSync(fd, JSON.stringify(r) + '\n');
  } finally {
    fs.closeSync(fd);
  }
  return file;
}

test('reads only the tail of a large history', async () => {
  writeGlobalPersona('big', ['model: sonnet']);
  // The only row in the first (out-of-tail) region; must NOT be consulted.
  const file = writeLargeHistory([
    { slug: 'head-only', runId: 'run-head', agentType: 'big', finishedAt: '2026-01-01T00:00:00.000Z' },
    { slug: 'tail-row', runId: 'run-tail', agentType: 'big', finishedAt: '2026-02-01T00:00:00.000Z' },
  ], 20 * 1024 * 1024);
  expect(fs.statSync(file).size).toBeGreaterThanOrEqual(20 * 1024 * 1024);
  writeRunLog('run-head', 'head-only', '[scheduler] agentType=big persona=/p/b.md model=claude-sonnet-head-1\n');
  const info = await resolveEffectiveModelInfo({ cwd, agentType: 'big' });
  // Head row is outside the 1 MB tail, so only the tail row is a candidate
  // (and it has no run log) -> no evidence from the head.
  expect(info.resolvedModelId).toBeNull();
});

test('returns newest matching row', async () => {
  writeGlobalPersona('big2', ['model: sonnet']);
  writeLargeHistory([
    { slug: 'old', runId: 'run-old', agentType: 'big2', finishedAt: '2026-01-01T00:00:00.000Z' },
    { slug: 'mid', runId: 'run-mid', agentType: 'big2', finishedAt: '2026-02-01T00:00:00.000Z' },
    { slug: 'new', runId: 'run-new', agentType: 'big2', finishedAt: '2026-03-01T00:00:00.000Z' },
  ], 20 * 1024 * 1024);
  writeRunLog('run-old', 'old', '[scheduler] agentType=big2 persona=/p/x.md model=claude-sonnet-old-1\n');
  writeRunLog('run-mid', 'mid', '[scheduler] agentType=big2 persona=/p/x.md model=claude-sonnet-mid-1\n');
  writeRunLog('run-new', 'new', '[scheduler] agentType=big2 persona=/p/x.md model=claude-sonnet-new-1\n');
  const info = await resolveEffectiveModelInfo({ cwd, agentType: 'big2' });
  expect(info.resolvedModelId).toBe('claude-sonnet-new-1');
});

test('a malformed history file yields no evidence and does not throw', async () => {
  writeGlobalPersona('bad', ['model: sonnet']);
  const dir = path.join(cwd, 'session-manager-operations', 'scheduler', 'state');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'history.jsonl'), '{not json\n\x00\x01garbage');
  const info = await resolveEffectiveModelInfo({ cwd, agentType: 'bad' });
  expect(info.resolvedModelId).toBeNull();
});

// ---------- edge cases ----------

test('never throws for a missing cwd/agentType', async () => {
  await expect(resolveEffectiveModelInfo({})).resolves.toMatchObject({
    modelAlias: null,
    modelSource: 'fallback',
    resolvedModelId: null,
    resolvedFrom: null,
  });
});

test('isConcreteModelId treats known CLI aliases as non-concrete and everything else as concrete', () => {
  expect(isConcreteModelId('opus')).toBe(false);
  expect(isConcreteModelId('sonnet')).toBe(false);
  expect(isConcreteModelId('haiku')).toBe(false);
  expect(isConcreteModelId('opus[1m]')).toBe(false);
  expect(isConcreteModelId('best')).toBe(false);
  expect(isConcreteModelId('opusplan')).toBe(false);
  expect(isConcreteModelId('default')).toBe(false);
  expect(isConcreteModelId('claude-opus-4-7[1m]')).toBe(true);
  expect(isConcreteModelId('fable')).toBe(false);
  expect(isConcreteModelId(null)).toBe(false);
  expect(isConcreteModelId('claude-opus-5')).toBe(true);
});

test('effortEnvReachable is always false for an app-launched session — cleanChildEnv strips CLAUDE_EFFORT and CLAUDE_CODE_* before a child ever sees them', () => {
  expect(computeEffortEnvReachable({})).toBe(false);
});

test('resolveEffectiveModelInfo surfaces effortEnvReachable alongside the model fields', async () => {
  writeGlobalPersona('any', ['model: sonnet']);
  const info = await resolveEffectiveModelInfo({ cwd, agentType: 'any' });
  expect(info.effortEnvReachable).toBe(false);
});

// ---------- agentless + settings source ----------

test('an agentless Epic with a settings model reports modelSource "settings"', async () => {
  fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(tmpHome, '.claude', 'settings.json'), JSON.stringify({ model: 'opus' }));
  for (const agentType of [null, undefined]) {
    const info = await resolveEffectiveModelInfo({ cwd, agentType });
    expect(info.modelAlias).toBe('opus');
    expect(info.modelSource).toBe('settings');
    expect(info.agentType).toBeNull();
  }
});

test('an agentless Epic with no settings model stays a fallback miss', async () => {
  const info = await resolveEffectiveModelInfo({ cwd, agentType: null });
  expect(info.modelAlias).toBeNull();
  expect(info.modelSource).toBe('fallback');
});

test('an inherit persona uses the project settings model over user settings, source "settings"', async () => {
  writeGlobalPersona('inheriting2', ['model: inherit']);
  fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(tmpHome, '.claude', 'settings.json'), JSON.stringify({ model: 'opus' }));
  fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.claude', 'settings.json'), JSON.stringify({ model: 'haiku' }));
  const info = await resolveEffectiveModelInfo({ cwd, agentType: 'inheriting2' });
  expect(info.modelAlias).toBe('haiku');
  expect(info.modelSource).toBe('settings');
});

test('a persona model still wins over the settings model', async () => {
  writeGlobalPersona('writer2', ['model: sonnet']);
  fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(tmpHome, '.claude', 'settings.json'), JSON.stringify({ model: 'opus' }));
  const info = await resolveEffectiveModelInfo({ cwd, agentType: 'writer2' });
  expect(info.modelAlias).toBe('sonnet');
  expect(info.modelSource).toBe('persona');
});

// ---------- evidence is a concrete id from a run of the persona's own model ----------

test('dev-lead: a run log whose scheduler line holds the alias resolves to the init line\'s concrete id', async () => {
  writeGlobalPersona('dev-lead', ['model: opus']);
  writeQueueJobs([{ slug: 'job', runId: 'run-1', agentType: 'dev-lead', finishedAt: '2026-11-22T00:00:00.000Z' }]);
  writeRunLog('run-1', 'job', [
    '[scheduler] agentType=dev-lead persona=/home/user/.claude/agents/dev-lead.md model=opus',
    '{"type":"system","subtype":"init","cwd":"/x","model":"claude-opus-5-5","tools":[]}',
    '{"type":"assistant","message":{"model":"claude-opus-5-5"}}',
  ].join('\n') + '\n');
  const info = await resolveEffectiveModelInfo({ cwd, agentType: 'dev-lead' });
  expect(info.resolvedModelId).toBe('claude-opus-5-5');
  expect(info.resolvedFrom).toBe('scheduler-run');
  expect(info.modelAlias).toBe('opus');
  expect(info.modelSource).toBe('persona');
});

test('an alias-only run log gives no evidence and the next newest job is tried', async () => {
  writeGlobalPersona('alias-agent', ['model: sonnet']);
  writeQueueJobs([
    { slug: 'old', runId: 'run-old', agentType: 'alias-agent', finishedAt: '2026-11-01T00:00:00.000Z' },
    { slug: 'new', runId: 'run-new', agentType: 'alias-agent', finishedAt: '2026-11-20T00:00:00.000Z' },
  ]);
  writeRunLog('run-new', 'new', '[scheduler] agentType=alias-agent persona=/p/alias-agent.md model=sonnet\n');
  writeRunLog('run-old', 'old', '[scheduler] agentType=alias-agent persona=/p/alias-agent.md model=sonnet\n{"type":"system","subtype":"init","model":"claude-sonnet-5-5"}\n');
  const info = await resolveEffectiveModelInfo({ cwd, agentType: 'alias-agent' });
  expect(info.resolvedModelId).toBe('claude-sonnet-5-5');
});

test('an alias-only run log with no other evidence leaves resolvedModelId null, never the alias', async () => {
  writeGlobalPersona('alias-agent', ['model: sonnet']);
  writeQueueJobs([{ slug: 'new', runId: 'run-new', agentType: 'alias-agent', finishedAt: '2026-11-20T00:00:00.000Z' }]);
  writeRunLog('run-new', 'new', '[scheduler] agentType=alias-agent persona=/p/alias-agent.md model=sonnet\n');
  const info = await resolveEffectiveModelInfo({ cwd, agentType: 'alias-agent' });
  expect(info.resolvedModelId).toBeNull();
  expect(info.resolvedFrom).toBeNull();
});

test('architect: a newer session with its own model override is skipped; the older plain session gives the id', async () => {
  writeGlobalPersona('architect', ['model: opus']);
  writeActiveIndex({
    'epic-old': { id: 'epic-old', claudeSessionId: 'sess-old', agentType: 'architect', createdAt: '2026-11-01T00:00:00.000Z' },
    'epic-new': { id: 'epic-new', claudeSessionId: 'sess-new', agentType: 'architect', model: 'fable[1m]', createdAt: '2026-11-20T00:00:00.000Z' },
  });
  writeTranscript('sess-old', [{ type: 'assistant', message: { model: 'claude-opus-5-5' } }]);
  writeTranscript('sess-new', [{ type: 'assistant', message: { model: 'claude-fable-5-2' } }]);
  const info = await resolveEffectiveModelInfo({ cwd, agentType: 'architect' });
  expect(info.resolvedModelId).toBe('claude-opus-5-5');
  expect(info.resolvedFrom).toBe('transcript');
  expect(info.modelAlias).toBe('opus');
});

test('architect: with only the overridden session, resolvedModelId is null', async () => {
  writeGlobalPersona('architect', ['model: opus']);
  writeActiveIndex({
    'epic-new': { id: 'epic-new', claudeSessionId: 'sess-new', agentType: 'architect', model: 'fable[1m]', createdAt: '2026-11-20T00:00:00.000Z' },
  });
  writeTranscript('sess-new', [{ type: 'assistant', message: { model: 'claude-fable-5-2' } }]);
  const info = await resolveEffectiveModelInfo({ cwd, agentType: 'architect' });
  expect(info.resolvedModelId).toBeNull();
  expect(info.resolvedFrom).toBeNull();
});

test('an opus alias never resolves to an id of another family', async () => {
  writeGlobalPersona('opus-only', ['model: opus[1m]']);
  writeQueueJobs([{ slug: 'j', runId: 'run-j', agentType: 'opus-only', finishedAt: '2026-11-20T00:00:00.000Z' }]);
  writeRunLog('run-j', 'j', '[scheduler] agentType=opus-only persona=/p/x.md model=claude-sonnet-5-5\n');
  writeActiveIndex({
    'epic-1': { id: 'epic-1', claudeSessionId: 'sess-1', agentType: 'opus-only', createdAt: '2026-11-20T00:00:00.000Z' },
  });
  writeTranscript('sess-1', [{ type: 'assistant', message: { model: 'claude-fable-5-2' } }]);
  const info = await resolveEffectiveModelInfo({ cwd, agentType: 'opus-only' });
  expect(info.resolvedModelId).toBeNull();
});

// ---------- evidence comes from the log's and transcript's own parsed lines ----------

test('dev-lead: quoted header and model text in later JSON lines never beats the real header + init line', async () => {
  writeGlobalPersona('dev-lead', ['model: opus']);
  writeQueueJobs([{ slug: 'job', runId: 'run-1', agentType: 'dev-lead', finishedAt: '2026-11-22T00:00:00.000Z' }]);
  const quoted = "writeRunLog('r', 's', '[scheduler] agentType=dev-lead persona=/p/x.md model=claude-opus-5\\\\n\"]);' + '\"model\":\"claude-opus-5\\\\n\\\"];\"'";
  writeRunLog('run-1', 'job', [
    '[scheduler] starting 3481-agent-resolved-model-id-is-concrete at 2026-11-22T17:32:06.799Z',
    '[scheduler] cwd=/home/user/Projects/session-manager (running isolated in worktree ...)',
    '',
    '[scheduler] agentType=dev-lead persona=/home/user/.claude/agents/dev-lead.md model=opus effort=medium tools=10 scoped',
    '{"type":"system","subtype":"init","cwd":"/x","session_id":"s","tools":[],"model":"claude-opus-5-5"}',
    JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5', content: [{ type: 'tool_use', input: { content: quoted } }] } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: quoted }] } }),
    '{"type":"user","message":{"content":"truncated at 64 KB [scheduler] agentType=dev-lead persona=/p model=claude-opus-9',
  ].join('\n'));
  const info = await resolveEffectiveModelInfo({ cwd, agentType: 'dev-lead' });
  expect(info.resolvedModelId).toBe('claude-opus-5-5');
  expect(info.resolvedFrom).toBe('scheduler-run');
});

test('a log head with only quoted header/model text and no init line gives no evidence', async () => {
  writeGlobalPersona('dev-lead', ['model: opus']);
  writeQueueJobs([{ slug: 'job', runId: 'run-1', agentType: 'dev-lead', finishedAt: '2026-11-22T00:00:00.000Z' }]);
  writeRunLog('run-1', 'job', [
    '[scheduler] agentType=dev-lead persona=/p/dev-lead.md model=opus',
    JSON.stringify({ type: 'user', message: { content: '[scheduler] agentType=dev-lead persona=/p model=claude-opus-5-5 "model":"claude-opus-5-5"' } }),
    JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5' } }),
  ].join('\n') + '\n');
  const info = await resolveEffectiveModelInfo({ cwd, agentType: 'dev-lead' });
  expect(info.resolvedModelId).toBeNull();
  expect(info.resolvedFrom).toBeNull();
});

test('a header line quoted only inside JSON lines (no real header before the first JSON line) gives no evidence', async () => {
  writeGlobalPersona('dev-lead', ['model: opus']);
  writeQueueJobs([{ slug: 'job', runId: 'run-1', agentType: 'dev-lead', finishedAt: '2026-11-22T00:00:00.000Z' }]);
  writeRunLog('run-1', 'job', [
    '{"type":"system","subtype":"init","model":"claude-opus-5-5"}',
    '[scheduler] agentType=dev-lead persona=/p/dev-lead.md model=claude-opus-5-5',
  ].join('\n') + '\n');
  const info = await resolveEffectiveModelInfo({ cwd, agentType: 'dev-lead' });
  expect(info.resolvedModelId).toBeNull();
});

test('a malformed concrete id in the header is refused', async () => {
  writeGlobalPersona('dev-lead', ['model: opus']);
  writeQueueJobs([{ slug: 'job', runId: 'run-1', agentType: 'dev-lead', finishedAt: '2026-11-22T00:00:00.000Z' }]);
  writeRunLog('run-1', 'job', '[scheduler] agentType=dev-lead persona=/p/dev-lead.md model=claude-opus-5\\n"];\n');
  const info = await resolveEffectiveModelInfo({ cwd, agentType: 'dev-lead' });
  expect(info.resolvedModelId).toBeNull();
});

test('transcript: the last assistant line wins over later quoted model text; <synthetic> is never returned', async () => {
  writeGlobalPersona('architect', ['model: opus']);
  writeActiveIndex({
    'epic-1': { id: 'epic-1', claudeSessionId: 'sess-1', agentType: 'architect', createdAt: '2026-11-20T00:00:00.000Z' },
  });
  writeTranscript('sess-1', [
    { type: 'assistant', message: { id: 'msg_1', model: 'claude-opus-5-5', content: [] } },
    { type: 'assistant', message: { id: 'msg_2', model: '<synthetic>', content: [] } },
    { type: 'user', message: { content: 'quoted: "model":"claude-opus-9-bogus" and "model":"claude-opus-5\\n\\"];"' } },
    { type: 'user', message: { content: [{ type: 'tool_result', content: [{ type: 'text', model: 'claude-opus-9-bogus' }] }] }, model: 'claude-opus-9-bogus' },
  ]);
  const info = await resolveEffectiveModelInfo({ cwd, agentType: 'architect' });
  expect(info.resolvedModelId).toBe('claude-opus-5-5');
  expect(info.resolvedFrom).toBe('transcript');
});

test('transcript: only <synthetic> and quoted text gives no evidence', async () => {
  writeGlobalPersona('architect', ['model: opus']);
  writeActiveIndex({
    'epic-1': { id: 'epic-1', claudeSessionId: 'sess-1', agentType: 'architect', createdAt: '2026-11-20T00:00:00.000Z' },
  });
  writeTranscript('sess-1', [
    { type: 'assistant', message: { model: '<synthetic>' } },
    { type: 'user', message: { content: '"model":"claude-opus-5-5"' } },
  ]);
  const info = await resolveEffectiveModelInfo({ cwd, agentType: 'architect' });
  expect(info.resolvedModelId).toBeNull();
});
