import { describe, it, expect, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// config.cjs pins its write allowlist to os.homedir() at load: set HOME first.
const HOME_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'plugins-api-root-'));
process.env.HOME = HOME_ROOT;
const handlers = new Map();
const electronPath = require.resolve('electron');
require.cache[electronPath] = {
  id: electronPath, filename: electronPath, loaded: true,
  exports: { ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) } },
};
const pi = require('../pluginInstall.cjs');
const { schemas } = require('../ipcSchemas.cjs');
const viewOps = require('../lib/agentOps/ops/views.cjs');
pi.registerPluginInstallHandlers();

let home = HOME_ROOT;
beforeEach(() => {
  fs.rmSync(path.join(home, '.claude'), { recursive: true, force: true });
  fs.mkdirSync(path.join(home, '.claude', 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({
    version: 2,
    plugins: { 'foo@mkt': [{ scope: 'user', version: '1.0.0', installPath: '/x' }], 'bar@mkt': [{ scope: 'user' }] },
  }));
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'x', enabledPlugins: { 'foo@mkt': true, 'ghost@mkt': true } }));
});
afterEach(() => fs.rmSync(path.join(home, '.claude'), { recursive: true, force: true }));

describe('plugins api', () => {
  it('lists installed joined with enabled', () => {
    const l = pi.listInstalled(home);
    expect(l.map((p) => [p.key, p.enabled])).toEqual([['foo@mkt', true], ['bar@mkt', false]]);
    expect(l[0]).toMatchObject({ name: 'foo', marketplace: 'mkt', version: '1.0.0' });
    expect(pi.isInstalled('foo@mkt', home)).toBe(true);
    expect(pi.isInstalled('ghost@mkt', home)).toBe(false);
  });

  it('set-enabled round-trips via settings.json', async () => {
    expect((await pi.setEnabled({ key: 'bar@mkt', enabled: true, home })).ok).toBe(true);
    expect(pi.listInstalled(home).find((p) => p.key === 'bar@mkt').enabled).toBe(true);
    expect((await pi.setEnabled({ key: 'bar@mkt', enabled: false, home })).ok).toBe(true);
    const st = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
    expect(st.enabledPlugins['bar@mkt']).toBe(false);
    expect(st.model).toBe('x');
    expect((await pi.setEnabled({ key: '--bad', enabled: true, home })).ok).toBe(false);
  });

  it('uninstall rejects bad slug and uses the runner', async () => {
    const calls = [];
    const runner = async (o) => { calls.push(o.args); return { ok: true, exitCode: 0 }; };
    expect((await pi.uninstall({ slug: '-rf', marketplaceName: 'mkt', runner })).ok).toBe(false);
    expect(calls).toEqual([]);
    expect(await pi.uninstall({ slug: 'foo', marketplaceName: 'mkt', runner })).toEqual({ ok: true, exitCode: 0 });
    expect(calls).toEqual([['plugin', 'uninstall', 'foo@mkt']]);
  });

  it('schemas are strict', () => {
    expect(schemas.pluginsSetEnabled.safeParse({ key: 'a@b', enabled: true, extra: 1 }).success).toBe(false);
    expect(schemas.pluginsSetEnabled.safeParse({ key: 'a@b', enabled: true }).success).toBe(true);
    expect(schemas.pluginsUninstall.safeParse({ slug: '-x', marketplaceName: 'm' }).success).toBe(false);
  });
});

describe('plugins:list and mcp.view plugins report unreadable files', () => {
  const file = { installed: () => path.join(home, '.claude', 'plugins', 'installed_plugins.json'), settings: () => path.join(home, '.claude', 'settings.json') };
  const mcpView = viewOps.find((o) => o.name === 'mcp.view');
  const readers = [
    ['plugins:list', async () => handlers.get('plugins:list')({}, undefined)],
    ['mcp.view plugins', async () => mcpView.run({ what: 'plugins' }, {})],
  ];

  describe.each(readers)('%s', (_name, read) => {
    it('lists the plugins when both files are fine', async () => {
      expect((await read()).map((p) => [p.key, p.enabled])).toEqual([['foo@mkt', true], ['bar@mkt', false]]);
    });

    it.each(['installed', 'settings'])('rejects naming a corrupt %s file, without quoting its content', async (which) => {
      fs.writeFileSync(file[which](), 'sk-secret {');
      const err = await read().then(() => null, (e) => e);
      expect(err?.message).toContain(file[which]());
      expect(err.message).toMatch(/not valid JSON/);
      expect(err.message).not.toContain('sk-secret');
    });

    it.each(['installed', 'settings'])('rejects naming a %s file it cannot read', async (which) => {
      // A directory in the file's place: EISDIR, which fails for root too.
      fs.rmSync(file[which]());
      fs.mkdirSync(file[which]());
      const err = await read().then(() => null, (e) => e);
      expect(err?.message).toContain(file[which]());
      expect(err.message).toMatch(/EISDIR/);
    });

    it('a missing installed_plugins.json is an empty list', async () => {
      fs.rmSync(file.installed());
      expect(await read()).toEqual([]);
    });

    it('a missing settings.json means no enabled plugins', async () => {
      fs.rmSync(file.settings());
      expect((await read()).map((p) => [p.key, p.enabled])).toEqual([['foo@mkt', false], ['bar@mkt', false]]);
    });
  });

  it('listInstalled without strict still swallows corrupt files', () => {
    fs.writeFileSync(file.settings(), '{');
    expect(pi.listInstalled(home).map((p) => p.enabled)).toEqual([false, false]);
    fs.writeFileSync(file.installed(), '{');
    expect(pi.listInstalled(home)).toEqual([]);
    expect(pi.isInstalled('foo@mkt', home)).toBe(false);
  });
});
