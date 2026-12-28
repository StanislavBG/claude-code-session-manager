/**
 * weeklyDocChecks.cjs — find and run a project's own doc tests, so the weekly
 * review can undo its edits when one fails.
 *
 * Commands come only from the committed `## Doc checks` list in
 * md-network/steering.md, else the package.json `lint:docs` script; never from
 * a model's answer. They run without a shell, under the scheduler's gate rules.
 */
'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const { opsPath } = require('../opsOwnership.cjs');
const { execGit } = require('../git/gitExec.cjs');
const { readJsonOr } = require('../util/atomicFs.cjs');
const { explainChain, runIsolatedSequence } = require('../scheduler/definitionOfDone.cjs');

const MAX_COMMANDS = 10;
const TAIL_CHARS = 2000;
const PACKAGE_COMMAND = 'timeout 120 npm run lint:docs';

const errorText = (e) => (e instanceof Error ? e.message : String(e));

/** Items of the `## Doc checks` section, or null when there is no such section. */
function parseSection(text) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => /^## Doc checks\s*$/.test(l));
  if (start < 0) return null;
  const items = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith('## ')) break;
    if (!line.startsWith('- ')) continue;
    const item = line.slice(2).trim().replace(/^`([^`]*)`$/, '$1').trim();
    if (item) items.push(item);
  }
  return items;
}

/** Why the file is not exactly what a human committed, or null when it is. */
async function uncommittedReason(file) {
  const dir = path.dirname(file);
  const name = path.basename(file);
  try {
    // An ignored file has an empty `git status`, so tracking is asked first.
    if (!(await execGit(dir, ['ls-files', '--', name])).trim()) return 'it is not tracked in git';
    if ((await execGit(dir, ['status', '--porcelain', '--', name])).trim()) return 'it has uncommitted changes';
    return null;
  } catch (e) {
    return `git could not check it: ${errorText(e)}`;
  }
}

/** Commands from steering.md; `errors` says why a listed section gave none or was cut. */
async function steeringCommands(cwd) {
  let file;
  let text;
  try {
    file = opsPath(cwd, 'md-network', 'steering.md');
    text = await fsp.readFile(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return { commands: [], errors: [] };
    return { commands: [], errors: [`steering.md could not be read: ${errorText(e)}`] };
  }
  const items = parseSection(text);
  if (!items) return { commands: [], errors: [] };
  const reason = await uncommittedReason(file);
  if (reason) return { commands: [], errors: [`"## Doc checks" in steering.md was ignored: ${reason}`] };
  if (!items.length) return { commands: [], errors: ['"## Doc checks" in steering.md has no items'] };
  const errors = items.length > MAX_COMMANDS
    ? [`"## Doc checks" in steering.md lists ${items.length} commands; only the first ${MAX_COMMANDS} are used`]
    : [];
  return { commands: items.slice(0, MAX_COMMANDS), errors };
}

/**
 * @param {string} cwd project root
 * @returns {Promise<{ commands: string[], source: 'steering'|'package'|'none', errors: string[] }>}
 */
async function resolveDocChecks(cwd) {
  const { commands, errors } = await steeringCommands(cwd);
  if (commands.length) return { commands, source: 'steering', errors };
  const pkg = typeof cwd === 'string' ? await readJsonOr(path.join(cwd, 'package.json'), null) : null;
  const script = pkg?.scripts?.['lint:docs'];
  if (typeof script === 'string' && script.trim()) return { commands: [PACKAGE_COMMAND], source: 'package', errors };
  return { commands: [], source: 'none', errors };
}

/**
 * Run the project's doc checks in order, stopping at the first that is not a
 * clean pass. `tail` holds that command's output, or the reason nothing ran.
 * Never throws.
 *
 * @param {string} cwd project root
 * @returns {Promise<{ status: 'green'|'red'|'none', command: string|null, tail: string }>}
 */
async function runDocChecks(cwd) {
  let current = null;
  try {
    const { commands, errors } = await resolveDocChecks(cwd);
    if (!commands.length) {
      return errors.length
        ? { status: 'red', command: null, tail: errors.join('\n') }
        : { status: 'none', command: null, tail: '' };
    }
    // Check every command before running any: a typo must not cost a full run.
    const planned = [];
    for (const command of commands) {
      const chain = explainChain(command);
      if (!chain.ok) return { status: 'red', command, tail: chain.error };
      planned.push({ command, steps: chain.steps });
    }
    for (const { command, steps } of planned) {
      current = command;
      const { status, results } = await runIsolatedSequence(steps, { cwd });
      // A command that exits 0 on SIGTERM counts as 'pass' there, so look for a timeout too.
      const timedOut = results.find((r) => r.timedOut);
      if (status !== 'green' || timedOut) {
        const failing = timedOut || results[results.length - 1];
        return { status: 'red', command, tail: String(failing?.outputTail ?? '').slice(-TAIL_CHARS) };
      }
    }
    return { status: 'green', command: null, tail: '' };
  } catch (e) {
    return { status: 'red', command: current, tail: errorText(e).slice(-TAIL_CHARS) };
  }
}

module.exports = { resolveDocChecks, runDocChecks };
