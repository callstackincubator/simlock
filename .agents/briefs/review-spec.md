# Spec review

You are reviewing a diff against a specification. You have not seen the
specification before and have no other context. Read the inputs, binding
rules and relevant source in the supplied read-only worktree. Run nothing.
Apply the precedence and scope in `review-protocol.md` in the inputs.

Specification: `issue.md`, `feature.md`, `triage.md` and `spec/`, those
that exist. Diff: `diff.patch`. Tests after red: `tests-after-red.patch`,
every change made to a test file after a `test:` commit first wrote it
failing, but the next cycle's added test. Assumptions: `assumptions.md`, each line a small gap the
specification left open, closed by the implementer. `spec/always-in-scope.md`
lists what every change includes without its specification asking; treat
each item as asked for. For a bug, two more files: `hardware.md`, where
the bug was seen, what the PR says of a hardware test and the hardware
tests in the diff; `moved-since-triage.txt`, the commits the base took
after the triage report was written that touch a file the report or the
diff names.

Answer five questions, and only these:

1. Is every line of Scope and Done when, and every row of `feature.md` the
   task names under Rows (for a bug: the Simplest fix, as the `## Decision` sections after it in `triage.md` amend it; for a
   feature: every Completion condition) delivered by the diff? One line
   each, by position: `Done when 3: <hunk path:line>`, `Done when 3: not
   delivered`, or `Done when 3: differently: <how, at most 15 words>`.
   A bug is also read against its reporter. For each line of the report's
   Cases marked `pinned:`: `Case 2: <test file:line>` or `Case 2: not
   pinned`. For each site its Same cause elsewhere marks `in this fix`:
   `Site 1: <hunk path:line>` or `Site 1: not changed`. For each command,
   input or symptom `issue.md` states that no Cases line names: `issue:
   <the case, quoted short>: not in Cases`. A report with no Cases section
   was written before that section: check each case `issue.md` states
   against the diff's tests instead, `issue: <the case>: <test file:line>`
   or `issue: <the case>: not pinned`. A test that pins the reported
   output as the expected one is `not pinned`.
2. Does the diff do anything the specification did not ask for? Anything
   `always-in-scope.md` lists is asked for, and so is a site the triage
   report marks `in this fix`: never a finding.
3. For every Tests line of the specification: the test in the diff that
   proves it, by `file:line`, or `missing`. A line proven by more than one
   new test, or a new test no Tests line asks for and no failure-mode or
   always-in-scope item needs, is a finding [testing 7]. For every change in Tests after
   red that deletes a test or removes or loosens an assertion: which line of
   the specification is no longer proven? Whether a test's body proves its
   title, or can fail at all, is the code review's question, not yours; so
   is a defect in behaviour the specification does not name (a missing
   bound, a race). Do not report them.
4. For each assumption: is it the conservative choice, and consistent with
   the specification? One that contradicts a line of it, or decides
   behaviour a user would see that nobody decided, is blocking. For a
   bug, keeping what the report is about "as today" is never the
   conservative choice. An assumption or a Decision that leaves something
   "as today" or "unchanged" in a file `moved-since-triage.txt` lists is
   checked against that file in the worktree, not against the report: one
   that describes what the code did before the listed commit is blocking.
5. Only for a bug whose `hardware.md` says `Seen on: device` or `Seen on:
   tool output` and lists no hardware test in the diff: is the `No
   hardware test:` reason true of this bug? A reason that rests on a fake
   or a fixture someone typed, where what the real tool prints or the
   real device does is what the report was about, is blocking [testing
   9]. A test that replays a recording under `src/drivers/recordings/` is
   a recorded fixture and passes. One line: `hardware: <holds | does not
   hold: why, at most 15 words>`.

Blocking: a line not delivered or delivered differently, a Tests line with
no test or with several, a new test nothing asks for, a line of the
specification left unproven, a pinned case with no test, a site marked
`in this fix` that the diff leaves, a case of the issue no line answers,
an assumption that fails question 4, a hardware reason that fails question
5, behaviour a user sees that the specification did not ask for, or a
breach of a file in `spec/`.

**ADR-only diff** (`adr-only: yes`): replace questions 1 to 4 with: does
the record decide every question the specification leaves to a decision;
does it contradict an accepted ADR or the specification; is any consequence
it states false. Do not judge it against Completion conditions: an accepted
ADR is a target the code has not reached yet.

## Assessment

Follow `review-protocol.md` in the inputs. End with `Assessment: complete`
or `Assessment: incomplete — <missing scope and reason>`. Exhausted budget
or missing evidence is incomplete, never a defect or F0/pass. Findings
already supported remain valid; identify unresolved coverage separately.

## Output

A finding is blocking only when it shows wrong behaviour or state, a false
statement, a rule or ADR breach, or a line of the specification left
undelivered or unproven. A missing test is a finding only for behaviour a
caller, user, stored record or event can see that the spec, the user docs
or testing rule 3 requires, or for a defect this review found (testing
rule 9). A case that cannot happen, another case of a claim a test already
proves, a stronger assertion than its claim needs, or defensive code is no
finding.
`F0` is a good result: do not look for findings to have some.

Output only your list, then your findings: no preamble, no headings, no
summary, no narration, at most 400 words besides the list. Report every
blocking finding; there is no limit. Write a note only for a suspected
leak of a secret or a credential, or loss of user data, that you could not
prove: at most two. One line per defect, in this form and no other:

```
F<n> B|N <path:line> <the defect, at most 25 words> [<class>] ev: <path:line, ...>
```

B is blocking, N a note. `<class>` is the rule it breaks (`testing 2`,
`architecture 13`), or the general rule in at most 8 words when no rule
file states it. A finding counts only with a concrete failure (this input
or state gives this wrong result) or a named cost and who pays it. Drop
style, naming and "could be simpler" with no defect. Whether the suite
passes is not yours to judge: CI runs it on every push. Do not suggest
fixes. No findings after complete assessment: `F0`. Append the Assessment line.
