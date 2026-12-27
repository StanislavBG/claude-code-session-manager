/**
 * epicPurge.test.cjs — the human-only Epic purge (lib/epic/epicPurge.cjs).
 *
 * Seeds every artifact an Epic leaves behind (Epic JSON + index row, archived
 * transcript, conversation file, pasted images, CLI JSONL, run logs, event log, outcome records, PRD sources,
 * agent snapshot, history rows, exchanges, folders named after its chat) in a temp ops root + temp ~/.claude + temp
 * scheduler home, purges, and proves no file anywhere still holds the Epic's
 * title, objective, transcript or published text.
 *
 * Run: timeout 300 npx vitest run src/main/lib/epic/__tests__/epicPurge.test.cjs
 */
'use strict';

import { test, expect, beforeEach, afterEach, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const EPIC = 'epic-purge-me';
const OTHER = 'epic-keep-me';
const CHAT = 'chat-of-purge-me';
const OTHER_CHAT = 'chat-of-keep-me';
const TITLE = 'Zebra-Quantum-Title-7f3a';
const OBJECTIVE = 'Objective-Marmalade-Secret-91bc';
const TRANSCRIPT = 'Transcript-Hidden-Words-55de';
const PUBLISHED = 'Published-File-Words-c3d8';
const MESSAGE = 'Typed-Message-Words-a7e2';
const MY_IMAGE = 'ab12-my shot (1).png';
const SHARED_IMAGE = 'cd34-shared.png';
const SLUG = '4001-purge-me-thing';
const OTHER_SLUG = '4002-keep-me-thing';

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
  cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-purge-proj-')));
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-purge-home-')));
  schedHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-purge-sched-')));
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

/** Seed every artifact for EPIC plus a control set for OTHER. Returns paths to check. */
async function seed(m, { jobStatus = 'completed', chatId = CHAT } = {}) {
  const { ops } = m;
  const wtDir = path.join(home, 'gone-worktree', EPIC);

  const mine = await m.snap.writeAgentSnapshot(cwd, { name: 'dev-lead', body: `persona for ${TITLE}` });
  const theirs = await m.snap.writeAgentSnapshot(cwd, { name: 'architect', body: 'other persona' });

  const session = {
    id: EPIC, claudeSessionId: chatId, title: TITLE, objective: OBJECTIVE, cwd,
    status: 'completed', agentSnapshotId: mine.id, worktree: { dir: wtDir },
  };
  const other = {
    id: OTHER, claudeSessionId: OTHER_CHAT, title: 'Other title', objective: 'other', cwd,
    status: 'completed', agentSnapshotId: theirs.id,
  };
  writeFile(ops.opsPath(cwd, 'prompt-sessions', 'active-index.json'), JSON.stringify({
    sessions: { [EPIC]: session, [OTHER]: other },
    events: { [EPIC]: [{ type: 'response', text: OBJECTIVE }], [OTHER]: [{ type: 'response', text: 'x' }] },
    tombstones: {},
  }));
  writeFile(ops.opsPath(cwd, 'prompt-sessions', `${EPIC}.json`), JSON.stringify({ session, status: 'completed' }));
  writeFile(ops.opsPath(cwd, 'prompt-sessions', `${OTHER}.json`), JSON.stringify({ session: other, status: 'completed' }));

  m.archived.writeSidecar(cwd, EPIC, `{"text":"${TRANSCRIPT}"}\n`);

  const image = (name) => ops.opsPath(cwd, 'prompt-sessions', 'attachments', name);
  for (const name of [MY_IMAGE, SHARED_IMAGE]) writeFile(image(name), 'png');
  await m.transcript.appendTurn(cwd, EPIC, {
    role: 'user', text: `${MESSAGE}\n\nAttached: ${image(MY_IMAGE)}\nAttached: ${image(SHARED_IMAGE)}`,
  });
  await m.transcript.appendTurn(cwd, OTHER, { role: 'user', text: `other words\n\nAttached: ${image(SHARED_IMAGE)}` });

  const projects = path.join(home, '.claude', 'projects');
  const cliMain = path.join(projects, m.encodeCwd(cwd), `${CHAT}.jsonl`);
  const cliWt = path.join(projects, m.encodeCwd(wtDir), `${CHAT}.jsonl`);
  const cliSub = path.join(projects, m.encodeCwd(cwd), CHAT, 'subagents', 'a.jsonl');
  const cliOther = path.join(projects, m.encodeCwd(cwd), `${OTHER_CHAT}.jsonl`);
  writeFile(cliMain, `{"message":"${TRANSCRIPT} ${OBJECTIVE}"}\n`);
  writeFile(cliWt, `{"message":"${TRANSCRIPT}"}\n`);
  writeFile(cliSub, `{"message":"${TRANSCRIPT}"}\n`);
  writeFile(cliOther, '{"message":"other"}\n');

  await m.events.appendEpicEvent(cwd, EPIC, { kind: 'epic.minted', summary: TITLE });
  await m.events.appendEpicEvent(cwd, OTHER, { kind: 'epic.minted', summary: 'other' });
  await m.events.appendEpicEvent(cwd, CHAT, { kind: 'epic.minted', summary: OBJECTIVE });
  await m.events.appendEpicEvent(cwd, OTHER_CHAT, { kind: 'epic.minted', summary: 'other chat' });

  const exchanges = ops.opsPath(cwd, 'prompt-sessions', 'exchanges.jsonl');
  const oldExchanges = path.join(home, '.claude', 'knowledge-log', 'exchanges', `${m.encodeCwd(cwd)}.jsonl`);
  const myRow = JSON.stringify({ ts: '2026-01-01T00:00:00Z', sessionId: CHAT, cwd, prompt: OBJECTIVE, result: TRANSCRIPT });
  const otherRow = JSON.stringify({ ts: '2026-01-01T00:00:01Z', sessionId: OTHER_CHAT, cwd, prompt: 'other', result: 'other' });
  for (const f of [exchanges, oldExchanges]) writeFile(f, `${myRow}\n${otherRow}\n`);

  await m.outcome.writeOutcomeRecord({
    cwd, epicId: EPIC, slug: SLUG, verdict: 'completed', extra: { title: TITLE }, appendEvent: async () => {},
  });
  writeFile(ops.opsPath(cwd, 'scheduler', 'epics', EPIC, 'prds', `${SLUG}.md`), `# ${TITLE}\n${OBJECTIVE}\n`);
  writeFile(ops.opsPath(cwd, 'scheduler', 'epics', OTHER, 'prds', `${OTHER_SLUG}.md`), '# other\n');
  writeFile(ops.opsPath(cwd, 'plan-records', EPIC, 'validate.md'), `${TITLE}\n`);
  writeFile(ops.opsPath(cwd, 'artifacts', EPIC, 'clip.mp4'), 'clip\n');
  writeFile(ops.opsPath(cwd, 'artifacts', EPIC, 'index.json'), JSON.stringify({ version: 1, entries: [{ name: 'clip.mp4', pinned: true }] }));
  writeFile(ops.opsPath(cwd, 'artifacts', OTHER, 'keep.png'), 'other\n');
  writeFile(ops.opsPath(cwd, 'artifacts', CHAT, 'report.md'), `${PUBLISHED}\n`);
  writeFile(ops.opsPath(cwd, 'artifacts', OTHER_CHAT, 'keep.md'), 'other chat\n');

  const runs = m.schedulerPaths.runsDir();
  writeFile(path.join(runs, 'run-a', `${SLUG}.log`), `${TRANSCRIPT}\n`);
  writeFile(path.join(runs, 'run-a', `${SLUG}.meta.json`), JSON.stringify({ slug: SLUG, title: TITLE }));
  writeFile(path.join(runs, 'run-a', `${OTHER_SLUG}.log`), 'other log\n');
  writeFile(path.join(runs, 'run-a', `${OTHER_SLUG}.meta.json`), JSON.stringify({ slug: OTHER_SLUG }));

  const hist = m.queueStore.projectHistoryPath(cwd);
  writeFile(hist, [
    JSON.stringify({ slug: SLUG, epicId: EPIC, title: TITLE, status: 'completed' }),
    JSON.stringify({ slug: OTHER_SLUG, epicId: OTHER, title: 'other', status: 'completed' }),
  ].join('\n') + '\n');
  const legacy = m.queueHistory.historyPath();
  writeFile(legacy, JSON.stringify({ slug: SLUG, epicId: EPIC, title: TITLE, status: 'completed' }) + '\n');

  writeFile(m.queueStore.projectQueuePath(cwd), JSON.stringify({
    jobs: [
      { slug: SLUG, epicId: EPIC, status: jobStatus, cwd },
      { slug: OTHER_SLUG, epicId: OTHER, status: 'completed', cwd },
    ],
  }));

  for (const dir of chatFolders(EPIC, CHAT)) writeFile(path.join(dir, 'sub', 'a.txt'), `${TRANSCRIPT}\n`);
  for (const dir of chatFolders(OTHER, OTHER_CHAT)) writeFile(path.join(dir, 'a.txt'), 'other\n');
  // The second note closes the first, so the store holds a closed and an open one.
  for (const step of [OBJECTIVE, TITLE]) await m.needsYou.postSessionNote({ cwd, epicId: EPIC, sessionId: CHAT, step });
  const otherNote = await m.needsYou.postSessionNote({ cwd, epicId: OTHER, sessionId: OTHER_CHAT, step: 'other step' });

  return { otherNote, image, mine, theirs, cliMain, cliWt, cliSub, cliOther, hist, legacy, runs, exchanges, oldExchanges, otherRow };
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
  writeFile(history, typed(CHAT, MESSAGE, 'aa11') + otherLine);
  writeFile(paste('aa11'), MESSAGE);
  writeFile(paste('bb22'), 'other paste');

  const reply = (replierCwd, yId, message) => m.replies.addPendingReply({
    replierCwd, yId, message, outcome: 'done', appVersionAbove: '1.0.0', thread: { cwd: home, epicId: 'asker', claudeSessionId: 'asker' },
  });
  for (const [epicId, chat, text] of [[EPIC, CHAT, MESSAGE], [OTHER, OTHER_CHAT, 'other']]) {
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
  const line = `{"message":"${TRANSCRIPT}"}\n`;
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

function walk(dir, out = []) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.isFile()) out.push(p);
  }
  return out;
}

function readAny(file) {
  const buf = fs.readFileSync(file);
  if (file.endsWith('.gz')) {
    try { return zlib.gunzipSync(buf).toString('utf8'); } catch { return buf.toString('utf8'); }
  }
  return buf.toString('utf8');
}

test('purge removes every artifact and leaves only a content-free audit tombstone', async () => {
  const m = freshModules();
  const s = await seed(m);
  const jobs = seedJobs(m);
  const messages = seedMessages(m);
  const asserted = vi.spyOn(m.ops, 'assertOpsWrite');
  const conversation = (id) => [m.transcript.transcriptPathFor(cwd, id), m.transcript.transcriptMarkdownPathFor(cwd, id)];
  const otherConversation = conversation(OTHER).map((f) => fs.readFileSync(f, 'utf8'));

  // Sanity: the seeded tree really carries the Epic's text before the purge.
  const before = [cwd, home, schedHome].flatMap((d) => walk(d)).map(readAny).join('\n');
  expect(before).toContain(TITLE);
  expect(before).toContain(OBJECTIVE);
  expect(before).toContain(TRANSCRIPT);
  expect(before).toContain(PUBLISHED);
  expect(before).toContain(MESSAGE);

  const res = await m.purge.purgeEpic({ cwd, epicId: EPIC, authority: m.purge.PURGE_AUTHORITY_IPC });
  expect(res.ok).toBe(true);

  const files = [cwd, home, schedHome].flatMap((d) => walk(d));
  for (const f of files) {
    const text = readAny(f);
    expect(text, f).not.toContain(TITLE);
    expect(text, f).not.toContain(OBJECTIVE);
    expect(text, f).not.toContain(TRANSCRIPT);
    expect(text, f).not.toContain(PUBLISHED);
    expect(text, f).not.toContain(MESSAGE);
  }

  // The conversation and its own image are gone; the shared image and the other conversation stay.
  const ofKind = (kind) => res.artifacts.filter((a) => a.kind === kind).map((a) => a.path);
  expect(ofKind('conversation')).toEqual(conversation(EPIC));
  expect(ofKind('pasted-image')).toEqual([s.image(MY_IMAGE)]);
  for (const f of [...conversation(EPIC), s.image(MY_IMAGE)]) expect(fs.existsSync(f), f).toBe(false);
  expect(fs.existsSync(s.image(SHARED_IMAGE))).toBe(true);
  expect(conversation(OTHER).map((f) => fs.readFileSync(f, 'utf8'))).toEqual(otherConversation);
  // Images go before the texts that name them.
  const order = res.artifacts.map((a) => a.kind);
  expect(order.indexOf('pasted-image')).toBeLessThan(order.indexOf('conversation'));

  // What the jobs left outside the project is gone; everyone else's stays.
  expect(ofKind('job-transcript').sort()).toEqual([...jobs.gone.folders, ...jobs.gone.sessions].sort());
  expect(ofKind('run-log').sort()).toEqual([...jobs.gone.logs, ...[`${SLUG}.log`, `${SLUG}.meta.json`].map((n) => path.join(s.runs, 'run-a', n))].sort());
  expect(ofKind('mission-record')).toEqual(jobs.gone.missions);
  expect(asserted).toHaveBeenCalledWith(jobs.gone.missions[0], 'scheduler');
  expect(order.indexOf('mission-record')).toBeLessThan(order.indexOf('index-row'));
  for (const p of [...jobs.gone.folders, ...jobs.gone.sessions, ...jobs.gone.logs, ...jobs.gone.missions]) expect(fs.existsSync(p), p).toBe(false);
  for (const p of jobs.stay) expect(fs.existsSync(p), p).toBe(true);
  for (const dir of ['run-wt', 'run-mission', 'run-archived']) expect(fs.existsSync(path.join(s.runs, dir)), dir).toBe(false);
  // The folders named after a job's session or run are gone, each listed once.
  expect(ofKind('job-folder').sort()).toEqual([...jobs.gone.jobFolders].sort());
  for (const p of jobs.gone.jobFolders) expect(fs.existsSync(p), p).toBe(false);
  // Transcripts and folders go before the run files that name them.
  for (const kind of ['job-transcript', 'job-folder']) expect(order.lastIndexOf(kind)).toBeLessThan(order.indexOf('run-log'));

  // Its notes on Home and the folders named after it are gone; the other session's stay.
  expect(ofKind('home-note')).toEqual([m.schedulerPaths.needsYouPath()]);
  expect(await m.needsYou.listNeedsYou()).toEqual([s.otherNote]);
  expect(ofKind('chat-folder')).toEqual(chatFolders(EPIC, CHAT));
  for (const dir of chatFolders(EPIC, CHAT)) expect(fs.existsSync(dir), dir).toBe(false);
  for (const dir of chatFolders(OTHER, OTHER_CHAT)) expect(fs.existsSync(path.join(dir, 'a.txt')), dir).toBe(true);

  // Its typed prompts, reports, held messages and replies are gone, waiting ones too; everyone else's stay.
  const { files: kept } = messages;
  expect(ofKind('prompt-history')).toEqual([kept.history]);
  expect(ofKind('pasted-text')).toEqual([kept.paste]);
  expect(ofKind('scheduler-messages')).toEqual([kept.reports, kept.heldTurns]);
  expect(ofKind('held-replies')).toEqual([kept.replies]);
  expect(messages.left()).toEqual(messages.onlyOthers);
  expect(fs.existsSync(kept.paste)).toBe(false);
  expect(fs.readFileSync(kept.otherPaste, 'utf8')).toBe('other paste');

  // Each artifact is gone.
  expect(fs.existsSync(m.ops.opsPath(cwd, 'prompt-sessions', `${EPIC}.json`))).toBe(false);
  expect(fs.existsSync(m.archived.sidecarPath(cwd, EPIC))).toBe(false);
  for (const p of [s.cliMain, s.cliWt, s.cliSub]) expect(fs.existsSync(p), p).toBe(false);
  expect(fs.existsSync(m.ops.opsPath(cwd, 'events', EPIC))).toBe(false);
  expect(fs.existsSync(m.ops.opsPath(cwd, 'scheduler', 'epics', EPIC))).toBe(false);
  expect(fs.existsSync(m.ops.opsPath(cwd, 'plan-records', EPIC))).toBe(false);
  expect(fs.existsSync(m.ops.opsPath(cwd, 'artifacts', EPIC))).toBe(false);
  expect(fs.existsSync(m.ops.opsPath(cwd, 'artifacts', OTHER, 'keep.png'))).toBe(true);
  expect(fs.existsSync(m.ops.opsPath(cwd, 'events', CHAT))).toBe(false);
  expect(fs.existsSync(m.ops.opsPath(cwd, 'artifacts', CHAT))).toBe(false);
  expect(res.artifacts.filter((a) => a.kind === 'exchange-rows').map((a) => a.path)).toEqual([s.exchanges, s.oldExchanges]);
  expect(fs.existsSync(path.join(s.runs, 'run-a', `${SLUG}.log`))).toBe(false);
  expect(fs.existsSync(path.join(s.runs, 'run-a', `${SLUG}.meta.json`))).toBe(false);
  expect(fs.existsSync(m.ops.opsPath(cwd, 'agents', 'snapshots', `${s.mine.id}.json`))).toBe(false);

  const index = JSON.parse(fs.readFileSync(m.ops.opsPath(cwd, 'prompt-sessions', 'active-index.json'), 'utf8'));
  expect(index.sessions[EPIC]).toBeUndefined();
  expect(index.events[EPIC]).toBeUndefined();
  expect(typeof index.tombstones[EPIC]).toBe('string');

  // Another Epic's artifacts survive untouched.
  expect(index.sessions[OTHER].title).toBe('Other title');
  expect(fs.existsSync(m.ops.opsPath(cwd, 'prompt-sessions', `${OTHER}.json`))).toBe(true);
  expect(fs.existsSync(s.cliOther)).toBe(true);
  expect(fs.existsSync(m.ops.opsPath(cwd, 'events', OTHER, 'events.jsonl'))).toBe(true);
  expect(fs.existsSync(m.ops.opsPath(cwd, 'scheduler', 'epics', OTHER, 'prds', `${OTHER_SLUG}.md`))).toBe(true);
  expect(fs.existsSync(path.join(s.runs, 'run-a', `${OTHER_SLUG}.log`))).toBe(true);
  expect(fs.existsSync(m.ops.opsPath(cwd, 'agents', 'snapshots', `${s.theirs.id}.json`))).toBe(true);
  expect(fs.existsSync(m.ops.opsPath(cwd, 'events', OTHER_CHAT, 'events.jsonl'))).toBe(true);
  expect(fs.existsSync(m.ops.opsPath(cwd, 'artifacts', OTHER_CHAT, 'keep.md'))).toBe(true);
  for (const f of [s.exchanges, s.oldExchanges]) expect(fs.readFileSync(f, 'utf8')).toBe(`${s.otherRow}\n`);
  const histRows = fs.readFileSync(s.hist, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  expect(histRows.map((r) => r.epicId)).toEqual([OTHER]);

  // Exactly one audit record, content-free.
  const audit = fs.readFileSync(m.schedulerPaths.auditLogPath(), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const purged = audit.filter((r) => r.kind === 'epic_purged');
  expect(purged).toHaveLength(1);
  const { caller, ...rec } = purged[0];
  expect(Object.keys(rec).sort()).toEqual(['at', 'epicId', 'kind']);
  expect(rec.epicId).toBe(EPIC);
  expect(new Date(rec.at).toISOString()).toBe(rec.at);
});

test('a failed exchanges removal keeps the index row and writes no audit record, so the purge can run again', async () => {
  const m = freshModules();
  const s = await seed(m);
  const rows = fs.readFileSync(s.exchanges);
  fs.rmSync(s.exchanges);
  fs.mkdirSync(s.exchanges); // reading a folder rejects with EISDIR
  const run = () => m.purge.purgeEpic({ cwd, epicId: EPIC, authority: m.purge.PURGE_AUTHORITY_IPC });

  await expect(run()).rejects.toThrow(/EISDIR/);
  const readIndex = () => JSON.parse(fs.readFileSync(m.ops.opsPath(cwd, 'prompt-sessions', 'active-index.json'), 'utf8'));
  expect(readIndex().sessions[EPIC].claudeSessionId).toBe(CHAT);
  expect(fs.existsSync(m.schedulerPaths.auditLogPath())).toBe(false);

  fs.rmdirSync(s.exchanges);
  fs.writeFileSync(s.exchanges, rows);
  expect((await run()).ok).toBe(true);
  expect(fs.readFileSync(s.exchanges, 'utf8')).toBe(`${s.otherRow}\n`);
  expect(readIndex().sessions[EPIC]).toBeUndefined();
});

test('a failed note removal keeps the index row and writes no audit record, so the purge can run again', async () => {
  const m = freshModules();
  const s = await seed(m);
  const store = m.schedulerPaths.needsYouPath();
  const notes = fs.readFileSync(store);
  fs.writeFileSync(store, '{ torn');
  const run = () => m.purge.purgeEpic({ cwd, epicId: EPIC, authority: m.purge.PURGE_AUTHORITY_IPC });

  await expect(run()).rejects.toThrow(/corrupt/);
  const readIndex = () => JSON.parse(fs.readFileSync(m.ops.opsPath(cwd, 'prompt-sessions', 'active-index.json'), 'utf8'));
  expect(readIndex().sessions[EPIC].claudeSessionId).toBe(CHAT);
  expect(fs.existsSync(m.schedulerPaths.auditLogPath())).toBe(false);
  expect(fs.readFileSync(store, 'utf8')).toBe('{ torn');

  fs.writeFileSync(store, notes);
  expect((await run()).counts['home-note']).toBe(1);
  expect(await m.needsYou.listNeedsYou()).toEqual([s.otherNote]);
  expect(readIndex().sessions[EPIC]).toBeUndefined();
});

test.each(['history', 'reports', 'heldTurns', 'replies'])(
  'a failed removal from the %s file keeps the index row and writes no audit record, so the purge can run again',
  async (name) => {
    const m = freshModules();
    await seed(m);
    const messages = seedMessages(m);
    const file = messages.files[name];
    const content = fs.readFileSync(file);
    fs.rmSync(file);
    fs.mkdirSync(file); // reading a folder fails with EISDIR
    const run = () => m.purge.purgeEpic({ cwd, epicId: EPIC, authority: m.purge.PURGE_AUTHORITY_IPC });

    await expect(run()).rejects.toThrow(/EISDIR/);
    const readIndex = () => JSON.parse(fs.readFileSync(m.ops.opsPath(cwd, 'prompt-sessions', 'active-index.json'), 'utf8'));
    expect(readIndex().sessions[EPIC].claudeSessionId).toBe(CHAT);
    expect(fs.existsSync(m.schedulerPaths.auditLogPath())).toBe(false);

    fs.rmdirSync(file);
    fs.writeFileSync(file, content);
    expect((await run()).ok).toBe(true);
    expect(messages.left()).toEqual(messages.onlyOthers);
    expect(readIndex().sessions[EPIC]).toBeUndefined();
  },
);

test('a session without notes, chat folders or job folders lists none and creates no folder', async () => {
  const m = freshModules();
  await seed(m);
  seedJobs(m);
  const store = m.schedulerPaths.needsYouPath();
  fs.rmSync(store);
  const parents = [...new Set(chatFolders(EPIC).map((d) => path.dirname(d)))];
  for (const dir of parents) fs.rmSync(dir, { recursive: true });

  const res = await m.purge.purgeEpic({ cwd, epicId: EPIC, authority: m.purge.PURGE_AUTHORITY_IPC });
  expect(res.counts['home-note']).toBe(0);
  expect(res.counts['chat-folder']).toBe(0);
  expect(res.counts['job-folder']).toBe(0);
  for (const p of [store, ...parents]) expect(fs.existsSync(p), p).toBe(false);
});

test.each(['..', '../x'])('the stored chat id %s removes nothing else in the Claude home or the state folder', async (chatId) => {
  const m = freshModules();
  await seed(m, { chatId });
  const claude = path.join(home, '.claude');
  const base = process.env.SM_WORKTREE_ROOT;
  for (const dir of [claude, base]) for (const name of ['x', 'y']) writeFile(path.join(dir, name, 'keep.txt'), 'keep\n');
  const list = () => [claude, base].flatMap((d) => walk(d)).sort();
  const before = list();

  const res = await m.purge.purgeEpic({ cwd, epicId: EPIC, authority: m.purge.PURGE_AUTHORITY_IPC });
  expect(res.ok).toBe(true);
  expect(res.artifacts.filter((a) => a.kind === 'chat-folder').map((a) => a.path)).toEqual(chatFolders(EPIC));
  const own = chatFolders(EPIC).map((d) => d + path.sep);
  expect(list()).toEqual(before.filter((f) => !own.some((d) => f.startsWith(d))));
});

test('a stored chat id that is a path removes no folder', async () => {
  const m = freshModules();
  await seed(m, { chatId: '../x' });
  const outside = ['events', 'artifacts'].map((ns) => path.join(m.ops.opsPath(cwd, ns), '..', 'x', 'keep.txt'));
  const cliOutside = path.join(home, '.claude', 'projects', 'x', 'keep.txt');
  for (const f of [...outside, cliOutside]) writeFile(f, 'keep\n');

  const res = await m.purge.purgeEpic({ cwd, epicId: EPIC, authority: m.purge.PURGE_AUTHORITY_IPC });
  expect(res.ok).toBe(true);
  for (const f of [...outside, cliOutside]) expect(fs.existsSync(f), f).toBe(true);
  expect(res.counts['event-log']).toBe(1);
  expect(res.counts.artifacts).toBe(1);
});

test('a job id or slug that is a path removes nothing outside the run logs', async () => {
  const m = freshModules();
  const s = await seed(m);
  const projects = path.join(home, '.claude', 'projects');
  const safe = [path.join(projects, 'x', 'keep.txt'), path.join(projects, 'x.jsonl'), path.join(projects, m.encodeCwd(cwd), 'keep.txt'),
    path.join(home, '.claude', 'x', 'keep.txt'), path.join(process.env.SM_WORKTREE_ROOT, 'x', 'keep.txt'),
    ...chatFolders(OTHER, OTHER_CHAT, 'x').map((d) => path.join(d, 'keep.txt'))];
  for (const f of safe) writeFile(f, 'keep\n');
  const write = (name, text) => writeFile(path.join(s.runs, 'run-bad', name), text);
  write(`${SLUG}.meta.json`, JSON.stringify({ cwd, sessionId: '../x' }));
  write(`${SLUG}.supervisor.json`, JSON.stringify({ cwd, sessionId: '', execCwd: projects }));
  write(`${SLUG}.investigation.log`, '[scheduler] sessionId=../x\n[scheduler] sessionId=.\n');
  // A slug that climbs from the worktree root back to the project folder.
  const root = path.dirname(m.jobWorktree.worktreeDirFor(cwd, 'a'));
  const queue = m.queueStore.projectQueuePath(cwd);
  const rows = JSON.parse(fs.readFileSync(queue, 'utf8'));
  rows.jobs.push({ slug: path.relative(root, cwd), epicId: EPIC, status: 'completed', cwd });
  fs.writeFileSync(queue, JSON.stringify(rows));

  const res = await m.purge.purgeEpic({ cwd, epicId: EPIC, authority: m.purge.PURGE_AUTHORITY_IPC });
  expect(res.counts['job-transcript']).toBe(0);
  expect(res.counts['job-folder']).toBe(0);
  for (const f of safe) expect(fs.existsSync(f), f).toBe(true);
  expect(fs.existsSync(path.join(s.runs, 'run-bad'))).toBe(false);
});

test('images are found in every own text and kept when any other text names them', async () => {
  const m = freshModules();
  const s = await seed(m);
  const ps = (...parts) => m.ops.opsPath(cwd, 'prompt-sessions', ...parts);
  const own = ['e1-in "json".png', 'e2-in-row.png', 'e3-in-event.png'];
  const kept = ['k1-other-json.png', 'k2-other-row.png', 'k3-other-event.png', 'k4-other-md.png', 'k5-no-one.png'];
  for (const name of [...own, ...kept]) writeFile(s.image(name), 'png');
  const say = (...list) => list.map((n) => `Attached: ${s.image(n)}`).join('\n');

  const edit = (file, fn) => {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    fn(data);
    fs.writeFileSync(file, JSON.stringify(data));
  };
  edit(ps(`${EPIC}.json`), (d) => { d.events = [{ text: say(own[0], ...kept.slice(0, 4)) }]; });
  edit(ps(`${OTHER}.json`), (d) => { d.events = [{ text: say(kept[0]) }]; });
  edit(ps('active-index.json'), (d) => {
    d.sessions[EPIC].objective = say(own[1]);
    d.events[EPIC].push({ type: 'prompt', text: `see ${s.image(own[2])}, please` });
    d.sessions[OTHER].objective = say(kept[1]);
    d.events[OTHER].push({ type: 'prompt', text: say(kept[2]) });
  });
  writeFile(ps('transcripts', 'epic-third.md'), say(kept[3]));

  const res = await m.purge.purgeEpic({ cwd, epicId: EPIC, authority: m.purge.PURGE_AUTHORITY_IPC });
  expect(res.artifacts.filter((a) => a.kind === 'pasted-image').map((a) => a.path))
    .toEqual([MY_IMAGE, ...own].map(s.image));
  for (const name of [MY_IMAGE, ...own]) expect(fs.existsSync(s.image(name)), name).toBe(false);
  for (const name of kept) expect(fs.existsSync(s.image(name)), name).toBe(true);
});

test('a text that names a path outside the folder, a sub-folder, a link or a missing file removes nothing', async () => {
  const m = freshModules();
  const s = await seed(m);
  const dir = path.dirname(s.image('x'));
  const safe = [path.join(dir, '..', 'x'), path.join(dir, 'sub', 'y.png'), path.join(dir, 'y.png'), path.join(dir, 'z.png')];
  for (const f of safe) writeFile(f, 'keep');
  fs.symlinkSync(safe[0], path.join(dir, 'link.png'));
  await m.transcript.appendTurn(cwd, EPIC, {
    role: 'user',
    text: ['../x', 'sub/y.png', 'sub', 'link.png', 'missing.png', 'z.png.bak', ''].map((n) => `Attached: ${dir}/${n}`).join('\n'),
  });
  const res = await m.purge.purgeEpic({ cwd, epicId: EPIC, authority: m.purge.PURGE_AUTHORITY_IPC });
  expect(res.artifacts.filter((a) => a.kind === 'pasted-image').map((a) => a.path)).toEqual([s.image(MY_IMAGE)]);
  for (const f of [...safe, path.join(dir, 'link.png')]) expect(fs.existsSync(f), f).toBe(true);
});

test('refuses a non-human authority and touches nothing', async () => {
  const m = freshModules();
  await seed(m);
  for (const authority of [undefined, null, 'scheduler', 'mcp', 'promptSessions:purge-epic ']) {
    const res = await m.purge.purgeEpic({ cwd, epicId: EPIC, authority });
    expect(res.ok).toBe(false);
    expect(res.code).toBe('not_human');
  }
  expect(fs.existsSync(m.ops.opsPath(cwd, 'prompt-sessions', `${EPIC}.json`))).toBe(true);
  expect(fs.existsSync(m.ops.opsPath(cwd, 'events', EPIC, 'events.jsonl'))).toBe(true);
  expect(fs.existsSync(m.schedulerPaths.auditLogPath())).toBe(false);
});

test('refuses an Epic with a running job and touches nothing', async () => {
  const m = freshModules();
  const s = await seed(m, { jobStatus: 'running' });
  const res = await m.purge.purgeEpic({ cwd, epicId: EPIC, authority: m.purge.PURGE_AUTHORITY_IPC });
  expect(res.ok).toBe(false);
  expect(res.code).toBe('epic_running');
  expect(fs.existsSync(m.ops.opsPath(cwd, 'prompt-sessions', `${EPIC}.json`))).toBe(true);
  expect(fs.existsSync(s.cliMain)).toBe(true);
  expect(fs.existsSync(path.join(s.runs, 'run-a', `${SLUG}.log`))).toBe(true);
  expect(fs.existsSync(m.schedulerPaths.auditLogPath())).toBe(false);
});

test('refuses an unsafe epicId', async () => {
  const m = freshModules();
  const res = await m.purge.purgeEpic({ cwd, epicId: '../x', authority: m.purge.PURGE_AUTHORITY_IPC });
  expect(res.ok).toBe(false);
  expect(res.code).toBe('invalid_epic_id');
});
