# Fix findings reference

Use this for Fix findings mode. The owner picked findings on the MD network fix list and pressed Fix or Fix all. This file says how to fix each kind, when a duplicate stays, and how to finish.

## Contents

- [Before you change a file](#before-you-change-a-file)
- [Fix rule per kind](#fix-rule-per-kind)
- [When a duplicate stays](#when-a-duplicate-stays)
- [How to work](#how-to-work)
- [Finish](#finish)

## Before you change a file

- **No findings listed: change no files.** Say that Fix and Fix all on the fix list pick the findings, and point to Review MD network for a report. Then stop.
- **The press is the approval, for the listed findings only.** Do not ask again. Do not fix anything else you notice; name it at the end.
- **Re-check each finding against the tree first.** Open the named files. If the problem is already gone, close the finding as already gone and change nothing for it.
- **An owner's note on a finding outranks the suggested fix.** Where the note and the rules below differ, do what the note says.

## Fix rule per kind

| Kind | Fix |
| --- | --- |
| `duplicate` | Keep the text in the named keeper. Replace the copy with a link to it. |
| `broken-link` | Repoint the link to the moved file. If there is none, remove the link. |
| `orphan` | Link the doc from the right topic doc, fold it into one, or declare its folder as history. |

**`duplicate`**
1. Check first whether the pair should stay (next section).
2. Compare the two texts line by line. Move every fact that only the copy holds into the keeper. Lose none.
3. Replace the copied text with one link to the keeper. Leave the rest of the doc alone.
4. If no keeper is named, keep the doc that owns the topic, and say which one you chose.

**`broken-link`**
1. Look for the moved file: search the tree by file name, then look for the old path in `git log -M --diff-filter=R --name-status`.
2. Found: repoint the link. Not found: remove the link and keep the sentence true without it.
3. The target exists only on this machine (git does not track it): track it if other readers need it and it is not ignored, private or runtime state. Otherwise unlink it.

**`orphan`**
1. Still useful on its own: link it from the topic doc that covers its subject, not from the map by default.
2. Only a few facts still matter: fold them into that topic doc. The emptied doc then falls under step 4.
3. In a folder of dated records or generated output: add that folder to `mdNetwork.history` in the root `.session-manager.json`, which git must track (see [When a duplicate stays](#when-a-duplicate-stays)).
4. Delete a doc only when plan.md's DELETE rule allows it. If any part of that rule fails, use steps 1-3 or leave a short pointer.

## When a duplicate stays

Keep both copies when either is true:

- A program or a headless run loads each file alone, so a link would leave that reader without the text.
- The owner's note says keep it.

Record the pair in the root `.session-manager.json` under `mdNetwork.acceptedDuplicates`. Without the record the next scan reports it again.

```json
{
  "mdNetwork": {
    "acceptedDuplicates": [
      {
        "a": "agents/reviewer.md",
        "b": "agents/writer.md",
        "reason": "Each headless run loads one persona file alone."
      }
    ]
  }
}
```

- `a` and `b` are the two paths as the finding shows them, in either order.
- All three fields must be non-empty text, or the scan skips the entry with a warning.
- Add to the file. Keep its other keys and entries.
- The app reads this file only when git tracks it. Commit it with the change, including when it is new.
- If git ignores the file, do not force-add it or edit ignore rules. Report that the findings the entry was meant to clear (a kept pair, or a history folder's docs) will stay on the fix list until the owner tracks the file.

## How to work

- **Small, obvious doc edits:** make them inline and commit them, staging only the paths you changed.
- **Larger rewrites, or files read by code:** plan them through `/develop`. Search for the file's path and name in code, scripts, tests and config to learn whether code reads it.
- **Checks:** run the project's own doc checks, such as a docs lint, before you commit. Fix what your edits broke.

## Finish

End with one outcome per listed finding, and leave none out:

- **Fixed:** what changed, and the commit or the queued PRD.
- **Kept on purpose:** the reason, as recorded.
- **Already gone:** what the re-check showed.
