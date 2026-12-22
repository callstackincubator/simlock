---
name: remember
description: Write down a fact a later session on any machine will need, in the strongest place that can hold it — a check, a hook message, a manual, a skill, or else a dated note under `.agents/memory/` that git carries to every machine. Use when the user says "remember this", "note that", "don't forget", "save this for next time" or "add this to memory", when you learned something about this project, a tool or the harness that cost time and that no file records, when a note you were sent turned out wrong, or whenever you would otherwise write to the harness's own memory, which this repository turns off.
---

# Remember

This repository keeps no memory on one machine: Claude Code's own is off
in `.claude/settings.json`, because what one machine remembers the next
one, another harness and a sub-agent never see. What is worth keeping
goes in the repository, in the strongest place that can hold it
(documentation rules 10 and 12 in
`docs/internal/agent-rules/documentation.md`).

## 1. Is it worth keeping?

Keep a fact that would change what a later session does and that it
cannot read from the code, the docs or `git log`. Do not keep:

- what the code or a doc already says;
- the state of a task, a plan, or what a PR did: the issue, the PR and
  git hold those;
- what only this conversation needs.

When the user asks to remember one of those, say where it already lives
and write nothing.

## 2. Is it public?

This repository is public, and so is every note. Never write down a
person's details, a customer, a competitor, a price, an unreleased plan,
a credential, or a path or setting of one machine. Tell the user it was
not saved and why; where it goes instead is theirs to choose.

## 3. Find the strongest place

Take the first row that fits. A note is the last one.

| The fact                                                     | Where it goes                                           |
| ------------------------------------------------------------ | ------------------------------------------------------- |
| A mistake a check could see                                  | A test, a lint rule or a hook's refusal (rule 10)       |
| Why one line of code is the way it is                        | A `why:` comment on that line (architecture rule 17)    |
| A trap or an invariant inside one module                     | That module's manual, `src/<module>/AGENTS.md` (rule 7) |
| A step, or a trap, of a task a skill covers                  | That skill, in the same change                          |
| What must hold in every change                               | A rule file under `docs/internal/agent-rules/`          |
| Something waiting: a flaky test, an upstream fix, a decision | A labelled issue (`docs/internal/DELIVERY.md`)          |
| Anything else: how a tool or the harness behaves, a dead end | A note, steps 4 to 6                                    |

A lesson learned while following a skill is an edit to that skill, not a
note beside it (rule 11).

## 4. Write the note

List `.agents/memory/` first. A note that already covers the fact is
updated, its `date` moved to today; a note the new fact proves wrong is
corrected or deleted. Otherwise write `.agents/memory/<name>.md`, the name
in lowercase words joined by hyphens:

```markdown
---
name: <the file's name>
description: <one line: the fact in short, so a reader can tell whether to open the file>
date: <today, YYYY-MM-DD>
paths: <optional: comma-separated globs of the files the fact is about>
---

<The fact: what was seen, on which version, by which check.>

**Why:** <what it costs to not know it.>

**How to apply:** <what to do, and what would show the fact no longer holds.>
```

- One fact per note. Name a constant and its file, never its value
  (rule 8).
- Say how the fact was established. A note is read by sessions that
  cannot ask you, and one that says "seen once, cause unknown" is worth
  more than one that sounds certain.
- With `paths`, the note is sent to an agent the first time it edits a
  matching file, and to no one else. Without it, its description is one
  line of a list every session starts with, and that list has a cap:
  give a note `paths` whenever the fact is about certain files.

## 5. Check

```
node .agents/scripts/notes.mjs --check
```

It prints one line per defect; the header of `.agents/scripts/notes.mjs`
lists them.

## 6. Ship it

A note reaches another machine when its commit reaches `main`.

- Work with a branch of its own: commit the note there, and it travels
  with that PR.
- No branch (a question, a review, a triage): a branch and a PR that
  hold only the note, the subject `chore(memory): <the fact, as a claim>`.

Say in your reply what was written and where, or that nothing was and
why.
