---
name: maintaining-md-network
description: >-
  Reviews, audits or drift-checks a project's CLAUDE.md and wider markdown
  network (CLAUDE.md, AGENTS.md, rules, skills, docs, READMEs, auto memory) so
  agents start from one short entry map and find each fact in exactly one
  place, with nothing stale. Use when the user asks to review, audit, clean up,
  restructure or drift-check a project's CLAUDE.md or docs, when the Review MD
  network macro runs, when the MD network Fix button passes findings, or says
  "/maintaining-md-network". Takes a Scope and a Mode (Full review, Drift check,
  Weekly consolidation or Fix findings).
---

# maintaining-md-network

**Goal:** every agent that works on or with this project starts from one short entry map, follows links to a few topic docs, and finds each fact in exactly one place, with nothing stale.

## Inputs

- **Scope:** a folder, or the whole project (default).
- **Mode:** Full review, Drift check, Weekly consolidation or Fix findings.
- **Findings:** Fix findings mode only. The findings the owner picked, each with an optional note.

## Rule

Research and report in the first turn. Change no files until the human approves, then plan the work with `/develop`.

Fix findings mode is exempt: the owner's press already approved the listed findings, and only those. Fix them in the first turn as fix-findings.md says. With no findings listed, change no files.

## What counts as a link

A doc reference in the map, an owner pointer or any doc is a link when it is one of:
- a markdown link [text](path);
- a backticked repo-root path to an existing `.md` file;
- an @path.md import.

All three count for reachability in Project Home's link map and in drift-check's orphans check. Prefer markdown links where humans read the doc rendered.

## References

Each is one level deep; none links another, except audit.md's census step, which links placement.md's pair rule.

- [placement.md](placement.md): read when deciding where a kind of instruction belongs, or what moves into a skill, rule, hook or subagent.
- [audit.md](audit.md): read for steps 1-4 (census, audiences, links, truth check), the time box and the subagent brief.
- [plan.md](plan.md): read for the report contents, verdicts, history and runtime state, the `/develop` order and cross-repo routing.
- [drift-check.md](drift-check.md): read for Drift check mode, running the script and the review record.
- [weekly-consolidation.md](weekly-consolidation.md): read for Weekly consolidation mode: inputs, change kinds, caps, the record, apply and undo.
- [fix-findings.md](fix-findings.md): read for Fix findings mode: the fix rule per kind, duplicates kept on purpose, and the outcome list.
- [migrate-to-agents-md.md](migrate-to-agents-md.md): read when moving a project's CLAUDE.md text into AGENTS.md.

The script is `<skill base dir>/scripts/drift-check.cjs`.

## Full review

Copy this checklist and tick it off:

```
Full review
- [ ] 1. Census of every instruction and doc file (audit.md)
- [ ] 2. Audiences and entry points (audit.md)
- [ ] 3. Links and consumers (audit.md)
- [ ] 4. Truth check against code and config (audit.md)
- [ ] 5. Report: proposed network, one-home table, verdicts, placement, maintenance plan (plan.md, placement.md)
- [ ] 6. After approval, plan with /develop in the order plan.md gives; commit the review record (plan.md, drift-check.md)
- [ ] 7. Route cross-repo findings (plan.md)
```

## Drift check

Copy this checklist and tick it off:

```
Drift check
- [ ] Run the script over the changed files (drift-check.md)
- [ ] Re-do census, links and truth check only for files changed since the last review record (audit.md steps 1, 3, 4)
- [ ] Report findings; change no files until approved
- [ ] After approval, fix with /develop and write a new review record (drift-check.md)
```

## Weekly consolidation

Copy this checklist and tick it off:

```
Weekly consolidation
As the weekly Task (weekly-consolidation.md)
- [ ] Gather memory, network, batch files, Lessons blocks, steering file
- [ ] One reader per 2 batch files finds patterns; keep those seen in 2+ sessions
- [ ] Answer with the record and the edit list; write no file, the app applies the fixes
When a person presses the macro
- [ ] Find the newest weekly record; if nothing in it is open, start a review and stop
- [ ] Walk only the open rows: new lessons, new skills, permission changes, and fixes the app could not apply
- [ ] Apply the accepted rows; mark each accepted or rejected in the committed record
```

## Fix findings

Copy this checklist and tick it off:

```
Fix findings
- [ ] No findings listed: change no files, say how to pick them, stop (fix-findings.md)
- [ ] Re-check each listed finding against the tree; close the ones already gone
- [ ] Fix each by its kind's rule, the owner's note first; record duplicates kept on purpose
- [ ] Small doc edits inline and committed; larger rewrites or files read by code through /develop
- [ ] Run the project's doc checks; end with one outcome per finding
```
