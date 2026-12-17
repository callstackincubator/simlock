---
name: garden-notes
description: Weekly routine — check every note under `.agents/memory/` against the code and the tools, move one that has matured into the check, manual, skill or rule that should hold it, delete one that is false or done, and land one PR. Use when a routine or the user says "garden notes" or "clean up the notes".
model: sonnet
effort: low
---

# Garden notes

Rules: documentation rules 10 to 12 in
`docs/internal/agent-rules/documentation.md`, and `delivery.md` rules 14
and 15. You are the author of this PR: there is no issue and no
implementer. A note is a holding place: it leaves when a stronger place
can hold its fact, and when its fact stops being true.

## 1. Workspace and list

```bash
[ "$(git rev-parse --is-shallow-repository)" = true ] && git fetch -q --unshallow
git fetch -q origin
dir=$(.agents/scripts/worktree.sh chore/garden-notes-$(date +%F)) && cd "$dir"
ls .agents/memory/ 2>/dev/null
node .agents/scripts/notes.mjs --check; echo "exit $?"
```

No notes: report `PR: none` and stop. Each line the check prints is a
defect to fix in step 2.

## 2. Judge each note

Read the note, then what it is about. Take the first row that fits:

| What you find                                                            | Do                                                                                        |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| The fact is false now, or a check, manual, skill or rule already says it | Delete the note.                                                                          |
| A check could see the mistake the note warns of                          | Leave the note, and name it under `Checks` in the report: a check is a task, not this PR. |
| The fact is a trap or a step of a task a skill covers                    | Move it into that skill, where the step is, and delete the note.                          |
| The fact is a trap or an invariant inside one module                     | Move it into that module's manual (rule 7), and delete the note.                          |
| The fact holds and has no stronger place                                 | Keep it. Fix what the check printed; set `date` to today only when you tested the fact.   |
| You cannot tell whether it still holds                                   | Keep it unchanged and name it under `Unverified` in the report.                           |

Test a fact where a command can: the version it names against the tool
installed, the setting against the file, the path against the tree. Never
reword a note to sound more certain than its evidence.

A move changes prose only: no code line, no test, no script.

## 3. Commit

Nothing changed: report `PR: none` and stop.

```bash
node .agents/scripts/notes.mjs --check
pnpm exec vitest run --project unit src/memory.repo.test.ts src/skills.repo.test.ts src/docs-manuals.repo.test.ts
git add -A && git commit -m "chore(memory): <n> notes moved to a stronger place, <m> deleted"
git push -u origin HEAD
gh api -X POST repos/<owner>/<repo>/pulls -f title="chore(memory): <n> notes moved to a stronger place, <m> deleted" \
  -f head="$(git branch --show-current)" -f base=main -F draft=true -F body=@<scratch>/pr.md -q .number
```

The body: one line per note that moved or went, with where to or why, and
`*Written by an agent.*`.

## 4. Review and merge

Follow `.claude/skills/make-change/references/finish.md`.

## Report

```
Routine: garden-notes  Notes: <n>  Moved: <m>  Deleted: <d>  Kept: <k>
Checks: <note> — <the check it asks for>, ... | none
Unverified: <note>, ... | none
PR: #M merged | #M open (<why>) | none
```
