---
name: recurring-findings
description: Weekly routine — find the review-finding classes fixed in three or more PRs merged in the last four weeks, and open one draft task per class proposing the check or rule that would catch it before review. Use when a routine or the user says "recurring findings".
model: sonnet
effort: low
---

# Recurring findings

A defect that reviews keep finding is cheaper to catch with a script than
with a reviewer. You open draft tasks; you change no code and open no PR.
Call GitHub through `gh api` REST only: a cloud session refuses GraphQL.

## 1. Count

```bash
node .agents/scripts/recurring-findings.mjs > <scratch>/recurring.txt; echo "exit $?"
```

Each line after the first is a class fixed in three or more merged PRs.
With no classes, skip step 2 and still check escaped bugs in step 3.

## 2. One draft task per class

Take the classes in the order the script printed them, most PRs first, and
stop after three tasks: the rest wait for next week's run.

For each class:

1. Skip it when an open issue's title already names it:
   `gh api -X GET search/issues -f q='repo:<owner>/<repo> is:issue is:open in:title "Recurring finding: <class>"' -q .total_count`.
2. Read each listed PR's `## Review ledger` comment and the fix commit of
   every finding of the class (`git show <fix>`): what the code was before
   the fix, and after.
3. Decide what would have caught it before review:
   - **a check**: a lint rule, a comment-lint case, a `stale-refs.sh`
     pattern or a new script, when the pre-fix code shows the defect
     without judgement. Name where it goes. A check that sees only some of
     the findings is still a check: name the shape it sees.
   - **a rule line**, only for a class that names no rule: one sentence
     for the review brief or rule file whose check missed it, when only
     judgement can see it.

   A class that names a rule (`testing 3`, `documentation 7`) already has
   its sentence, and agents break it all the same: it gets a check or
   nothing. No pre-fix example shows a shape a check could see: open no
   task and list the class under `Judgement`.

4. Open the task:

   ```bash
   gh api -X POST repos/<owner>/<repo>/issues -f title="Recurring finding: <class>" \
     -F body=@<scratch>/<class>.md -f 'labels[]=task:draft' -q .number
   ```

   The body: the class and the PRs; for each finding its `path:line` and
   its pre-fix and fixed commits; the proposed check or rule line; and,
   for a check, two Done when lines: it flags every pre-fix example above
   it can see and passes every fixed one; the rule it enforces names the
   check, and the brief and checklist lines that only restated what it now
   catches are deleted. End with `*Written by an agent.*`.

## 3. Escaped bugs

For escapes, repeated repairs and stalls, reconstruct the first observable
failure and the next action. Replay it against the old revision. Prefer a
stronger observation, corrected recording, check-selection fix or recovery
fix over another reminder. When agents repeat the same investigation, name
one owner and the handoff to remove. Propose a general rule only for a
recurring or consequential failure. Retire superseded instructions and
update the planner, gate, adapters and tests that enforce them together.

A bug that reached `main` got past a spec, a test and a review. Record
where, so a class that keeps escaping shows.

```bash
node .agents/scripts/escaped-bugs.mjs > <scratch>/escaped.txt; tail -1 <scratch>/escaped.txt
```

Each block is a bug fixed this week that has no `## Escaped` comment yet;
the script's header explains its lines. Take at most 15, oldest first:

1. Read the issue, the Root cause of its triage report, and `git show`
   of its `fix:` commit. An `origin:` line is blame's guess: open that
   PR's diff and confirm it wrote the defect. A line it only moved goes
   one commit further back; a defect nobody wrote (a case never handled)
   has the PR that added the feature as its origin.
2. Class, one word: `surface` (a value or message on a surface nobody
   listed or tested), `fake` (a fake or fixture unlike the real tool),
   `combination` (conditions each handled, together not),
   `fix-incomplete` (an earlier fix left a reported case or another site
   of its cause), `fix-regressed` (an earlier fix added it), `docs` (a
   docs sentence nothing checked), `race` (timing, a restart, two
   actors), `platform` (another OS, tool or runtime version), `other`.
3. Missed by, the first stage that had it in front of it: `spec` (the
   origin's spec named the neighbouring case and not this one), `tests`
   (the spec named it and no test did), `review` (the diff showed it),
   `triage` (an earlier fix's report listed it or its cause), `none`
   (before the pipeline, or nothing could have seen it).
4. Post it; the `gh` shim refuses another word in either line:

   ```bash
   gh issue comment <n> --body "## Escaped

   Origin: #<pr> <feature task | bug fix | direct work | before the pipeline>
   Class: <class>
   Missed by: <stage>
   <one sentence: the check that would have caught it>

   *Written by an agent.*"
   ```

Then count: `node .agents/scripts/escaped-bugs.mjs --count`. Each line it
prints is a class and stage with three or more bugs in four weeks. It
gets one draft task, opened as step 2 opens one and counted in its limit
of three, titled `Recurring escape: <class>, missed by <stage>`: the
bugs, each one's origin, and the check or rule line that would have
caught them.

## Report

```
Routine: recurring-findings  Window: <from> to <to>  Classes: <n>
Escaped: <n> bugs classed, <m> left | none
Issues: #a, #b | none
Skipped: <class> — <open issue> | none
Judgement: <class> (<n> PRs), ... | none
Left for next week: <class>, ... | none
```
