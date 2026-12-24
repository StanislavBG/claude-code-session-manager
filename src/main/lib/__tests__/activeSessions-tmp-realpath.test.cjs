'use strict';

// Run: timeout 120 npx vitest run src/main/lib/__tests__/activeSessions-tmp-realpath.test.cjs
//
// macOS: os.tmpdir() is /var/folders/… while transcripts record its realpath
// (/private/var/folders/…). Both spellings of the temp folder must be dropped
// from the known-project list. Reproduced here with a symlinked TMPDIR.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MODULE_PATH = require.resolve('../activeSessions.cjs');

describe('activeSessions temp folder spellings', () => {
  let base;
  let real;
  let link;
  let savedTmpdir;
  let savedModule;
  let mod;

  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'active-sessions-tmp-real-')));
    real = path.join(base, 'real');
    link = path.join(base, 'link');
    fs.mkdirSync(real);
    fs.symlinkSync(real, link, 'dir');
    savedTmpdir = process.env.TMPDIR;
    savedModule = require.cache[MODULE_PATH];
    process.env.TMPDIR = link;
    // vi.resetModules does not re-evaluate a require()d .cjs module.
    delete require.cache[MODULE_PATH];
    mod = require('../activeSessions.cjs');
    mod.__resetProjectCwdCacheForTests();
  });

  afterEach(() => {
    if (savedTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = savedTmpdir;
    delete require.cache[MODULE_PATH];
    if (savedModule) require.cache[MODULE_PATH] = savedModule;
    fs.rmSync(base, { recursive: true, force: true });
  });

  function cwdsFor(cwds) {
    const projectsDir = path.join(base, 'projects');
    cwds.forEach((cwd, i) => {
      fs.mkdirSync(cwd, { recursive: true });
      const dir = path.join(projectsDir, `slug-${i}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 's.jsonl'), `${JSON.stringify({ cwd })}\n`);
    });
    return [...mod.allProjectCwds({ projectsDir })];
  }

  it('drops the temp folder under both spellings, and only on an exact match', () => {
    expect(os.tmpdir()).toBe(link);
    const nested = path.join(real, 'stub-home', 'proj');
    expect(cwdsFor([link, real, nested])).toEqual([nested]);
  });

  it('drops an sst-* harness folder under both spellings', () => {
    const keep = path.join(base, 'keep');
    expect(cwdsFor([path.join(link, 'sst-a'), path.join(real, 'sst-b'), keep])).toEqual([keep]);
  });
});
