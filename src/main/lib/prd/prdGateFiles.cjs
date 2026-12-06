'use strict';

/**
 * prdGateFiles.cjs — pure validate + render helpers for a PRD's `gate` and
 * `files` fields (gate-and-files-in-PRD-body unit).
 *
 * Why: 74% of parked jobs had no gate the scheduler could read. The planner
 * now declares the gate commands and the files list when it calls
 * scheduler_create_prd; prdCreate.cjs's createPrd() validates them with the
 * functions here, then renders them as two PRD body sections (`# Files`,
 * `# Gate`). `resolveGate`/`parseChain` in definitionOfDone.cjs already read
 * a fenced ```gate block back — renderGateSection's output must round-trip
 * through them unchanged (checked by createPrd(), not here).
 *
 * No I/O, no scheduler imports — pure string-in, string/array-out.
 */

const { parseChain, explainChain, isNoneGate } = require('../scheduler/definitionOfDone.cjs');

const GATE_MIN_ENTRIES = 1;
const GATE_MAX_ENTRIES = 10;
const GATE_ENTRY_MAX_CHARS = 500;
const FILES_MIN_ENTRIES = 1;
const FILES_MAX_ENTRIES = 50;
const FILES_ENTRY_MAX_CHARS = 300;

const NONE_GATE_WARNING =
  'Gate is none: the scheduler cannot re-check this PRD. Use none only for docs or config with no runnable check.';

// Same whitespace/control-char rule explainChain's rule 1 uses
// (definitionOfDone.cjs), minus tab — a tab has no legitimate place in a
// repo-relative file path.
const FILES_FOREIGN_WHITESPACE_RE = /[^\S ]|[\u0000-\u0008\u000A-\u001F\u007F]/;

// Chars stripped from a gate entry's first word before comparing it to
// "none" — quotes, plus the punctuation a typo or trailing comment tends to
// add (`none.`, `"none"`, `none!`).
const NONE_PUNCT_STRIP_RE = /^[.,;:!?()[\]{}#'"]+|[.,;:!?()[\]{}#'"]+$/g;

/** Error rule for a gate step that runs the whole unit suite. */
const FULL_SUITE_GATE_RULE =
  'runs the whole unit suite — scope the gate to the PRD\'s own test files (`npx vitest run <path>`); see PRD_AUTHORING.md §8 (never run a full suite in a single PRD). A full suite in a gate pins every core and the CPU load gate holds the whole queue.';

/**
 * True when one parsed gate step (argv after timeout / NAME=value) runs the
 * whole unit suite: `npm test`, `npm run test`, `npm run test:unit`, or
 * `vitest run` / `npx vitest run` with no path argument (flags don't count).
 */
function isFullSuiteStep(argv) {
  const a = argv.slice();
  if (a[0] === 'npm') {
    if (a[1] === 'test' || a[1] === 't') return true;
    return a[1] === 'run' && (a[2] === 'test' || a[2] === 'test:unit');
  }
  if (a[0] === 'npx') a.shift();
  if (a[0] !== 'vitest' || a[1] !== 'run') return false;
  return !a.slice(2).some((t) => !t.startsWith('-'));
}

/** Cut a string to 80 chars for an error message, marking truncation with "…". */
function cut80(s) {
  return s.length > 80 ? `${s.slice(0, 80)}…` : s;
}

/** `<field> entry <n> ("<cut entry>"): <rule>` — the shared error-text shape. */
function entryError(field, index, entry, rule) {
  return `${field} entry ${index} ("${cut80(entry)}"): ${rule}`;
}

/**
 * True when `entry` reads as a typo'd "none" opt-out (`none.`, `"none"`,
 * `none # docs`, `NONE!`) but is not the exact opt-out itself. The exact
 * opt-out (isNoneGate) is never a near-miss.
 */
function isNearMissNone(entry) {
  if (isNoneGate(entry)) return false;
  const firstWord = entry.split(/[ \t]+/)[0] ?? '';
  return /^none$/i.test(firstWord.replace(NONE_PUNCT_STRIP_RE, ''));
}

/**
 * Validate a PRD's `gate` field.
 *
 * @param {unknown} gate
 * @param {{agentType?: string}} [opts] a non-validator PRD gets a warning
 *   for a gate step that runs the whole unit suite.
 * @returns {{ok:true, commands:string[], warnings:string[]}|{ok:false, error:string}}
 *   commands is `['none']` for the opt-out, else the trimmed entries verbatim
 *   (one command chain per entry) — the exact strings renderGateSection and
 *   createPrd's read-back check both work from.
 */
function validateGate(gate, opts = {}) {
  if (!Array.isArray(gate) || gate.length < GATE_MIN_ENTRIES || gate.length > GATE_MAX_ENTRIES) {
    return {
      ok: false,
      error: `gate must have ${GATE_MIN_ENTRIES} to ${GATE_MAX_ENTRIES} entries (got ${Array.isArray(gate) ? gate.length : 0}).`,
    };
  }

  const trimmed = gate.map((e) => (typeof e === 'string' ? e.trim() : e));

  // Per-entry shape rules — run uniformly over every entry, including "none"
  // (it trivially satisfies all of them; the none/mixed semantics are a
  // separate check below). explainChain's result is kept per entry so the
  // missing-timeout warning pass below never re-parses.
  const explainedByEntry = [];
  for (let i = 0; i < trimmed.length; i++) {
    const entry = trimmed[i];
    const idx = i + 1;
    if (typeof entry !== 'string' || entry.length === 0) {
      return { ok: false, error: `gate entry ${idx}: must be a non-empty string.` };
    }
    if (entry.length > GATE_ENTRY_MAX_CHARS) {
      return { ok: false, error: entryError('gate', idx, entry, `must be at most ${GATE_ENTRY_MAX_CHARS} chars.`) };
    }
    if (/[\r\n]/.test(entry)) {
      return { ok: false, error: entryError('gate', idx, entry, 'must not contain a newline.') };
    }
    if (entry.includes('```')) {
      return { ok: false, error: entryError('gate', idx, entry, 'must not contain a triple-backtick run (breaks the fence).') };
    }
    if (entry.startsWith('#')) {
      return { ok: false, error: entryError('gate', idx, entry, 'must not start with "#" — the fence parser drops lines starting with "#".') };
    }
    if (isNearMissNone(entry)) {
      return {
        ok: false,
        error: entryError('gate', idx, entry, 'write exactly none, with nothing else, for a PRD with no runnable check.'),
      };
    }
    const explained = explainChain(entry);
    if (!explained.ok) {
      return { ok: false, error: entryError('gate', idx, entry, explained.error) };
    }
    explainedByEntry.push(explained);
  }

  // "none" semantics: alone it's the opt-out; mixed with anything else it's
  // an error (one PRD cannot be both "no gate" and "here is a gate").
  const noneIdx = trimmed.findIndex((e) => isNoneGate(e));
  if (noneIdx !== -1) {
    if (trimmed.length > 1) {
      return {
        ok: false,
        error: entryError(
          'gate', noneIdx + 1, trimmed[noneIdx],
          '"none" must be the only entry when used — remove the other entries or remove "none".',
        ),
      };
    }
    return { ok: true, commands: ['none'], warnings: [NONE_GATE_WARNING] };
  }

  // Missing-timeout warning (never rejects) — a step without one can hang
  // the run.
  const warnings = [];
  explainedByEntry.forEach((explained, i) => {
    explained.steps.forEach((step, stepIdx) => {
      if (!explained.timeoutGiven[stepIdx]) {
        warnings.push(
          `gate entry ${i + 1} step "${cut80(step.raw)}" does not start with "timeout <seconds>" — a step without a timeout can hang the run.`,
        );
      }
      if (opts.agentType !== 'validator' && isFullSuiteStep(step.argv)) {
        warnings.push(`gate entry ${i + 1} step "${cut80(step.raw)}" ${FULL_SUITE_GATE_RULE}`);
      }
    });
  });

  return { ok: true, commands: trimmed, warnings };
}

/**
 * The one per-entry `files` rule set, shared by validateFiles (create time)
 * and parseFilesSection (read back from any PRD body, including ones written
 * raw outside the API). `entry` must already be trimmed and non-empty.
 *
 * @param {string} entry
 * @returns {{ok:true, path:string}|{ok:false, reason:string}}
 *   path has every leading `./` stripped.
 */
function isValidFilesEntry(entry) {
  if (typeof entry !== 'string' || entry.length === 0) return { ok: false, reason: 'must not be empty.' };
  if (entry.length > FILES_ENTRY_MAX_CHARS) return { ok: false, reason: `must be at most ${FILES_ENTRY_MAX_CHARS} chars.` };
  if (/[\r\n]/.test(entry)) return { ok: false, reason: 'must not contain a newline.' };
  if (FILES_FOREIGN_WHITESPACE_RE.test(entry)) {
    return { ok: false, reason: 'has a character that is not a plain space (for example a tab, a no-break space, or a line break). Retype it.' };
  }
  if (entry.includes('\\')) return { ok: false, reason: 'use "/" between folders, not "\\".' };
  if (entry.includes('`')) return { ok: false, reason: 'must not contain a backtick.' };
  if (entry.startsWith('-')) return { ok: false, reason: 'must not start with "-".' };
  if (entry.startsWith('/') || entry.startsWith('~') || /^[A-Za-z]:/.test(entry)) {
    return { ok: false, reason: 'must be repo-relative — absolute paths are not allowed.' };
  }
  if (entry.includes('*') || entry.includes('?')) return { ok: false, reason: 'must not contain "*" or "?" (no globs).' };

  let normalized = entry;
  while (normalized.startsWith('./')) normalized = normalized.slice(2);
  if (normalized.length === 0) return { ok: false, reason: 'is empty after removing "./".' };
  const segments = normalized.split('/');
  if (segments.includes('..')) return { ok: false, reason: 'must not contain a ".." path segment.' };
  if (segments.includes('.')) return { ok: false, reason: 'must not contain a "." path segment.' };
  if (normalized.includes('//')) return { ok: false, reason: 'must not contain an empty path segment ("//").' };
  return { ok: true, path: normalized };
}

/**
 * Validate a PRD's `files` field.
 *
 * @param {unknown} files
 * @returns {{ok:true, files:string[]}|{ok:false, error:string}}
 *   files is deduped (exact match, order preserved) with every leading `./`
 *   stripped per entry.
 */
function validateFiles(files) {
  if (!Array.isArray(files) || files.length < FILES_MIN_ENTRIES || files.length > FILES_MAX_ENTRIES) {
    return {
      ok: false,
      error: `files must have ${FILES_MIN_ENTRIES} to ${FILES_MAX_ENTRIES} entries (got ${Array.isArray(files) ? files.length : 0}).`,
    };
  }

  const seen = new Set();
  const out = [];
  for (let i = 0; i < files.length; i++) {
    const idx = i + 1;
    const original = files[i];
    if (typeof original !== 'string') {
      return { ok: false, error: `files entry ${idx}: must be a string.` };
    }
    const entry = original.trim();
    if (entry.length === 0) {
      return { ok: false, error: `files entry ${idx}: must not be empty.` };
    }
    const checked = isValidFilesEntry(entry);
    if (!checked.ok) {
      return { ok: false, error: entryError('files', idx, entry, checked.reason) };
    }
    const normalized = checked.path;
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }

  return { ok: true, files: out };
}

/**
 * Render the `# Files` body section as an array of lines (joinable with
 * '\n' alongside the rest of buildPrdBody's bodyLines). `files` must already
 * be validated/normalized (validateFiles's output).
 *
 * @param {string[]} files
 * @returns {string[]}
 */
function renderFilesSection(files) {
  return [
    '# Files', '',
    'Change only these files. If the work needs another file, change it and say why in your report.',
    '',
    ...files.map((f) => `- ${f}`),
    '',
  ];
}

/**
 * Inverse of renderFilesSection: read the bullet entries under the `# Files`
 * heading (up to the next top-level heading) back out of a PRD body. Returns
 * [] when there is no such section; never throws. Each bullet keeps only the
 * paths that pass isValidFilesEntry (see parseFilesEntry) — a trailing note
 * is cut off, a ", " list is split, prose and invalid bullets are dropped,
 * duplicates removed.
 *
 * @param {string} body
 * @returns {string[]}
 */
function parseFilesSection(body) {
  if (typeof body !== 'string') return [];
  const lines = body.split(/\r?\n/);
  const start = lines.findIndex((l) => /^#\s+Files\s*$/.test(l));
  if (start === -1) return [];
  const out = [];
  let inFence = false;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) { inFence = !inFence; continue; }
    if (!inFence && /^#\s/.test(line)) break;
    const m = line.match(/^[-*]\s+(.+?)\s*$/);
    if (!m) continue;
    for (const entry of parseFilesEntry(m[1])) {
      if (!out.includes(entry)) out.push(entry);
    }
  }
  return out;
}

const unwrapTicks = (s) => { const t = s.match(/^`([^`]+)`$/); return (t ? t[1] : s).trim(); };

// Separators a `# Files` bullet uses between a path and a note (or, for
// ", ", between two paths). Matched only when what comes before is a path.
const FILES_NOTE_SEPARATORS = [' (', ' - ', ' — ', ': ', ', '];

/** The validated path when `s` is a valid entry ending in a file extension or "/", else null. */
function pathLikePrefix(s) {
  const lead = unwrapTicks(s);
  if (!lead) return null;
  const checked = isValidFilesEntry(lead);
  if (!checked.ok) return null;
  return /\.[A-Za-z0-9]+$/.test(checked.path) || checked.path.endsWith('/') ? checked.path : null;
}

// Note separators (", " excluded — it lists paths, never a note).
const FILES_WHOLE_TIEBREAK_SEPARATORS = FILES_NOTE_SEPARATORS.filter((sep) => sep !== ', ');

/** True when `text` has no note separator, or the text after its earliest one is a single whitespace-free token. */
function isSingleTokenRemainder(text) {
  let earliest = null;
  for (const sep of FILES_WHOLE_TIEBREAK_SEPARATORS) {
    const at = text.indexOf(sep);
    if (at > 0 && (earliest === null || at < earliest.at)) earliest = { at, sep };
  }
  if (earliest === null) return true;
  const rest = text.slice(earliest.at + earliest.sep.length);
  return rest.length > 0 && !/\s/.test(rest);
}

/**
 * One `# Files` bullet's text -> the paths it names ([] when none). An
 * entry with no ", " that is itself a path (valid, ending in a file
 * extension or "/") is kept whole first, but only when the text after its
 * earliest note separator (" (", " - ", " — ", ": ") is one whitespace-free
 * token — more than one word there is a note. Otherwise walks
 * every separator occurrence (" (", " - ", " — ", ": ", ", ") left to right
 * and splits at the first whose prefix is a path (valid entry ending in a
 * file extension or "/"): after ", " the rest is parsed again as more
 * entries; after any other separator the rest is a note and dropped. With no
 * such split, the whole (unwrapped) entry is kept when it passes
 * isValidFilesEntry — so a spaced path like "docs/A - B.md" round-trips. A
 * whole entry with a space must still look like a path (contain "/", not end
 * in sentence punctuation) — the API allows spaced paths, but a spaced entry
 * with neither is prose.
 *
 * @param {string} raw
 * @returns {string[]}
 */
function parseFilesEntry(raw) {
  const text = unwrapTicks(String(raw).trim());
  if (!text) return [];
  // A whole entry that is itself a path wins over a note split only when the
  // text after its earliest note separator is one whitespace-free token, so
  // "docs/v1.2 - notes.md" is not cut to "docs/v1.2" but "src/a.cjs -
  // renamed from old.cjs" is a note. A ", " list still splits:
  // "src/a.cjs, src/b.cjs" is two paths, not one spaced name.
  if (!text.includes(', ')) {
    const whole = pathLikePrefix(text);
    if (whole && isSingleTokenRemainder(text)) return [whole];
  }
  /** @type {{at:number, sep:string}[]} */
  const hits = [];
  for (const sep of FILES_NOTE_SEPARATORS) {
    for (let at = text.indexOf(sep); at > 0; at = text.indexOf(sep, at + 1)) hits.push({ at, sep });
  }
  hits.sort((a, b) => a.at - b.at);
  for (const { at, sep } of hits) {
    const lead = pathLikePrefix(text.slice(0, at));
    if (!lead) continue;
    if (sep !== ', ') return [lead];
    return [lead, ...parseFilesEntry(text.slice(at + sep.length))];
  }
  const checked = isValidFilesEntry(text);
  if (!checked.ok) return [];
  if (/\s/.test(checked.path) && (!checked.path.includes('/') || /[.,:;!?)]$/.test(checked.path))) return [];
  return [checked.path];
}

/**
 * Render the `# Gate` body section as an array of lines. `commandsOrNone`
 * must already be validated (validateGate's `commands` output) — either
 * `['none']` or the ordered command-chain strings to fence verbatim.
 *
 * @param {string[]} commandsOrNone
 * @returns {string[]}
 */
function renderGateSection(commandsOrNone) {
  const isNone = commandsOrNone.length === 1 && isNoneGate(commandsOrNone[0]);
  if (isNone) {
    return [
      '# Gate', '',
      'This PRD has no runnable check. Check each acceptance criterion by reading the files.',
      '',
      '```gate',
      'none',
      '```',
      '',
    ];
  }
  return [
    '# Gate', '',
    'Run these commands last, in order. Each must exit 0.',
    '',
    '```gate',
    ...commandsOrNone,
    '```',
    '',
  ];
}

module.exports = {
  NONE_GATE_WARNING,
  validateGate,
  validateFiles,
  renderFilesSection,
  parseFilesSection,
  renderGateSection,
};
