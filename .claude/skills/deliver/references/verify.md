Verify an ordinary change independently. Read the issue, agreed decisions and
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
- `copy`: behaviour is right but instructions drift. Give the affected paths,
  stale claims and observed behaviour so the writer can supply replacements.
- `pass`: give distinct consumer and subsequent-state observations, plus what
  the diff and claim check established. `blocked` if evidence is unavailable.
