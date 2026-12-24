# Drift check and review record

## Contents

- [Running the script](#running-the-script)
- [Path conventions](#path-conventions)
- [First run: exclude history](#first-run-exclude-history)
- [Drift check mode](#drift-check-mode)
- [Review record](#review-record)
- [The map's maintainer comment](#the-maps-maintainer-comment)

## Running the script

The script is dependency-free Node. Run it through the skill's base directory:

```
node <skill base dir>/scripts/drift-check.cjs --root <repo>
```

### Flags

| Flag | Meaning |
| --- | --- |
| `--root <dir>` | Repo to check. Defaults to the current directory. Must be a directory. |
| `--map <path>` | The entry map. Default: the first file that holds the maintainer comment, searched in this order: the root CLAUDE.md, the root AGENTS.md, then the `.md` files those two import directly with at-sign imports (see below). When the root CLAUDE.md is a stub (its first non-blank line is `@AGENTS.md`), the root AGENTS.md is searched first, and it is the map if no file holds the comment. |
| `--file <path>` | Check only this file. Repeat for each file. Default: every tracked `.md` file (all `.md` files outside `.git` and `node_modules` when the repo is not git). |
| `--exclude <prefix>` | Skip files whose repo-relative path starts with the prefix. Repeat as needed. |
| `--checks <list>` | Comma list from `links`, `paths`, `limits`, `contents`, `pairs`, `orphans`, `duplicates`. Default: the first five. `pairs` checks the AGENTS.md pair layout (a CLAUDE.md stub that imports the AGENTS.md beside it). `orphans` is opt-in: it reports docs the root CLAUDE.md never reaches, by the [link convention](SKILL.md#what-counts-as-a-link) in SKILL.md. `duplicates` is opt-in: it reports pairs of checked docs that share the same text. |
| `--strict-paths` | Report `unanchored-path` findings, and treat a link starting with `/` that matches no file as broken. Off by default. |

A flag that needs a value fails if the value is missing or starts with `--`.

### Output

One JSON object on stdout, with its keys in this order:

- `root`: the resolved repo root.
- `map`: the map file used, or null.
- `notes`: plain-text caveats, such as `no md-network-map comment found; the 70-line map limit was not applied`. Read it: an empty map means the map limit never ran.
- `findings`: a list, sorted by file then line.
- `counts`: findings per kind.
- `checkedFiles`: the repo-relative files checked.

`checkedFiles` comes last, so a long file list never hides the findings in a cut-off view of the output.

### Finding kinds

| Kind | Fields | Raised when |
| --- | --- | --- |
| `broken-link` | file, line, target | A markdown link to a file does not resolve, relative to the doc or to the repo root. URLs and `#anchors` are skipped. A missing target that git ignores (runtime state) is not reported, the same exemption the paths check has. |
| `missing-path` | file, line, target | An inline code span that is a path candidate does not exist (relative to the root or the doc), no tracked file matches it as a suffix, and git does not ignore it. |
| `unanchored-path` | file, line, target, matches | Only with `--strict-paths`. The span does not resolve from the root or the doc, but tracked files match it as a path suffix or folder. The doc names the path without its full prefix. |
| `over-line-limit` | file, lines, expandedLines, limit | A CLAUDE.md, AGENTS.md or unscoped `.claude/rules` file has more than 200 lines, or the map has more than 70. `expandedLines` counts the file plus every `.md` it pulls in with an at-sign import (up to 4 hops, each file once); the limit applies to `expandedLines`. |
| `no-contents-list` | file, lines | A doc over 100 lines has no Contents heading and no list of anchor links near the top. |
| `claude-md-stub-missing-import` | file | Check `pairs`. A CLAUDE.md has an AGENTS.md in the same folder, but its first non-blank line is not `@AGENTS.md`. Claude Code then never loads that AGENTS.md. |
| `agents-md-not-loaded` | file | Check `pairs`. An AGENTS.md has no CLAUDE.md in its folder while the repo root has a CLAUDE.md. Claude Code never auto-loads it; add a CLAUDE.md stub whose first line is `@AGENTS.md`. |
| `fact-in-both` | file, claudeFile, agentsFile, line, agentsLine, text | Check `pairs`. A non-blank, non-heading line outside code fences is in both files of a CLAUDE.md / AGENTS.md pair after the duplicate check's normalization (`mdDuplicates.cjs` `normalize`). `file` = `claudeFile`; `line` is its line in CLAUDE.md, `agentsLine` its line in AGENTS.md. Keep it in AGENTS.md only. |
| `orphan` | file | Only with `--checks orphans` (opt-in). No chain of references from the root CLAUDE.md reaches this checked doc, by SKILL.md's [link convention](SKILL.md#what-counts-as-a-link): markdown links and `<x.md>` autolinks, backticked `.md` paths (repo-root form first, then doc-relative) and at-sign imports, outside fences and HTML comments. All tracked docs carry reachability; `--exclude` and `--file` only limit what is reported. No root CLAUDE.md adds a note instead. Keep history collections out with `--exclude`. |
| `duplicate` | file, other, sharedRuns, detail (also `type: 'duplicate'`) | Only with `--checks duplicates` (opt-in). Two checked docs share at least 10 distinct runs of 8 consecutive words (`scripts/mdDuplicates.cjs` `findDuplicates`, the same function the app's scan runs); `file` is the first doc in path order, `other` the second. Code fences and link targets are ignored; text found in more than 6 docs is boilerplate and skipped. Pairs accepted on purpose are left out: list each as `{ a, b, reason }` (either order) in `mdNetwork.acceptedDuplicates` of the root `.session-manager.json`; a malformed entry is skipped and named in `notes`. Keep history collections out with `--exclude`. |

Links and code spans inside fenced code blocks and HTML comments are ignored.

Rules the script applies:

- Path candidate: a code span is checked only if it has a slash, no spaces or glob/placeholder characters, no leading tilde, slash or at-sign, no URL scheme, and no domain-like first segment. It is then checked only if it is anchored: its last segment has a file extension, it ends in a slash, or its first segment exists at the repo root. A span like foo/bar with none of these is skipped. Everything from the first colon after the first slash is dropped first: a line (:12, :12-20, :7,9), a symbol (:run_claude) or a test name (::test_name). Only the file is checked, never whether the line or symbol exists; a missing file is reported with or without a suffix.
- Site route: a link starting with a single slash that does not exist under the repo root is treated as a website route and skipped. `--strict-paths` turns that skip off.
- Ignore marker: a line that contains the marker `<!-- drift-check-ignore -->` is skipped by the link and path checks.
- Ellipsis rule: a span with a `...` segment, such as src/.../x.ts, is a placeholder and is skipped.
- Map detection: without `--map`, the script looks for the maintainer comment in the root CLAUDE.md and AGENTS.md, then in the `.md` files inside the repo that they import directly with at-sign imports. Only those direct imports (one hop) are searched, not the files they import in turn. The first file with the comment is the map. When the root CLAUDE.md's first non-blank line is `@AGENTS.md` and the root AGENTS.md exists, AGENTS.md is searched first, and with no comment anywhere it is the map.

## Path conventions

A backticked path claims the file exists in this repo and, when it names a `.md` doc, counts as a link per SKILL.md. The script checks every such span, so write paths that legitimately do not exist here in a form it skips:

- A path in another repo: use a repo prefix and colon, such as Bilko:server/x.ts. The script skips it like a URL scheme. A ~/Projects/<repo>/ path also works, because a leading tilde is skipped.
- A retired or forbidden path named on purpose: write it in plain text, without backticks. Or end its line with the `<!-- drift-check-ignore -->` marker.
- A placeholder: a span with a `...` segment is skipped.

Write examples in plain text, not backticks, unless the path really exists.

Template placeholders: the links check skips a link target that contains double curly braces, a dollar sign followed by curly braces, or an angle-bracket placeholder such as repo in angle brackets. These are template fill-ins, not real paths.

Template folders: a folder of templates, such as docs/templates, holds relative links that only resolve once the template is rendered somewhere else. Pass each such folder as its own `--exclude` prefix, and record the flag in the review record's Drift-check command line.

## First run: exclude history

Machine-written history and runtime folders (job logs, archived PRDs, review records, generated reports) hold thousands of stale path mentions and drown real findings. On the first Full review:

1. From the census, list every history and runtime folder.
2. Pass each one as its own `--exclude` prefix, for example `--exclude <folder>/`.
3. Run the script. If findings still come mostly from one folder, exclude it too.
4. Write the exact flags into the review record's Drift-check command line.
5. Drift check mode reuses those flags unchanged.

### Exit codes

- 0: no findings.
- 1: one or more findings. The JSON is still printed.
- 2: usage error (unknown flag, missing value, unknown check, bad root or map). A message goes to stderr.

### Use as a gate

Put the script on a `/develop` gate line. Exit 1 fails the gate:

```
timeout 120 node <skill base dir>/scripts/drift-check.cjs --root . --checks links,limits,contents
```

Use `--checks links,limits,contents` when a doc legitimately names paths that do not exist yet. Run all four checks in the scheduled sweep.

### Use in CI or on a schedule

One CI step, run on every pull request and on a weekly cron:

```
- name: Markdown network drift check
  run: node <skill base dir>/scripts/drift-check.cjs --root .
```

Replace the placeholder with the script's installed location. The step fails on any finding, and the JSON in the log lists them. A scheduled run catches rot that no pull request touched, such as a path removed from the code.

## Drift check mode

Drift check mode reviews only what changed since the last review.

1. Find the newest record: the file with the latest date among session-manager-operations/reviews/docs/<date>-md-network.md, or the project's own reviews folder. Read its Base commit, Map and Drift-check command.
2. If there is no record, stop and run a Full review instead. Also run a Full review when the record is stale by restructure: its Verdicts table names docs that no longer exist, or its Base commit is not an ancestor of HEAD (check with `git merge-base --is-ancestor <base> HEAD`). A diff from such a base is not a trustworthy list of changes.
3. List the changed files: `git diff --name-only <base>..HEAD`. Keep only the `.md` files that still exist.
4. Run the script with one `--file` per changed `.md` file, plus the `--map` and `--exclude` flags the record used:
   `node <skill base dir>/scripts/drift-check.cjs --root <repo> --file <changed.md> --map <map> --exclude <prefix>`
5. Run audit steps 1 (Census), 3 (Links and consumers) and 4 (Truth check) on those files only. A changed code file can make an unchanged doc stale, so also check docs that cite the changed code.
6. Report: script findings, census changes, new duplicated facts, wrong claims. Change no files until the human approves.
7. After approval, commit a new review record whose Base commit is the current HEAD.

## Review record

Every review, Full or Drift check, ends with one dated record, committed with the work. It is the next drift check's baseline.

Path: session-manager-operations/reviews/docs/<YYYY-MM-DD>-md-network.md (or the project's own reviews folder). Use one record per day; a second record on the same date takes a -2 suffix (and -3, and so on). Commit it last, so Base commit is the commit just before it. When `git check-ignore -q <record path>` exits 0, git ignores the path: do not commit or force-add the record, and set Base commit to HEAD.

Template:

```
# Markdown network review <YYYY-MM-DD>

- Date: <YYYY-MM-DD>
- Mode: Full review | Drift check
- Scope: <folder, or the whole project>
- Session: <Epic id of the session that ran the review>
- Base commit: <full sha of HEAD when the review finished>
- Owner: <name or team that owns the map>
- Map: <path of the entry map>
- Drift-check command: node <skill base dir>/scripts/drift-check.cjs --root <repo> --map <map> --exclude <prefix> ...
- Findings counts: broken-link N, missing-path N, over-line-limit N, no-contents-list N
- Census summary: <files> files, <lines> lines, <pct>% machine-written

## Verdicts

| Doc | Verdict | Topic doc |
| --- | --- | --- |
| <path> | KEEP-TOPIC / MERGE-INTO / SHRINK-TO-POINTER / MOVE-TO-OWNING-REPO / DELETE | <doc that owns the facts> |

## Decisions

- <decision, and why>

## Follow-up PRDs

- <PRD id or slug, one line each, or "none">

## Next review due

<YYYY-MM-DD, 3 to 6 months out>
```

Rules:

- Drift-check command holds the exact flags, so the next run repeats the same scope and exclusions.
- Base commit is a full sha. A short sha or a branch name drifts.
- Session lets Project Home link the record to its session and validation record.
- In a Drift check record, the Verdicts table lists only the files reviewed.
- Next review due is also due after a major model release.

## The map's maintainer comment

The map carries one HTML comment, so the script and the next reviewer can find it and its owner:

```
<!-- md-network-map owner: <name> last-review: <YYYY-MM-DD> -->
```

Put the comment in the map file itself. The map may be an imported file: when the root CLAUDE.md pulls in docs/map.md with an at-sign import, the comment goes in docs/map.md.

Without `--map`, the script searches the root CLAUDE.md, then the root AGENTS.md, then the `.md` files those two import directly with at-sign imports. The first file that has the comment is the map, and it gets the 70-line limit. A root CLAUDE.md stub (first non-blank line `@AGENTS.md`) puts the root AGENTS.md first, and makes it the map when no file has the comment.

Do not put the comment in a CLAUDE.md that only imports the map. That makes CLAUDE.md the map, so CLAUDE.md plus everything it imports is held to the 70-line limit, and the real map gets no limit of its own. On the Bilko repo, moving the comment from docs/map.md to CLAUDE.md gave a false over-line-limit finding: CLAUDE.md had 45 lines, 93 with its imports, against a limit of 70.

Update `last-review` in the same commit as each review record.

Claude Code strips block-level HTML comments, such as this one on its own line, from CLAUDE.md and from the files it imports before the model reads them. There the comment costs no context. A tool that returns the raw file text does not strip it: the Read tool, an MCP server, or a script. If a project's tool serves the map to a model, strip the comment in that tool.
