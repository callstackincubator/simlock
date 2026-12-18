# Later checks

Read `review-protocol.md` and the previous resolution ledger. Round 1
reviewed the whole PR; this check reviews only what changed since
(`previous`), in `fix.patch`. Wherever the brief below says the diff or
`diff.patch`, it means `fix.patch`. Never rebuild the PR's whole diff
(`gh pr diff`, `git diff` or `git log -p` from the base or merge-base) and
never review code `fix.patch` left alone: that was reviewed. Missing delta
or non-ancestor history means Assessment: incomplete.

For each applicable stable finding ID, report resolved with evidence or
still open. Then check the changed hunks. Explore the neighbourhood as far
as a hunk reaches it: the functions and files around it, its callers and
callees, tests and docs that name it, other code on the same state. Report
a defect there only when a hunk causes it, exposes it, or leaves a finding
it was meant to fix unresolved.
The spec questions cover only the lines a hunk delivers, undoes or tests;
the rest stand as reviewed, and `differently` or `not delivered` needs a
hunk.

When your prompt says this is the last check, no lens reads these hunks
again: report every blocking defect they cause now, none held back for a
later check.

Do not redo unaffected reviews or reopen an earlier disposition without
new evidence. A PR regression this check does find still blocks at the
cap; only demonstrated pre-existing unrelated debt is separate follow-up.
