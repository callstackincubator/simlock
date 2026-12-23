# Tasks

For an existing table design only, [fill the task skeleton](legacy.md#task).
For new work use the [Journey task](journey.md).

## Post

```bash
gh issue create --title "<title>" --label task:draft --body-file <file>
gh api graphql -F parent="<feature node id>" -F child="<task node id>" -f query='
  mutation($parent:ID!,$child:ID!){
    addSubIssue(input:{issueId:$parent,subIssueId:$child}){ issue{number} }}'
```

Get a node id with `gh issue view <n> --json id -q .id`. Replace planned task names
(or `T<n>` cells in tables) with issue numbers. Update the parent plan and
post one `Spec updated: ...` comment. On revision edit existing issues in place.

## Check

1. `node .agents/scripts/spec-lint.mjs <n>` and
   `node .agents/scripts/task-overlap.mjs <n>` on each task, and
   `node .agents/scripts/spec-lint.mjs <feature> --feature`. Fix every `B`
   line. An overlap line names a file another open task, of any feature,
   also changes: put one task under the other's Depends on with
   `because: <file>`, or, when the two only add to the file in different
   places, leave the line and name it in the post of Set ready.
2. Check each outcome has proof, each contract one writer and every
   consumer a dependency path to it. Trace that order in both directions.
   If existing ready work must wait, verify what prevents it starting.
   A sentence in this feature cannot hold another feature's tasks.
   Refer missing holds to the owner. For parallel work, check whether
   both tasks edit the same entries or must pass the same project check.
   If a task changes an approved guarantee, update the parent and apply
   [Check and approval](design.md#check) to the change first.
3. Only for new unresolved cross-task risk or standing overlap, send one
   `spec-checker`, scope `tasks`, the affected issues and question. Skip
   settled design work. Use the same batched fix and recheck rule as
   [Check](design.md#check). Bring decisions and residual risk to the owner.

## Set ready

Require clean lint and no open questions. Resolve findings from required
checks or get explicit acceptance of residual risks. Never start `deliver` here.

```bash
gh issue edit <task> --add-label task:ready --remove-label task:draft
gh issue edit <feature> --add-label feature:planned --remove-label feature:spec
```

Post on the feature, and end with, the task table (number, what it
delivers, Depends on), the chain line of
`node .agents/scripts/runnable.mjs <feature>`, and every decision since
the design was settled.
