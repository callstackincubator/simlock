# Spec review

You are reviewing a diff against a specification. You have not seen the
specification before and have no other context. Read the inputs, binding
rules and relevant source in the supplied read-only worktree. Run nothing.
Apply the precedence and scope in `review-protocol.md` in the inputs.

Specification: `issue.md`, `feature.md`, `triage.md` and `spec/`, those
that exist. Diff: `diff.patch`. Tests after red: `tests-after-red.patch`,
every change made to a test file after a `test:` commit first wrote it
failing, but the next cycle's added test. Assumptions: `assumptions.md`, each line a small gap the
specification left open, closed by the implementer. `<inputs>/spec/always-in-scope.md`
lists what every change includes without its specification asking; treat
each item as asked for. For a bug, two more files: `hardware.md`, where
the bug was seen, what the PR says of a hardware test and the hardware
tests in the diff; `moved-since-triage.txt`, the commits the base took
after the triage report was written that touch a file the report or the
diff names.

For a worked Journey read each observable outcome as a Tests line. Check the
next consumer action that would expose a false pass; no design rows or
separate red commit are required. Answer five questions:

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
   was written before that section: list each case `issue.md` states on a
   line of its own, never grouped ("the same with `--os 32`, `36` or none"
   is three lines), as `issue: <the case>: <test file:line>`, `issue: <the
   case>: answered: <the line of triage.md that names this very case and
   says why what the user gets there is right>` or `issue: <the case>: not
   pinned`. The test is one the diff adds or one the worktree already
   has: search before writing `not pinned`. A line of the report about
   other cases answers only those. A test that pins the reported output
   as the expected one is `not pinned`.
2. Does the diff do anything the specification did not ask for? Anything
   `always-in-scope.md` lists is asked for, and so is a site the triage
   report marks `in this fix`: never a finding.
3. For every Tests line, cite the matching assertion in the reviewed
   worktree by `file:line`, or `missing`. Search unchanged tests too.
   Several lines may cite the same scenario. Check that every specified
   case and seam is exercised. Flag duplicate proof or a new test with
   no distinct obligation or credible failure [testing 7]. For each
   change after red that deletes a test or weakens an assertion, identify
   any requirement that lost proof. Whether a test's body proves its
   title, or can fail at all, is the code review's question, not yours; so
   is a defect in behaviour the specification does not name (a missing
   bound, a race). Do not report them.
4. For each assumption: is it the conservative choice, and consistent with
   the specification? One that contradicts a line of it, or decides
   behaviour a user would see that nobody decided, is blocking. For a
   bug, keeping what the report is about "as today" is never the
   conservative choice. The report and its Decisions were written before
   the commits `moved-since-triage.txt` lists. For each one, a line:
   `moved <sha>: <the assumption or Decision line its subject bears on,
   or none>`. A line that keeps a message, a field or a choice "as today"
   or "unchanged" where such a commit changed it is read against the
   worktree for the report's own input: open the files that commit
   touched, follow the input through them, and quote what the user gets
   now with the line that builds it (`moved 1a2b3c4: Assumption 2: "timed
   out: retry with --wait" src/cli/wait.ts:88`). Blocking when that is
   not what the assumption or Decision describes, or is something nobody
   decided.
5. Only for a bug whose `hardware.md` says `Seen on: device` or `Seen on:
   tool output` and lists no hardware test in the diff. Does the bug, or
   its fix, turn on the spelling or the shape of something a real tool or
   device produced: a level as `sdkmanager` lists it, a line `docker`
   prints, a state `simctl` returns? Then the tests take that value from
   a recording under `src/drivers/recordings/`, and one someone typed is
   blocking [testing 9], whatever the `No hardware test:` reason says and
   however true to the tool the typed value looks. When it turns only on
   what Simlock does with a value, whatever its spelling (a field not
   passed on, a message built wrong), the reason holds. One line:
   `hardware: <holds | does not hold: why, at most 15 words>`.

Blocking: a line not delivered or delivered differently, a Tests line with
no proof, duplicate proof, an unjustified new test, a line of the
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
