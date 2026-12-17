# Stage 5: tasks

The design is settled. A task adds nothing to it: it names the rows it
delivers and says how its PR is checked. The maintainer is asked again
only for a finding that needs a decision.

## Write

One body per task, in dependency order, started from the task skeleton
(`toolchain.md`), which fills Part of, Rows, Tests ids and Depends on.

- Rows: add an Existing code row the task must handle that its Handled by
  cell does not name.
- Facts: only what no row of the parent holds. A command, flag, output
  shape or fixture a Tests line uses is run on `main`, or checked to
  exist, and cited.
- Tests: keep every row id. Group related rows around a user action and
  its consequences. Cite existing proof or name the missing assertion.
  A helper or branch by itself earns no case (testing rules 3 and 7).
- Modules touched: every file the PR will change, as a backticked path;
  the overlap check in Check step 1 reads them.
- Depends on: add a task, of this feature or another, that changes the
  same function or lines, or trips the same project check in
  `toolchain.md`, with `because: <symbol or file>`. Tasks that only add
  to one file in different places run at once.
- Done when: lines a reviewer can check from the diff, the suite or a
  command from `write-tests` or `toolchain.md`; one that needs the slow lane says so and
  names its test.
- Retired words: every word whose meaning the task ends.
- The scenario: the task that completes the feature's outcome adds or
  extends a brief under `e2e/release/`, in the form of the briefs there
  (Needs, Docs, Fast tests, Steps, Must see, Failure), that walks every
  Completion condition with the feature's docs pages as the expected
  behaviour. It is under Modules touched, and its Done when line reads
  only "the brief `e2e/release/<file>` walks each Completion condition".
  The weekly `release-e2e` routine runs it on `main`; a feature with no
  brief first meets a real device on release day.
- Nothing `always-in-scope.md` covers.

A detail you find missing while writing is a row of the parent: add it
there, and if it changes what a row says, send the diff to the design
checker (`recheck`) before going on.

## Post

```bash
gh issue create --title "<title>" --label task:draft --body-file <file>
gh api graphql -F parent="<feature node id>" -F child="<task node id>" -f query='
  mutation($parent:ID!,$child:ID!){
    addSubIssue(input:{issueId:$parent,subIssueId:$child}){ issue{number} }}'
```

Get a node id with `gh issue view <n> --json id -q .id`. Then replace each
`T<n>` in the feature by its issue number, fill its Tasks section, and
post it with a `Spec updated: ...` comment.

## Check

1. `node .agents/scripts/spec-lint.mjs <n>` and
   `node .agents/scripts/task-overlap.mjs <n>` on each task, and
   `node .agents/scripts/spec-lint.mjs <feature> --feature`. Fix every `B`
   line. An overlap line names a file another open task, of any feature,
   also changes: put one task under the other's Depends on with
   `because: <file>`, or, when the two only add to the file in different
   places, leave the line and name it in the post of Set ready.
2. Unresolved cross-task risk or an overlap line left standing: one
   `spec-checker` with `#<feature> tasks`. Otherwise, with a clean lint: no
   checker, the lint is the check. Fix each blocking finding
   in the body it names; a design detail goes into the parent's row. Send
   the diff back as `recheck`, once more after a second fix.
3. A finding marked `Decision: yes`, or one still open after two fixes,
   goes to the maintainer in one round.

## Set ready

When the lint is clean and the check, when one ran, says `Verdict: ready`
or the maintainer accepted what is left (never start `deliver`):

```bash
gh issue edit <task> --add-label task:ready --remove-label task:draft
gh issue edit <feature> --add-label feature:planned --remove-label feature:spec
```

Post on the feature, and end with, the task table (number, what it
delivers, Depends on), the chain line of
`node .agents/scripts/runnable.mjs <feature>`, and every decision since
the design was settled.
