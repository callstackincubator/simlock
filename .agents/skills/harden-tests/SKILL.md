---
name: harden-tests
description: Weekly routine — mutation-test the source lines main changed, kill the few survivors that would hurt a user, mostly by strengthening tests that exist, and land one tests-only PR. Use when a routine or the user says "harden tests".
---

# Harden tests

Rules: `docs/internal/agent-rules/testing.md`, `toolchain.md`, and
`delivery.md` rules 14 and 15. You are the author of this PR: there is no
issue and no implementer.

## 1. Workspace and base

```bash
[ "$(git rev-parse --is-shallow-repository)" = true ] && git fetch -q --unshallow
git fetch -q origin
dir=$(.agents/scripts/worktree.sh chore/harden-tests-$(date +%F)) && cd "$dir"
base=$(git log -1 --format=%H --grep='^test(harden):' origin/main)
[ -n "$base" ] || base=$(git rev-list -1 --before='7 days ago' origin/main)
pnpm mutate "$base" --max-lines 1500 > <scratch>/mutate.txt 2>&1; echo "exit $?"
```

The line budget keeps the run under ~15 minutes, inside the cloud's
30-minute limit on background commands; the files it skips are not tested
this run.

Exit 0, or "nothing to mutate": report `PR: none` and stop. Exit 2: report
the error lines it printed and stop.

## 2. Triage every survivor first

Sort each line `mutate.txt` lists as alive into one bucket, from reading the
code it changes and who reads its result:

- **kill**: a user or caller would notice it (a wrong outcome, stored
  record or event), or it does one of the harms testing rule 3 lists for
  strict areas. A line that does such a harm is always here;
- **equivalent**: it changes nothing observable;
- **low value**: it changes only a detail nothing depends on (a log line's
  wording or module name, a guard on a value that is never missing), or
  the test that kills it has a sign of testing rule 11's first list;
- **dead code**: the line can go with a green suite.

For each `kill`, name what the user would notice or the harm. Check
whether an existing integration test outside the mutation run catches
the break. Verify it by running the scenario with the mutation applied,
then restore the source. Cite that proof and skip the duplicate. Group
remaining mutants by the scenario that would expose them.

An alive mutant alone is no reason for a test, and a score is no target.
Kill first by a stronger assertion in a test that exists; any number of
groups may go that way. Of the groups that need a new test, take the five
worst: a run adds at most five, so the suite does not grow back a little
each week. List the rest under Not killed as `over the limit`.

Dead code goes in one `bug:new` issue listing each line and why, linked
from the PR body. If no test change remains, report the evidence and `PR: none` and stop.

## 3. Kill

Split the uncovered groups by scenario, and the five new tests between
them: at most 25 mutants per helper, all of one source file's mutants with
one helper, and no two helpers on the same test file. Start one standard
worker per group in parallel. Give each the worktree, its mutant lines, the test files it owns, the number of new
tests it may add, and this brief:

```markdown
Extend the nearest fast integration scenario through the real entry
point: a stronger assertion first. Add a focused test only for a risk
that scenario cannot catch (testing rules 1, 2, 3, 7 and 11), and no more
new tests than you were given. The same assertion can kill several
mutants. For each, temporarily apply it, run the file in the matching
lane under "Tests agents run" in `write-tests`, see the assertion fail
and restore the source. Leave no source edits. Answer one
line per mutant and nothing else:
`<file>:<line> killed by <test file>: "<title>"` or
`<file>:<line> not killed: <why, at most 15 words>`.
```

The next run starts from this PR's commit and never sees these lines again.
So when every worker has answered, open one `task:draft` issue for the
lines left Not killed that do a harm rule 3 lists: each with its harm and
the scenario that would show it. None: no issue.

If no tests changed, report the evidence and `PR: none` and stop.
Otherwise run each changed test file once more, then:

```bash
git add -A && git commit -m "test(harden): kill the mutants main's changes left alive since <short base>"
git push -u origin HEAD
gh api -X POST repos/<owner>/<repo>/pulls -f title="test(harden): kill the mutants main's changes left alive since <short base>" \
  -f head="$(git branch --show-current)" -f base=main -F draft=true -F body=@<scratch>/pr.md -q .number
```

The body: `<base>..<head>`, the mutant and survivor counts, the number of
files `mutate.txt` says it skipped, the number of tests added, then one line
per survivor under Killed, Equivalent, Low value and Not killed, each with
its reason, the links of the issues opened, and `*Written by an agent.*`.

## 4. Review and merge

Follow `.agents/skills/make-change/references/finish.md`, tests only. Red CI from a test this PR
changed: fix it once, run the applicable targeted fix-check, then the gate
again.

## Report

```
Routine: harden-tests  Base: <short sha>  Alive: <n> (kill <k>, equivalent <e>, low value <l>, dead <d>)
PR: #M merged | #M open (<why>) | none
```
