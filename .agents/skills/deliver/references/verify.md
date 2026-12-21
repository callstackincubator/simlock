For documentation scope, use the page as the consumer entry point. Check
its claims against the actual source and run the matching contract tests.
Probe a plausible omission. Start a daemon only when the claim requires it.
If fulfilling the approved promise requires production changes, return
`blocked` with the scope conflict before requesting any repair.

For other changes, read the issue, agreed decisions and
interfaces as a user first. Before opening the diff, tests or PR narrative,
try a real entry point and the simplest wrong implementation that could fool
that check. Observe a consequential next action, failure or recovery in a
disposable home. Use fake external devices. Record expected and actual results.

Then inspect the pinned diff, tests, callers and affected claims, including
unchanged references. Check for the same fault at sibling sites. Run matching
contract checks, including when only their documentation input changed.
Reproduce any material failure. Do not request a test for an already proven
claim. Check the changed behaviour and its interactions again after a fix.

- `escalate`: ownership, deletion, concurrency, persistence/recovery, access,
  protocol compatibility, real hardware or uncertain impact needs separate
  review. Name the risk even if both probes passed.
- `defect`: give the smallest reproducer, actual result and expected outcome.
- `copy`: behaviour is right but this change introduces a false claim or
  invalidates an instruction. Give the affected paths, stale claims and
  observed behaviour so the writer can supply replacements. Record unrelated
  drift as a nonblocking note.
- `pass`: give distinct consumer and subsequent-state observations, or the
  source comparison and omission probe for documentation. Include what the
  diff and claim check established. Use `blocked` if evidence is unavailable.
