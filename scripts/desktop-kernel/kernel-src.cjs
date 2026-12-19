'use strict';
/**
 * kernel-src.cjs — shared helpers for the desktop-kernel scripts: locate the
 * upstream Freefall checkout, check it is at a tag, and export that tag into
 * a throwaway directory (never touching the given checkout).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const PATCHES_ROOT = path.join(__dirname, 'patches');

function defaultSrc(env = process.env) {
  return env.FREEFALL_SRC || path.join(os.homedir(), 'Projects', 'freefall');
}

function git(cwd, args, opts = {}) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...opts,
  });
}

function readable(dir) {
  try {
    fs.accessSync(dir, fs.constants.R_OK | fs.constants.X_OK);
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** null when `src` is a git checkout whose HEAD is `tag`; else the reason. */
function atTagProblem(src, tag) {
  let top;
  try {
    top = git(src, ['rev-parse', '--show-toplevel']).trim();
  } catch {
    return `not-a-git-checkout ${src}`;
  }
  if (path.resolve(top) !== path.resolve(src)) return `not-a-git-checkout ${src} (inside ${top})`;
  let want;
  try {
    want = git(src, ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`]).trim();
  } catch {
    return `no-tag ${tag} in ${src}`;
  }
  const head = git(src, ['rev-parse', 'HEAD']).trim();
  if (head !== want) return `not-at-tag ${tag} (HEAD ${head.slice(0, 12)})`;
  return null;
}

/**
 * Export `tag` from `src` into a fresh temp dir, made a git repo.
 * tar runs with cwd=dir and a relative archive name: Git-for-Windows GNU tar
 * reads `C:\...` as a remote host, so no absolute path may reach it.
 */
function exportTag(src, tag, prefix = 'sm-desktop-kernel-', exec = execFileSync) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), prefix));
  const tar = path.join(dir, '.export.tar');
  git(src, ['archive', '--format=tar', '-o', tar, tag]);
  exec('tar', ['-xf', '.export.tar'], { cwd: dir });
  fs.rmSync(tar);
  execFileSync('git', ['init', '-q', dir]);
  return dir;
}

function listPatches(tag, root = PATCHES_ROOT) {
  const dir = path.join(root, tag);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.patch'))
    .sort()
    .map((f) => path.join(dir, f));
}

module.exports = { PATCHES_ROOT, defaultSrc, git, readable, atTagProblem, exportTag, listPatches };
