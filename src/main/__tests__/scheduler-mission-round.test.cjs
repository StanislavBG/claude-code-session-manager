/**
 * scheduler-mission-round.test.cjs — executeJob's mission case, driven with a
 * stub `claude`: round 1, a resumed round, a restart round, the log rename
 * between rounds, and an ordinary job that sees none of it.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/scheduler-mission-round.test.cjs
 */

'use strict';

import { test, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const claudeStub = require('../../../tests/helpers/claudeStub.cjs');
const { buildFirstRoundSection, buildNextRoundPrompt, buildRestartPrompt } = require('../lib/scheduler/missionPrompts.cjs');

const PRD_BODY = 'Draw the poster of the northern lights.';
const DIGEST_MARK = 'earlier talk about the poster';
const FINISH_MARK = '# SCHEDULER FINISH PROTOCOL';
const EPIC = 'mission-epic';
const BRIEF = {
  outcome: 'A poster that stops people.',
  qualities: [{ id: 'craft', name: 'Craft', guide: 'Clean lines.', pass: 8 }],
  maxRounds: 3,
};
const ROUNDS = [{ round: 1, scores: { craft: 5 }, total: 5, fixes: ['Fix the sky.'] }];
const BEST = { total: 5, round: 1 };

let tmpHome;
let scheduler;
let dir;
let env;
const savedEnv = {};

const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8' });

beforeAll(() => {
  for (const k of ['HOME', 'SM_CLAUDE_BIN', 'SM_JOB_SANDBOX', 'SM_MISSION_EVIDENCE_DIR']) savedEnv[k] = process.env[k];
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-mission-home-'));
  process.env.HOME = tmpHome;
  process.env.SM_JOB_SANDBOX = '0';
  fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
  scheduler = require('../scheduler.cjs');
});

afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

beforeEach(() => {
  // A value leaked into the app's own env must never reach an ordinary job.
  process.env.SM_MISSION_EVIDENCE_DIR = '/leaked';
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-mission-run-')));
  const main = path.join(dir, 'main');
  const top = path.join(dir, 'wt');
  const launch = path.join(top, 'app');
  const runDir = fs.mkdtempSync(path.join(tmpHome, '.claude', 'run-'));
  fs.mkdirSync(launch, { recursive: true });
  git(['init', '-q'], top);
  fs.writeFileSync(path.join(launch, 'a.txt'), 'a\n');
  git(['add', '-A'], top);
  git(['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'x'], top);

  const slug = `6522-mission-${process.pid}`;
  const prds = path.join(main, 'session-manager-operations', 'scheduler', 'epics', EPIC, 'prds');
  fs.mkdirSync(prds, { recursive: true });
  fs.writeFileSync(path.join(prds, `${slug}.md`), PRD_BODY);

  const seen = path.join(dir, 'seen.jsonl');
  process.env.SM_CLAUDE_BIN = claudeStub.writeClaudeStub({ body: `
    const fs = require('fs');
    const dir = process.env.SM_MISSION_EVIDENCE_DIR;
    fs.appendFileSync(${JSON.stringify(seen)}, JSON.stringify({
      argv: process.argv.slice(2), cwd: process.cwd(), prompt: readPrompt(),
      missionEnv: Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('SM_MISSION_'))),
      evidenceExists: Boolean(dir) && fs.existsSync(dir),
    }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'ok' }) + '\\n');
  ` });
  env = { main, top, launch, runDir, slug, seen, evidenceDir: path.join(top, '.sm-mission', 'evidence') };
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(env.runDir, { recursive: true, force: true });
});

async function run({ mission = BRIEF, target = null, reviewBase } = {}) {
  const job = { slug: env.slug, cwd: env.main, epicId: EPIC, ...(mission ? { mission } : {}) };
  const result = await scheduler.executeJob(job, env.runDir, env.main, () => Promise.resolve(), env.launch, target, null, null, null, true, null, env.top, reviewBase);
  expect(result.exitCode).toBe(0);
  const calls = fs.readFileSync(env.seen, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return { result, call: calls.at(-1) };
}

/** Gives the Epic a session with a goal, so a fresh prompt carries a digest. */
function seedDigest() {
  const sessions = path.join(env.main, 'session-manager-operations', 'prompt-sessions');
  fs.mkdirSync(sessions, { recursive: true });
  const session = { id: EPIC, claudeSessionId: EPIC, goalText: DIGEST_MARK, status: 'active' };
  fs.writeFileSync(path.join(sessions, 'active-index.json'), JSON.stringify({ sessions: { [EPIC]: session } }));
}

const argAfter = (argv, flag) => argv[argv.indexOf(flag) + 1];
const firstSection = () => buildFirstRoundSection({ brief: BRIEF, evidenceDir: env.evidenceDir });
const logText = (name) => fs.readFileSync(path.join(env.runDir, name), 'utf8');
const resultEvents = (name) => logText(name).split('\n').filter((l) => l.startsWith('{') && l.includes('"type":"result"')).length;

test('round 1: the mission section ends the prompt and the evidence folder is ready and ignored', async () => {
  const { call } = await run();
  expect(call.prompt.trimEnd().endsWith(firstSection())).toBe(true);
  expect(call.prompt.indexOf(FINISH_MARK)).toBeGreaterThan(call.prompt.indexOf(PRD_BODY));
  expect(call.prompt.indexOf('## Mission')).toBeGreaterThan(call.prompt.indexOf(FINISH_MARK));
  expect(call.missionEnv).toEqual({ SM_MISSION_EVIDENCE_DIR: env.evidenceDir });
  expect(call.evidenceExists).toBe(true);
  expect(call.argv).toContain('--session-id');
  expect(fs.readFileSync(path.join(env.top, '.sm-mission', '.gitignore'), 'utf8').trim()).toBe('*');
  fs.writeFileSync(path.join(env.evidenceDir, 'shot.png'), 'x');
  expect(git(['status', '--porcelain', '--', '.sm-mission'], env.top)).toBe('');
});

test.each([false, true])('a linked mission folder is replaced, nothing is written through it (evidence only: %s)', async (evidenceOnly) => {
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(path.join(outside, 'evidence'), { recursive: true });
  const root = path.join(env.top, '.sm-mission');
  if (evidenceOnly) {
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(dir, 'other'), 'keep');
    fs.symlinkSync(path.join(dir, 'other'), path.join(root, '.gitignore'));
    fs.symlinkSync(path.join(outside, 'evidence'), env.evidenceDir);
  } else fs.symlinkSync(outside, root);
  await run();
  for (const d of [root, env.evidenceDir]) expect(fs.lstatSync(d).isDirectory()).toBe(true);
  expect(fs.readdirSync(outside, { recursive: true })).toEqual(['evidence']);
  if (evidenceOnly) expect(fs.readFileSync(path.join(dir, 'other'), 'utf8')).toBe('keep');
  expect(fs.readFileSync(path.join(root, '.gitignore'), 'utf8')).toBe('*\n');
});

/** Puts a project note in the main checkout; the worktree never gets it. */
function writeNote(id, text) {
  const file = path.join(env.main, '.claude', 'craft', `${id}.md`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  require('../config.cjs').addAllowedRoot(env.main);
  return file;
}

test('round 1: the craft notes follow the brief, the project one read from the project folder', async () => {
  writeNote('posters', 'Big shapes first.');
  const { call } = await run({ mission: { ...BRIEF, craft: ['game-3d-assets', 'posters'] } });
  const brief = call.prompt.indexOf(BRIEF.outcome);
  expect(call.prompt.indexOf('Names are contracts')).toBeGreaterThan(brief);
  expect(call.prompt.indexOf('Big shapes first.')).toBeGreaterThan(brief);
  expect(call.prompt).not.toContain('could not be loaded');
});

test('round 1: a note deleted after create costs the note, not the round', async () => {
  fs.rmSync(writeNote('posters', 'Big shapes first.'));
  const { call } = await run({ mission: { ...BRIEF, craft: ['posters', 'game-3d-assets'] } });
  expect(call.prompt).toContain('craft note `posters` could not be loaded (not found)');
  expect(call.prompt).toContain('Names are contracts');
  expect(logText(`${env.slug}.log`)).toContain('craft note "posters" not loaded: not found');
});

test('a resumed round: same session, same folder, only the given prompt, and a log of its own', async () => {
  const first = await run();
  const prompt = buildNextRoundPrompt({ brief: BRIEF, rounds: ROUNDS, best: BEST, evidenceDir: env.evidenceDir });
  const { result, call } = await run({ target: { missionRound: 2, sessionId: first.result.sessionId, prompt } });

  expect(call.prompt.trimEnd()).toBe(prompt);
  expect(argAfter(call.argv, '--resume')).toBe(first.result.sessionId);
  expect(call.argv).not.toContain('--session-id');
  expect(result.sessionId).toBe(first.result.sessionId);
  expect(call.cwd).toBe(env.launch);
  expect(first.call.cwd).toBe(env.launch);
  expect(call.missionEnv).toEqual({ SM_MISSION_EVIDENCE_DIR: env.evidenceDir });

  expect(resultEvents(`${env.slug}.log`)).toBe(1);
  expect(resultEvents(`${env.slug}.round-1.log`)).toBe(1);
  expect(JSON.parse(logText(`${env.slug}.round-1.meta.json`)).exitCode).toBe(0);
  expect(JSON.parse(logText(`${env.slug}.meta.json`)).exitCode).toBe(0);
});

test('a restart round: a new session with the full first-run prompt, then the restart text', async () => {
  seedDigest();
  const first = await run();
  const prompt = buildRestartPrompt({ brief: BRIEF, rounds: ROUNDS, best: BEST, notes: 'The sky was too dark.', evidenceDir: env.evidenceDir });
  const { result, call } = await run({ target: { missionRestart: true, missionRound: 2, sessionId: first.result.sessionId, prompt } });

  expect(call.argv).not.toContain('--resume');
  expect(result.sessionId).not.toBe(first.result.sessionId);
  expect(argAfter(call.argv, '--session-id')).toBe(result.sessionId);
  expect(call.prompt.startsWith(PRD_BODY)).toBe(true);
  expect(call.prompt).toContain(FINISH_MARK);
  expect(call.prompt).toContain(DIGEST_MARK);
  expect(call.prompt.trimEnd().endsWith(`${firstSection()}\n\n${prompt}`)).toBe(true);
  expect(call.prompt.indexOf('## Mission')).toBeGreaterThan(call.prompt.indexOf(FINISH_MARK));
  expect(call.cwd).toBe(env.launch);
  expect(resultEvents(`${env.slug}.log`)).toBe(1);
  expect(resultEvents(`${env.slug}.round-1.log`)).toBe(1);
});

test('the review base: the given commit in round 1 and in a restart round, else HEAD at the start', async () => {
  const start = git(['rev-parse', 'HEAD'], env.top).trim();
  git(['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'round 1'], env.top);
  const head = git(['rev-parse', 'HEAD'], env.top).trim();
  const target = { missionRestart: true, missionRound: 2, prompt: 'go on' };
  for (const [opts, base] of [[{ reviewBase: start }, start], [{ reviewBase: start, target }, start], [{ mission: null }, head]]) {
    const { call } = await run(opts);
    expect(call.prompt).toContain(`/code-review medium --fix git diff ${base} plus untracked files`);
    if (base === start) expect(call.prompt).not.toContain(head);
  }
});

test('rotateMissionRoundFiles: renames both files, skips missing ones, never overwrites a kept round', () => {
  const put = (name, text) => fs.writeFileSync(path.join(env.runDir, name), text);
  expect(scheduler.rotateMissionRoundFiles(env.runDir, 'm', 1)).toEqual([]);
  put('m.log', 'one');
  put('m.meta.json', '{"n":1}');
  put('m.supervisor.json', '{}');
  scheduler.rotateMissionRoundFiles(env.runDir, 'm', 1);
  put('m.log', 'again');
  scheduler.rotateMissionRoundFiles(env.runDir, 'm', 1);
  expect(fs.readdirSync(env.runDir).sort()).toEqual(['m.round-1.2.log', 'm.round-1.log', 'm.round-1.meta.json', 'm.supervisor.json']);
  expect(logText('m.round-1.log')).toBe('one');
  expect(logText('m.round-1.2.log')).toBe('again');
});

test('a job without a mission: no section, no SM_MISSION_ variable, no .sm-mission folder', async () => {
  const { call } = await run({ mission: null });
  expect(call.prompt).toContain(PRD_BODY);
  expect(call.prompt).toContain(FINISH_MARK);
  expect(call.prompt).not.toContain('## Mission');
  expect(call.prompt).not.toContain('.sm-mission');
  expect(call.missionEnv).toEqual({});
  expect(fs.existsSync(path.join(env.top, '.sm-mission'))).toBe(false);
});
