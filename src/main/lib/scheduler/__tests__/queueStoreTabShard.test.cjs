// PRD 5612: a project open as a tab but with no Claude transcript (every e2e
// sandbox project) must still have its queue shard read. Before the fix,
// stateCwds discovered shards only from ~/.claude/projects transcripts.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const queueStore = require('../queueStore.cjs');

const roots = [];
afterEach(() => { for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-tab-shard-'));
  roots.push(root);
  const projectsDir = path.join(root, 'claude-projects');
  const project = path.join(root, 'project');
  const stateDir = path.join(project, 'session-manager-operations', 'scheduler', 'state');
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'queue.json'), JSON.stringify({
    jobs: [{ slug: 'seeded-row', title: 'Seeded', cwd: project, epicId: 'e', status: 'pending' }],
  }));
  const tabsFile = path.join(root, 'tabs.json');
  fs.writeFileSync(tabsFile, JSON.stringify({ tabs: [{ id: 't', sessionId: 't', cwd: project }], activeTabId: 't' }));
  return { projectsDir, project, tabsFile };
}

describe('queueStore: open-tab shard discovery', () => {
  it('reads the queue shard of an open tab with no transcript', () => {
    const { projectsDir, project, tabsFile } = setup();
    expect(queueStore.stateCwds({ projectsDir, tabsFile })).toContain(project);
    const s = queueStore.readMergedSync({ projectsDir, tabsFile });
    expect(s.jobs.map((j) => j.slug)).toContain('seeded-row');
  });

  it('ignores a tab cwd that has no shard', () => {
    const { projectsDir, project, tabsFile } = setup();
    fs.rmSync(path.join(project, 'session-manager-operations'), { recursive: true });
    expect(queueStore.stateCwds({ projectsDir, tabsFile })).not.toContain(project);
  });
});
