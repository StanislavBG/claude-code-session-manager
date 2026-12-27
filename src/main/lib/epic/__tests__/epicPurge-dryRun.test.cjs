/**
 * epicPurge-dryRun.test.cjs — purgeEpic({ dryRun: true }) (lib/epic/epicPurge.cjs).
 *
 * Seeds every artifact kind an Epic leaves behind in a temp ops root + temp
 * ~/.claude + temp scheduler home, then proves the dry run:
 *   - lists every artifact the real purge removes (same kinds, same paths),
 *   - leaves every file byte-for-byte in place (no tombstone, no audit record),
 *   - needs no purge authority (a script may call it), while a real purge still does.
 *
 * Run: timeout 300 npx vitest run src/main/lib/epic/__tests__/epicPurge-dryRun.test.cjs
 */
'use strict';

import { test, expect, beforeEach, afterEach, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const EPIC = 'epic-dry-run';
const OTHER = 'epic-bystander';
const CHAT = 'chat-dry-run';
const OTHER_CHAT = 'chat-bystander';
const MY_IMAGE = 'ab12-my shot (1).png';
const SHARED_IMAGE = 'cd34-shared.png';
const SLUG = '4101-dry-run-thing';
const OTHER_SLUG = '4102-bystander-thing';

let cwd;
let home;
let schedHome;
let savedSchedHome;
let savedHistOverride;
let savedWorktreeRoot;

function freshModules() {
  vi.resetModules();
  return {
    purge: require('../epicPurge.cjs'),
    ops: require('../../opsOwnership.cjs'),
    events: require('../epicEventLog.cjs'),
    outcome: require('../../scheduler/prdOutcomeRecord.cjs'),
    snap: require('../../claude/agentSnapshot.cjs'),
    archived: require('../archivedTranscript.cjs'),
    transcript: require('../../../promptSessionTranscript.cjs'),
    queueStore: require('../../scheduler/queueStore.cjs'),
    schedulerPaths: require('../../scheduler/schedulerPaths.cjs'),
    queueHistory: require('../../scheduler/queueHistory.cjs'),
    jobWorktree: require('../../git/jobWorktree.cjs'),
    encodeCwd: require('../../util/encodeCwd.cjs').encodeCwd,
    needsYou: require('../../feedback-remote/needsYouStore.cjs'),
    reports: require('../chatReportStore.cjs'),
    heldTurns: require('../../scheduler/heldSchedulerTurns.cjs'),
    replies: require('../../feedback-remote/pendingReplies.cjs'),
  };
}

beforeEach(() => {
  cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-dryrun-proj-')));
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-dryrun-home-')));
  schedHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-dryrun-sched-')));
  savedSchedHome = process.env.SM_SCHEDULER_HOME;
  savedHistOverride = process.env.SM_HISTORY_PATH_OVERRIDE;
  savedWorktreeRoot = process.env.SM_WORKTREE_ROOT;
  process.env.SM_SCHEDULER_HOME = schedHome;
  process.env.SM_WORKTREE_ROOT = path.join(schedHome, 'worktrees');
  delete process.env.SM_HISTORY_PATH_OVERRIDE;
  vi.spyOn(os, 'homedir').mockReturnValue(home);
});

afterEach(() => {
  vi.restoreAllMocks();
  if (savedSchedHome === undefined) delete process.env.SM_SCHEDULER_HOME;
  else process.env.SM_SCHEDULER_HOME = savedSchedHome;
  if (savedHistOverride === undefined) delete process.env.SM_HISTORY_PATH_OVERRIDE;
  else process.env.SM_HISTORY_PATH_OVERRIDE = savedHistOverride;
  if (savedWorktreeRoot === undefined) delete process.env.SM_WORKTREE_ROOT;
  else process.env.SM_WORKTREE_ROOT = savedWorktreeRoot;
  for (const d of [cwd, home, schedHome]) fs.rmSync(d, { recursive: true, force: true });
});

/** The folders outside the project that carry a session's or its chat's id, in purge order. */
function chatFolders(...ids) {
  return ids.flatMap((id) => [
    ...['file-history', 'session-env', 'tasks'].map((name) => path.join(home, '.claude', name, id)),
    path.join(process.env.SM_WORKTREE_ROOT, 'artifact-staging', id),
  ]);
}

/** The folders in ~/.claude that carry a job's session id. */
function jobFolders(...ids) {
  return ids.flatMap((id) => chatFolders(id).slice(0, 3));
}

function writeFile(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** Seed one artifact of every kind for EPIC, plus a bystander Epic. */
async function seed(m) {
  const { ops } = m;
  const wtDir = path.join(home, 'gone-worktree', EPIC);
  const mine = await m.snap.writeAgentSnapshot(cwd, { name: 'dev-lead', body: 'dry-run persona' });
  const theirs = await m.snap.writeAgentSnapshot(cwd, { name: 'architect', body: 'other persona' });
  const session = {
    id: EPIC, claudeSessionId: CHAT, title: 't', objective: 'o', cwd,
    status: 'completed', agentSnapshotId: mine.id, worktree: { dir: wtDir },
  };
  const other = { id: OTHER, claudeSessionId: OTHER_CHAT, title: 'x', objective: 'x', cwd, status: 'completed', agentSnapshotId: theirs.id };
  writeFile(ops.opsPath(cwd, 'prompt-sessions', 'active-index.json'), JSON.stringify({
    sessions: { [EPIC]: session, [OTHER]: other },
    events: { [EPIC]: [{ type: 'response', text: 'o' }], [OTHER]: [] },
    tombstones: {},
  }));
  writeFile(ops.opsPath(cwd, 'prompt-sessions', `${EPIC}.json`), JSON.stringify({ session, status: 'completed' }));
  writeFile(ops.opsPath(cwd, 'prompt-sessions', `${OTHER}.json`), JSON.stringify({ session: other, status: 'completed' }));
  m.archived.writeSidecar(cwd, EPIC, '{"text":"transcript"}\n');

  const image = (name) => ops.opsPath(cwd, 'prompt-sessions', 'attachments', name);
  for (const name of [MY_IMAGE, SHARED_IMAGE]) writeFile(image(name), 'png');
  await m.transcript.appendTurn(cwd, EPIC, {
    role: 'user', text: `my words\n\nAttached: ${image(MY_IMAGE)}\nAttached: ${image(SHARED_IMAGE)}`,
  });
  await m.transcript.appendTurn(cwd, OTHER, { role: 'user', text: `other words\n\nAttached: ${image(SHARED_IMAGE)}` });

  const projects = path.join(home, '.claude', 'projects');
  writeFile(path.join(projects, m.encodeCwd(cwd), `${CHAT}.jsonl`), '{"m":1}\n');
  writeFile(path.join(projects, m.encodeCwd(wtDir), `${CHAT}.jsonl`), '{"m":2}\n');
  writeFile(path.join(projects, m.encodeCwd(cwd), CHAT, 'subagents', 'a.jsonl'), '{"m":3}\n');
  writeFile(path.join(projects, m.encodeCwd(cwd), `${OTHER_CHAT}.jsonl`), '{"m":4}\n');

  await m.events.appendEpicEvent(cwd, EPIC, { kind: 'epic.minted', summary: 't' });
  await m.events.appendEpicEvent(cwd, OTHER, { kind: 'epic.minted', summary: 'x' });
  await m.events.appendEpicEvent(cwd, CHAT, { kind: 'epic.minted', summary: 't' });
  await m.events.appendEpicEvent(cwd, OTHER_CHAT, { kind: 'epic.minted', summary: 'x' });
  writeFile(ops.opsPath(cwd, 'prompt-sessions', 'exchanges.jsonl'), [CHAT, OTHER_CHAT]
    .map((sessionId) => `${JSON.stringify({ ts: '2026-01-01T00:00:00Z', sessionId, cwd, prompt: 'p', result: 'r' })}\n`).join(''));
  await m.outcome.writeOutcomeRecord({ cwd, epicId: EPIC, slug: SLUG, verdict: 'completed', appendEvent: async () => {} });
  writeFile(ops.opsPath(cwd, 'scheduler', 'epics', EPIC, 'prds', `${SLUG}.md`), '# t\n');
  writeFile(ops.opsPath(cwd, 'scheduler', 'epics', OTHER, 'prds', `${OTHER_SLUG}.md`), '# x\n');
  writeFile(ops.opsPath(cwd, 'plan-records', EPIC, 'validate.md'), 'v\n');
  writeFile(ops.opsPath(cwd, 'artifacts', EPIC, 'clip.mp4'), 'clip\n');
  writeFile(ops.opsPath(cwd, 'artifacts', EPIC, 'index.json'), JSON.stringify({ version: 1, entries: [{ name: 'clip.mp4', pinned: true }] }));
  writeFile(ops.opsPath(cwd, 'artifacts', OTHER, 'keep.png'), 'other\n');
  writeFile(ops.opsPath(cwd, 'artifacts', CHAT, 'report.md'), 'report\n');
  writeFile(ops.opsPath(cwd, 'artifacts', OTHER_CHAT, 'keep.md'), 'other\n');

  const runs = m.schedulerPaths.runsDir();
  writeFile(path.join(runs, 'run-a', `${SLUG}.log`), 'log\n');
  writeFile(path.join(runs, 'run-a', `${SLUG}.meta.json`), JSON.stringify({ slug: SLUG }));
  writeFile(path.join(runs, 'run-a', `${OTHER_SLUG}.log`), 'other\n');

  writeFile(m.queueStore.projectHistoryPath(cwd), [
    JSON.stringify({ slug: SLUG, epicId: EPIC, status: 'completed' }),
    JSON.stringify({ slug: OTHER_SLUG, epicId: OTHER, status: 'completed' }),
  ].join('\n') + '\n');
  writeFile(m.queueHistory.historyPath(), JSON.stringify({ slug: SLUG, epicId: EPIC, status: 'completed' }) + '\n');
  writeFile(m.queueStore.projectQueuePath(cwd), JSON.stringify({
    jobs: [{ slug: SLUG, epicId: EPIC, status: 'completed', cwd }, { slug: OTHER_SLUG, epicId: OTHER, status: 'completed', cwd }],
  }));

  for (const dir of chatFolders(EPIC, CHAT, OTHER, OTHER_CHAT)) writeFile(path.join(dir, 'a.txt'), 'a\n');
  await m.needsYou.postSessionNote({ cwd, epicId: EPIC, sessionId: CHAT, step: 'my step' });
  await m.needsYou.postSessionNote({ cwd, epicId: OTHER, sessionId: OTHER_CHAT, step: 'other step' });
}

/**
 * Seed the texts kept outside the project folder: a prompt typed in the Terminal view with a
 * pasted text, a report, a held message, and a waiting and a delivered reply, for both sessions;
 * also a reply that another project's session with the same id holds. Returns the files, and
 * `left()`: what each file still holds.
 */
function seedMessages(m) {
  const claude = path.join(home, '.claude');
  const history = path.join(claude, 'history.jsonl');
  const paste = (hash) => path.join(claude, 'paste-cache', `${hash}.txt`);
  const typed = (sessionId, display, contentHash) => `${JSON.stringify({
    display, pastedContents: { 1: { id: 1, type: 'text', contentHash } }, timestamp: 1, project: cwd, sessionId,
  })}\n`;
  const otherLine = typed(OTHER_CHAT, 'other prompt', 'bb22');
  writeFile(history, typed(CHAT, 'my words', 'aa11') + otherLine);
  writeFile(paste('aa11'), 'my words');
  writeFile(paste('bb22'), 'other paste');

  const reply = (replierCwd, yId, message) => m.replies.addPendingReply({
    replierCwd, yId, message, outcome: 'done', appVersionAbove: '1.0.0', thread: { cwd: home, epicId: 'asker', claudeSessionId: 'asker' },
  });
  for (const [epicId, chat, text] of [[EPIC, CHAT, 'my words'], [OTHER, OTHER_CHAT, 'other']]) {
    m.reports.open({ cwd, epicId, sessionId: chat, kind: 'plan-settled', prompt: text, handlerSlug: `handler-${epicId}` });
    m.heldTurns.defer({ tabId: chat, sessionId: chat, cwd, kind: 'plan-settled', prompt: text });
    reply(cwd, epicId, text);
    m.replies.markReplyDelivered(reply(cwd, epicId, text).id, { version: '1.0.1', result: { ok: true } });
  }
  reply(home, EPIC, 'other project');

  const files = {
    history, paste: paste('aa11'), otherPaste: paste('bb22'),
    reports: m.schedulerPaths.chatReportsPath(), heldTurns: m.schedulerPaths.heldSchedulerTurnsPath(), replies: m.replies.ledgerPath(),
  };
  const entries = (file) => JSON.parse(fs.readFileSync(file, 'utf8')).entries;
  const left = () => ({
    history: fs.readFileSync(history, 'utf8'),
    reports: entries(files.reports).map((e) => e.epicId),
    heldTurns: entries(files.heldTurns).map((e) => e.tabId),
    replies: entries(files.replies).map((e) => [e.replierCwd, e.yId, !!e.deliveredAt]),
  });
  const onlyOthers = {
    history: otherLine, reports: [OTHER], heldTurns: [OTHER_CHAT],
    replies: [[cwd, OTHER, false], [cwd, OTHER, true], [home, EPIC, false]],
  };
  return { files, left, onlyOthers };
}

/**
 * Seed what the jobs leave outside the project: both worktree folders, a run with only
 * meta.json, a run in the project folder, an investigation without meta.json, and the
 * same for the other session. Also mission rounds and records, files with no meta.json and
 * an archived PRD's run, and the folders named after a job's session or run. Returns { gone, stay }: paths by purge outcome.
 */
function seedJobs(m) {
  const runs = m.schedulerPaths.runsDir();
  const folder = (dir) => path.join(home, '.claude', 'projects', m.encodeCwd(dir));
  const line = `{"message":"job words"}\n`;
  const places = (slug) => {
    const dir = m.jobWorktree.worktreeDirFor(cwd, slug);
    const hash = path.basename(path.dirname(dir));
    return [folder(dir), folder(`/tmp/session-manager-job-worktrees/${hash}/${slug}`)];
  };
  const session = (dir, id) => {
    const paths = [path.join(folder(dir), `${id}.jsonl`), path.join(folder(dir), id)];
    writeFile(paths[0], line);
    writeFile(path.join(paths[1], 'subagents', 'a.jsonl'), line);
    return paths;
  };
  const run = (runId, name, text) => {
    const file = path.join(runs, runId, name);
    writeFile(file, typeof text === 'string' ? text : JSON.stringify(text));
    return file;
  };
  const probe = (...ids) => ids.map((id) => `[scheduler] investigation starting\n[scheduler] sessionId=${id}\n\n${line}`).join('');

  const gone = { folders: places(SLUG), sessions: [], logs: [], missions: [] };
  const stay = [...places(OTHER_SLUG), ...places(`${SLUG}-b`)];
  for (const dir of [...gone.folders, ...stay]) writeFile(path.join(dir, 'x.jsonl'), gone.folders.includes(dir) ? line : 'other\n');

  // Only meta.json is left.
  gone.logs.push(run('run-old', `${SLUG}.meta.json`, { slug: SLUG, cwd, sessionId: 'job-old' }));
  gone.sessions.push(...session(cwd, 'job-old'));
  // A resumed run in the project folder and in a folder that is not the worktree.
  const elsewhere = path.join(cwd, 'sub');
  gone.logs.push(run('run-in-place', `${SLUG}.meta.json`, { slug: SLUG, cwd, sessionId: 'job-old' }));
  gone.logs.push(run('run-in-place', `${SLUG}.supervisor.json`, { slug: SLUG, cwd, sessionId: 'job-super', execCwd: elsewhere }));
  gone.sessions.push(...session(cwd, 'job-super'), ...session(elsewhere, 'job-super'), ...session(elsewhere, 'job-old'));
  // A run in the worktree: its folder goes whole, no path below it is listed.
  gone.logs.push(run('run-wt', `${SLUG}.meta.json`, { slug: SLUG, cwd, sessionId: 'job-wt' }));
  gone.logs.push(run('run-wt', `${SLUG}.supervisor.json`, { slug: SLUG, cwd, sessionId: 'job-wt', execCwd: m.jobWorktree.worktreeDirFor(cwd, SLUG) }));
  session(m.jobWorktree.worktreeDirFor(cwd, SLUG), 'job-wt');
  // An investigation with two sessions and no meta.json.
  gone.logs.push(run('run-probe', `${SLUG}.investigation.log`, probe('probe-1', 'probe-2')));
  gone.logs.push(run('run-probe', `${SLUG}.investigation.supervisor.json`, { kind: 'investigation', cwd, sessionId: null }));
  gone.sessions.push(...session(cwd, 'probe-1'), ...session(cwd, 'probe-2'));

  // The other session's job, and a run of the same slug in another project.
  stay.push(run('run-probe', `${OTHER_SLUG}.investigation.log`, '[scheduler] sessionId=other-probe\n'));
  stay.push(run('run-old', `${OTHER_SLUG}.meta.json`, { slug: OTHER_SLUG, cwd, sessionId: 'other-job' }));
  for (const id of ['other-probe', 'other-job', 'foreign-job', 'foreign-probe']) {
    const file = path.join(folder(cwd), `${id}.jsonl`);
    writeFile(file, 'other\n');
    stay.push(file);
  }
  stay.push(run('run-foreign', `${SLUG}.meta.json`, { slug: SLUG, cwd: home, sessionId: 'foreign-job' }));
  stay.push(run('run-foreign', `${SLUG}.log`, 'other\n'));
  stay.push(run('run-foreign', `${SLUG}.investigation.log`, '[scheduler] sessionId=foreign-probe\n'));

  // Mission rounds: their files, their sessions, and the mission's own record.
  for (const [base, id] of [['round-1', 'round-one'], ['round-1.2', 'round-twice'], ['round-2-lost-session', 'round-lost']]) {
    gone.logs.push(run('run-mission', `${SLUG}.${base}.log`, line));
    gone.logs.push(run('run-mission', `${SLUG}.${base}.meta.json`, { slug: SLUG, cwd, sessionId: id }));
    gone.sessions.push(...session(cwd, id));
  }
  const mission = (epicId, slug) => m.ops.opsPath(cwd, 'scheduler', 'missions', epicId, slug, 'rounds', '1', 'notes.md');
  writeFile(mission(EPIC, SLUG), line);
  gone.missions.push(m.ops.opsPath(cwd, 'scheduler', 'missions', EPIC));
  writeFile(mission(OTHER, OTHER_SLUG), 'other\n');
  stay.push(mission(OTHER, OTHER_SLUG));
  // Files with no meta.json beside them; other slugs and the batch report in that folder stay.
  for (const name of [`${SLUG}.log`, `${SLUG}.verdicts.json`, `${SLUG}.uncommitted.patch.tmp-1-2-x`, `root-cause-${SLUG}.md`]) {
    gone.logs.push(run('run-no-meta', name, line));
  }
  for (const name of [`${SLUG}-b.log`, `${SLUG}-b.meta.json`, `root-cause-${SLUG}-b.md`, `${SLUG}.b.log`, `${SLUG}.b.meta.json`,
    `${SLUG}.b.round-1.meta.json`, `${SLUG}`, `${OTHER_SLUG}.log`, 'definition-of-done-ab12.md', '.dod-watermark.json']) {
    stay.push(run('run-no-meta', name, 'other\n'));
  }
  // Archived PRDs that only their files name; one slug holds a dot and starts with the other.
  for (const [i, slug] of ['4009-archived', '4009-archived.v2'].entries()) {
    writeFile(m.ops.opsPath(cwd, 'scheduler', 'epics', EPIC, 'prds-archived', ...['2026-01-01', 'deep'].slice(i), `${slug}.md`), line);
    gone.folders.push(...places(slug));
    for (const dir of places(slug)) writeFile(path.join(dir, 'x.jsonl'), line);
    gone.logs.push(run('run-archived', `${slug}.outcome.json`, line));
  }
  // Only a round record names the other project.
  stay.push(run('run-foreign-round', `${SLUG}.meta.json`, { slug: SLUG, cwd, sessionId: 'foreign-job' }));
  stay.push(run('run-foreign-round', `${SLUG}.round-1.meta.json`, { slug: SLUG, cwd: home, sessionId: 'foreign-probe' }));
  stay.push(run('run-foreign-round', `${SLUG}.round-1.log`, 'other\n'));
  stay.push(run('run-foreign-round', `root-cause-${SLUG}.md`, 'other\n'));
  // Folders named after a job's session id. 'job-old' is in two runs.
  gone.jobFolders = jobFolders('job-old', 'job-super', 'job-wt', 'probe-1', 'probe-2', 'round-one', 'round-twice', 'round-lost');
  const keptFolders = jobFolders('other-probe', 'other-job', 'foreign-job', 'foreign-probe');
  // Staging folders: one run still has its files, the others are gone; one run is another project's.
  const staged = (name) => path.join(process.env.SM_WORKTREE_ROOT, 'artifact-staging', name);
  const [here, removed, foreign] = ['2026-12-19T17-36-27-083Z', '2026-12-18T01-02-03-004Z', '2026-12-17T01-02-03-004Z'];
  gone.logs.push(run(here, `${SLUG}.meta.json`, { slug: SLUG, cwd }));
  stay.push(run(foreign, `${SLUG}.meta.json`, { slug: SLUG, cwd: home }));
  gone.jobFolders.push(...[`${here}-${SLUG}`, `${removed}-${SLUG}`, `${removed}-4009-archived`, `${removed}-4009-archived.v2`].map(staged));
  keptFolders.push(...[`${foreign}-${SLUG}`, `${here}-${SLUG}-b`, `${here}-x-${SLUG}`, `${here}-${OTHER_SLUG}`, `${here}${SLUG}`,
    `x${here}-${SLUG}`, `run-a-${SLUG}`, SLUG, here, '0b0e7c1e-1111-4222-8333-444455556666'].map(staged));
  for (const dir of gone.jobFolders) writeFile(path.join(dir, 'sub', 'a.txt'), line);
  for (const dir of keptFolders) writeFile(path.join(dir, 'a.txt'), 'other\n');
  stay.push(...keptFolders);
  return { gone, stay };
}

/** Every file + dir under the temp roots, with content + mtime for files. */
function snapshotTree() {
  const out = new Map();
  const walk = (dir) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { out.set(p, 'dir'); walk(p); } else if (e.isFile()) {
        out.set(p, `${fs.statSync(p).mtimeMs}:${fs.readFileSync(p).toString('base64')}`);
      }
    }
  };
  for (const d of [cwd, home, schedHome]) walk(d);
  return out;
}

const sortArtifacts = (list) => [...list].sort((a, b) => (a.kind + a.path).localeCompare(b.kind + b.path));

test('dry run lists every artifact kind the real purge removes and leaves every file in place', async () => {
  const m = freshModules();
  await seed(m);
  const jobs = seedJobs(m);
  const messages = seedMessages(m);
  const before = snapshotTree();

  const dry = await m.purge.purgeEpic({ cwd, epicId: EPIC, dryRun: true });
  expect(dry.ok).toBe(true);
  expect(dry.dryRun).toBe(true);
  expect(dry.removed).toEqual([]);

  // Nothing written, nothing deleted: same files, same bytes, same mtimes; no audit log.
  expect(snapshotTree()).toEqual(before);
  expect(fs.existsSync(m.schedulerPaths.auditLogPath())).toBe(false);
  const index = JSON.parse(fs.readFileSync(m.ops.opsPath(cwd, 'prompt-sessions', 'active-index.json'), 'utf8'));
  expect(index.tombstones[EPIC]).toBeUndefined();
  expect(index.sessions[EPIC]).toBeDefined();

  // Every kind is present (the seed has one of each), counts add up.
  const kinds = new Set(dry.artifacts.map((a) => a.kind));
  for (const k of m.purge.PURGE_ARTIFACT_KINDS) expect(kinds.has(k), k).toBe(true);
  expect(Object.keys(dry.counts).sort()).toEqual([...m.purge.PURGE_ARTIFACT_KINDS].sort());
  for (const k of m.purge.PURGE_ARTIFACT_KINDS) {
    expect(dry.counts[k]).toBe(dry.artifacts.filter((a) => a.kind === k).length);
  }
  expect(dry.total).toBe(dry.artifacts.length);
  for (const a of dry.artifacts) expect(fs.existsSync(a.path), a.path).toBe(true);
  const listed = (kind) => dry.artifacts.filter((a) => a.kind === kind).map((a) => a.path);
  expect(listed('exchange-rows')).toEqual([m.ops.opsPath(cwd, 'prompt-sessions', 'exchanges.jsonl')]);
  expect(listed('conversation')).toEqual([
    m.transcript.transcriptPathFor(cwd, EPIC), m.transcript.transcriptMarkdownPathFor(cwd, EPIC),
  ]);
  expect(listed('pasted-image')).toEqual([m.ops.opsPath(cwd, 'prompt-sessions', 'attachments', MY_IMAGE)]);
  for (const [kind, ns] of [['event-log', 'events'], ['artifacts', 'artifacts']]) {
    expect(listed(kind)).toEqual([m.ops.opsPath(cwd, ns, EPIC), m.ops.opsPath(cwd, ns, CHAT)]);
  }
  expect(listed('chat-folder')).toEqual(chatFolders(EPIC, CHAT));
  expect(listed('home-note')).toEqual([m.schedulerPaths.needsYouPath()]);
  expect(listed('prompt-history')).toEqual([messages.files.history]);
  expect(listed('pasted-text')).toEqual([messages.files.paste]);
  expect(listed('scheduler-messages')).toEqual([messages.files.reports, messages.files.heldTurns]);
  expect(listed('held-replies')).toEqual([messages.files.replies]);
  // Each path once, also when two runs share a session id.
  expect(listed('job-transcript').sort()).toEqual([...jobs.gone.folders, ...jobs.gone.sessions].sort());
  expect(listed('run-log').sort()).toEqual([...jobs.gone.logs, ...[`${SLUG}.log`, `${SLUG}.meta.json`].map((n) => path.join(m.schedulerPaths.runsDir(), 'run-a', n))].sort());
  expect(listed('mission-record')).toEqual(jobs.gone.missions);
  expect(listed('job-folder').sort()).toEqual([...jobs.gone.jobFolders].sort());
  for (const p of jobs.stay) expect(dry.artifacts.some((a) => a.path === p), p).toBe(false);
  // The bystander's artifacts are never listed.
  expect(dry.artifacts.some((a) => a.path.includes(OTHER) || a.path.includes(OTHER_CHAT) || a.path.includes(OTHER_SLUG))).toBe(false);

  // The real purge removes exactly what the dry run listed.
  const real = await m.purge.purgeEpic({ cwd, epicId: EPIC, authority: m.purge.PURGE_AUTHORITY_IPC });
  expect(real.ok).toBe(true);
  expect(real.dryRun).toBe(false);
  expect(sortArtifacts(real.artifacts)).toEqual(sortArtifacts(dry.artifacts));
  expect(real.counts).toEqual(dry.counts);
  expect([...real.removed].sort()).toEqual(dry.artifacts.map((a) => a.path).sort());
  const rewritten = ['history-rows', 'exchange-rows', 'home-note', 'prompt-history', 'scheduler-messages', 'held-replies', 'index-row'];
  for (const a of dry.artifacts) {
    if (rewritten.includes(a.kind)) continue;
    expect(fs.existsSync(a.path), a.path).toBe(false);
  }
  for (const p of [...jobs.stay, ...chatFolders(OTHER, OTHER_CHAT)]) expect(fs.existsSync(p), p).toBe(true);
  expect((await m.needsYou.listNeedsYou()).map((it) => it.title)).toEqual(['other step']);
  expect(messages.left()).toEqual(messages.onlyOthers);
  expect(fs.existsSync(messages.files.otherPaste)).toBe(true);
});

test('dry run without any folder of a job or chat lists none and creates none', async () => {
  const m = freshModules();
  await seed(m);
  seedJobs(m);
  for (const dir of chatFolders(EPIC).map((d) => path.dirname(d))) fs.rmSync(dir, { recursive: true });
  const before = snapshotTree();
  const dry = await m.purge.purgeEpic({ cwd, epicId: EPIC, dryRun: true });
  expect(dry.counts['job-folder']).toBe(0);
  expect(dry.counts['chat-folder']).toBe(0);
  expect(snapshotTree()).toEqual(before);
});

test('dry run needs no authority; a real purge still refuses without it', async () => {
  const m = freshModules();
  await seed(m);
  const dry = await m.purge.purgeEpic({ cwd, epicId: EPIC, dryRun: true, authority: 'script' });
  expect(dry.ok).toBe(true);
  for (const dryRun of [false, 'true', 1, undefined]) {
    const res = await m.purge.purgeEpic({ cwd, epicId: EPIC, dryRun, authority: 'script' });
    expect(res.ok).toBe(false);
    expect(res.code).toBe('not_human');
  }
  expect(fs.existsSync(m.ops.opsPath(cwd, 'prompt-sessions', `${EPIC}.json`))).toBe(true);
});

test('dry run of an unknown Epic lists nothing and writes nothing', async () => {
  const m = freshModules();
  await seed(m);
  const before = snapshotTree();
  const dry = await m.purge.purgeEpic({ cwd, epicId: 'epic-never-existed', dryRun: true });
  expect(dry.ok).toBe(true);
  expect(dry.total).toBe(0);
  expect(snapshotTree()).toEqual(before);
});

test('dry run still refuses an unsafe id', async () => {
  const m = freshModules();
  const res = await m.purge.purgeEpic({ cwd, epicId: '../x', dryRun: true });
  expect(res.code).toBe('invalid_epic_id');
});
