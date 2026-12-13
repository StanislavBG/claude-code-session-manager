// PRD 5620: open-tab cwds go through isProjectRoot, and the no-opts stateCwds
// cache is keyed on the tab-cwd set so a newly opened tab shows at once.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const queueStore = require('../queueStore.cjs');

const roots = [];
let savedHome;
beforeEach(() => { savedHome = process.env.HOME; queueStore.bustCwdCache(); });
afterEach(() => {
  process.env.HOME = savedHome;
  queueStore.bustCwdCache();
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

function tmpHome() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qs-tab-bound-')));
  roots.push(home);
  return home;
}
function shard(dir) {
  const stateDir = path.join(dir, 'session-manager-operations', 'scheduler', 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'queue.json'), JSON.stringify({ jobs: [] }));
}
function writeTabs(file, cwds) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ tabs: cwds.map((cwd, i) => ({ id: `t${i}`, sessionId: `t${i}`, cwd })) }));
}

describe('queueStore: bounded open-tab cwds', () => {
  it('drops a HOME tab even with a shard, keeps a tab below HOME', () => {
    const home = tmpHome();
    const proj = path.join(home, 'proj');
    shard(home); shard(proj);
    const tabsFile = path.join(home, 'tabs.json');
    writeTabs(tabsFile, [home, proj]);
    const projectsDir = path.join(home, 'none');
    const cwds = queueStore.stateCwds({ projectsDir, tabsFile, home });
    expect(cwds).not.toContain(home);
    expect(cwds).toContain(proj);
  });

  it('missing or corrupt tabs.json yields no tab cwds', () => {
    const home = tmpHome();
    const proj = path.join(home, 'proj'); shard(proj);
    const tabsFile = path.join(home, 'tabs.json');
    const opts = { projectsDir: path.join(home, 'none'), tabsFile, home };
    expect(queueStore.stateCwds(opts)).not.toContain(proj);
    fs.writeFileSync(tabsFile, '{not json');
    expect(queueStore.stateCwds(opts)).not.toContain(proj);
  });

  it('no-opts stateCwds sees a newly appended tab immediately', () => {
    const home = tmpHome();
    process.env.HOME = home;
    const a = path.join(home, 'a'); const b = path.join(home, 'b');
    shard(a); shard(b);
    const tabsFile = path.join(home, '.claude', 'session-manager', 'tabs.json');
    writeTabs(tabsFile, [a]);
    const first = queueStore.stateCwds();
    expect(first).toContain(a);
    expect(first).not.toContain(b);
    writeTabs(tabsFile, [a, b]);
    expect(queueStore.stateCwds()).toContain(b);
    fs.rmSync(tabsFile);
    expect(queueStore.stateCwds()).not.toContain(b);
  });
});
