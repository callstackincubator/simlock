# Finish a direct change or routine PR

1. `reviewer` with the PR number, round 1, started as the `review` skill
   starts it. Fix each Fix line yourself within the assigned scope, then
   run the check its `Rerun` names: `reviewer` with that round,
   `previous <Commit>` and the complete resolution ledger. `Rerun: none`
   with findings open or incomplete coverage: leave the PR in draft and
   report it. Recheck changed assertions with code/tests and changed claims
   with claims. Record each invocation and Assessment.
2. Write the `## Review` section with
   `node .agents/scripts/review-ledger.mjs <M> --findings <the report's Findings file> --round 1:<Commit>`:
   `--skipped <roles>` for each review the diff's kind left out, a
   fix-check as `--round fix-check:review:<Commit>`. Its header lists the
   other options.
3. `gh pr ready <M>`, then `.agents/scripts/merge-pr.sh <M>`. Anything but
   a merge: leave the PR open and report.

In a cloud session, edit a PR body with
`gh api -X PATCH repos/<owner>/<repo>/pulls/<M> -F body=@<file>`
(`gh pr edit` is GraphQL, which the cloud refuses), and when `gh pr ready`
fails with a 403 naming the proxy's ready-for-review route, call that route.
