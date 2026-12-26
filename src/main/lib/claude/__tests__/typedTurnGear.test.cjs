'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isPersonTurn, personHasTyped, typedTurnSnapshot } = require('../typedTurnGear.cjs');
const { appendEpicEvent } = require('../../epic/epicEventLog.cjs');
const { shippedMissionsDir } = require('../../persona-macro/missionLibrary.cjs');

function setup({ sm } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ttg-'));
  const cwd = path.join(root, 'proj');
  const globalDir = path.join(root, 'agents');
  const projectMissions = path.join(cwd, '.claude', 'missions');
  for (const d of [cwd, globalDir, projectMissions]) fs.mkdirSync(d, { recursive: true });
  if (sm !== undefined) fs.writeFileSync(path.join(globalDir, 'sm.md'), sm);
  return { root, cwd, globalDir, projectMissions, deps: { globalDir, missionsDir: shippedMissionsDir(), validatePath: (p) => p } };
}
const snap = (o) => ({ name: 'demo-video-builder', gearBindsChat: true, loadout: 'equipped', tools: ['Read', 'mcp__session-manager-scheduler__project_video_write', 'mcp__other__a'], mcpServers: ['session-manager-scheduler'], packs: [], ...o });

test('isPersonTurn', () => {
  expect(isPersonTurn({ origin: 'human' })).toBe(true);
  expect(isPersonTurn({ origin: 'question-reply' })).toBe(true);
  expect(isPersonTurn({ origin: 'external', relay: 'web-remote' })).toBe(true);
  for (const o of [{ origin: 'scheduler' }, { origin: 'inbound-proposal' }, { origin: 'external' }, { origin: 'external', relay: 'admin-api' }, {}]) expect(isPersonTurn(o)).toBe(false);
  expect(isPersonTurn()).toBe(false);
});

test('personHasTyped', async () => {
  const { cwd } = setup();
  expect(personHasTyped({ cwd, sessionId: 'e1' })).toBe(false);
  expect(personHasTyped({ cwd, sessionId: '../x' })).toBe(false);
  await appendEpicEvent(cwd, 'e1', { kind: 'human.message' });
  expect(personHasTyped({ cwd, sessionId: 'e1' })).toBe(true);
  const { opsPath } = require('../../opsOwnership.cjs');
  const file = opsPath(cwd, 'events', 'e2', 'events.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"kind":"human.message"\nhuman.message garbage\n{"kind":"other"}\n');
  expect(personHasTyped({ cwd, sessionId: 'e2' })).toBe(false);
});

test('personHasTyped with two ids: the session log, the older chat-id log, no matching session', async () => {
  const { cwd } = setup();
  const typed = (epicId, sessionId) => personHasTyped({ cwd, sessionId, epicId });
  expect(typed('session-1', 'chat-1')).toBe(false);
  await appendEpicEvent(cwd, 'session-1', { kind: 'human.message' });
  expect(typed('session-1', 'chat-1')).toBe(true);
  // Typed before the chat used the session's id; the session's log has other events only.
  await appendEpicEvent(cwd, 'chat-2', { kind: 'human.message' });
  await appendEpicEvent(cwd, 'session-2', { kind: 'job.needs_input' });
  expect(typed('session-2', 'chat-2')).toBe(true);
  // No matching session: the caller passes the chat id for both.
  expect(typed('chat-3', 'chat-3')).toBe(false);
  await appendEpicEvent(cwd, 'chat-3', { kind: 'human.message' });
  expect(typed('chat-3', 'chat-3')).toBe(true);
  // An unsafe id is skipped; the other one still counts.
  expect(typed('../x', 'chat-3')).toBe(true);
  expect(typed('session-1', '../x')).toBe(true);
  expect(typed('../x', '../y')).toBe(false);
});

test('widens a shipped mission, drops narrow scheduler tools, no mutation', () => {
  const { cwd, deps } = setup();
  const input = snap({});
  const copy = JSON.parse(JSON.stringify(input));
  const out = typedTurnSnapshot(input, { cwd, deps });
  expect(input).toEqual(copy);
  expect(out).not.toBe(input);
  expect(out.loadout).toBe('equipped');
  expect(out.mcpServers).toContain('session-manager-scheduler');
  expect(out.packs).toContain('session-manager-dev');
  for (const t of ['Read', 'Bash', 'WebFetch', 'WebSearch', 'mcp__other__a']) expect(out.tools).toContain(t);
  expect(out.tools.some((t) => t.startsWith('mcp__session-manager-scheduler__'))).toBe(false);
  expect(new Set(out.tools).size).toBe(out.tools.length);
  expect(typedTurnSnapshot(snap({ loadout: 'bare', tools: [] }), { cwd, deps }).loadout).toBe('equipped');
});

test('unchanged when not a mission or gates fail', () => {
  const { cwd, deps, globalDir } = setup();
  for (const s of [snap({ name: 'kiln-evaluator' }), snap({ name: 'sm' }), snap({ gearBindsChat: false }), snap({ loadout: 'unbound' }), snap({ loadout: 'undecided' })]) {
    expect(typedTurnSnapshot(s, { cwd, deps })).toBe(s);
  }
  // global agent shadowing a project mission name is not widened
  fs.writeFileSync(path.join(globalDir, 'my-m.md'), '---\nname: my-m\ntools: Read\n---\nx');
  fs.mkdirSync(path.join(cwd, '.claude', 'missions'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.claude', 'missions', 'my-m.md'), '---\nname: my-m\ntools: Read\n---\nx');
  const s = snap({ name: 'my-m' });
  expect(typedTurnSnapshot(s, { cwd, deps })).toBe(s);
  expect(typedTurnSnapshot(null, { cwd, deps })).toBe(null);
});

test('same object back when widening throws', () => {
  const { cwd, deps } = setup();
  const s = snap({});
  let reads = 0;
  Object.defineProperty(s, 'tools', { enumerable: true, get() { reads += 1; throw new Error('x'); } });
  expect(typedTurnSnapshot(s, { cwd, deps })).toBe(s);
  expect(reads).toBe(1); // got past the gates, into the widening
});

test('widens a mission that exists only in the project', () => {
  const { cwd, deps, projectMissions } = setup();
  fs.writeFileSync(path.join(projectMissions, 'only-here.md'), '---\nname: only-here\ntools: Read\n---\nx');
  const input = snap({ name: 'only-here', loadout: 'bare', tools: ['Read'], mcpServers: [] });
  const copy = structuredClone(input);
  const out = typedTurnSnapshot(input, { cwd, deps });
  expect(out).not.toBe(input);
  expect(input).toEqual(copy);
  expect(out.loadout).toBe('equipped');
  for (const t of ['Read', 'Bash', 'WebFetch', 'WebSearch']) expect(out.tools).toContain(t);
  expect(out.packs).toContain('session-manager-dev');
});

test('sm gear: unbound or missing installed sm falls back to bundled', () => {
  for (const sm of ['---\nname: sm\ntools: *\n---\nx', undefined]) {
    const { cwd, deps } = setup({ sm });
    const out = typedTurnSnapshot(snap({}), { cwd, deps });
    expect(out.tools).toContain('WebSearch');
    expect(out.packs).toContain('session-manager-dev');
  }
});

test('installed equipped sm supplies the gear', () => {
  const { cwd, deps } = setup({ sm: '---\nname: sm\ntools: Read, Grep\nmcpServers: session-manager-scheduler\npacks: custom-pack\n---\nx' });
  const out = typedTurnSnapshot(snap({}), { cwd, deps });
  expect(out.packs).toContain('custom-pack');
  expect(out.tools).not.toContain('WebSearch');
});
