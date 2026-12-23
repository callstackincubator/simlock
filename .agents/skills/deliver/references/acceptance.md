Check behaviour and affected claims together on the pinned head. Use the
context's focus. Start with the issue, bundled promises and decisions.

- full: before reading the diff, tests or builder narrative, try the user
  journey and a failure or recovery that would expose a plausible wrong
  implementation. Observe the next action in a disposable home. Use fake
  device seams and never claim hardware coverage. For documentation scope
  start at the page, compare with source and probe a plausible omission.
  Then inspect the base-to-head diff.
- docs or tests: inspect previous-to-head first. Preserve the earlier
  behavioural observations only if this diff leaves behaviour and the
  proof intact. Check the corrected copy. For comments verify the actual
  hunks, including directives and strings that look like comments. Treat
  executable instructions, rule changes and changed requirements as full. For tests run the affected
  permitted tests and challenge the changed assertions or fixtures.
  If a change affects runtime, invalidates a probe or leaves doubt, do
  the full check. Never claim to have rerun an inherited observation.

Search for affected claims, including unchanged references in help,
errors, examples, README, website, manuals and comments. Compare them
with the promise and observations. Check relevant contract tests. In
claims name the sites and evidence or searches showing no impact.
Record unrelated pre-existing drift in detail as a nonblocking note.

Give distinct observations with commands, expected and actual outcomes
and resulting state. For a focused check identify the prior proof and
what the new diff established. Return pass if supported. Return edit
only for claims changed or made false by this PR, with all replacements
together in edits (relative path, original text or anchor, replacement).
Use an empty edits array otherwise. For broken behaviour return defect
with a reproducer. Never weaken a promise or rewrite a target ADR.
Block if proof is unavailable, the contract conflicts or a docs-only
request requires a production fix.
