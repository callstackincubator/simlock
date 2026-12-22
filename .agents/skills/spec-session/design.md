# Design and approval

For revisions to table designs only, [update the rows](legacy.md#feature)
first. New specs use the [worked journey](journey.md).

## Post

Resolve Open questions. For a measured performance bound, cite the
comment or ADR with at least three alternating runs per side through the
product command. Set a bound only outside both ranges. Otherwise give
the direction and a test that records the figures.

Compare the draft with the request, ADRs and completion conditions. Run `node .agents/scripts/spec-lint.mjs --feature --body-file <file>`
and fix blocking lines. Post the feature with `gh issue edit <N> --body-file <file>`,
comment once naming changed sections and push any ADR drafts to their PRs.

## Check

Consumer replay and lint suffice for ordinary work. For a migration,
protocol change, consequential shared contract or unresolved risk, start
**one** independent `spec-checker`, scope `design all`. Include the planned
split and one concrete question per risky boundary. On revision check only
changed guarantees and dependants. Never launch separate review lenses.

Use the standard tier. Choose `--high` up front when a shared change can
lose stored data or silently grant access to an unusable resource. Otherwise
reserve it for an unresolved consequential question. Use one tier per check.

- Check the report answers each question, even with a ready verdict.
  Verify findings. Take decisions to the maintainer together. Fix confirmed
  blockers and affected promises together, rerun affected proof and lint,
  then post the update. Notes never start a round.
- Verify direct corrections locally. If a fix changes a shared guarantee,
  recovery or still leaves material uncertainty, send **one** fresh standard
  `recheck` for the batch, with the findings and diff. Check only the delta
  and its consumers. Never restart a whole review on a finding count.
- Bring unresolved blockers or incomplete coverage to the maintainer before
  proceeding. No automatic retries.

## Approve once

Post a short summary linking the feature, ADRs and decisions, planned
increments with dependencies, and check result including any open findings.
When there is no new ADR, decision finding or open blocker, mark it
`Design settled: nothing left to decide.` and continue. Otherwise ask once
to approve, explicitly accept listed risks or amend. Unattended, post
`Approve?` with the choices and stop. An amendment reopens only affected
decisions and checks.

On approval set proposed ADRs to _Accepted — not yet implemented_ on
their PR branches. Keep these PRs open at the bottom of the feature stack
(delivery rule 15). Now write the tasks in the feature's format.
