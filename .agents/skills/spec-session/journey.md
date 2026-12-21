# Specify a worked journey

Use [the feature template](../../../docs/internal/templates/feature.md).
Remove instructions and placeholders. Write for someone who will build from
the issue alone. One example can prove several outcomes.

1. Try the shortest existing consumer with devices faked. Record the
   revision and result or first missing capability. What cheap wrong
   implementation would still pass? Add the next action that exposes it.
   Include distinct failures and recovery. For a matching rule, show
   ordinary and boundary inputs with today's and proposed answers.
2. Follow the affected readers and writers through to the next use. Check
   existing tests, docs, callers, fakes and the receiving side of each
   changed boundary. Keep searches, counts and source locations local.
   Publish the constraint or observed result. Name an internal symbol or
   layout only when it is a requirement.
3. For each consequential boundary, put one short contract under Decisions.
   Use only the applicable parts below. Test the assumption at its consumer
   and describe a counterexample in Completion conditions.
   - Shared work — one writer, consumers, inputs, defaults, outputs, errors
     and which surfaces show or omit each value. Say what works between
     merges. Check implementations against the same examples.
   - Durable state — owner and migration order, existing and absent records,
     interrupted writes, restart, cleanup and retry. Distinguish missing
     from unreadable. Check whether a subsequent write preserves the value.
   - Protocol or external call — compatibility in both directions, bounds,
     invalid input, timeout and late reply. Capture real external replies
     before relying on them. Leave unverified assumptions open.
4. When replacing a shared implementation, check what the old one still
   does when disabled or degraded. Try one unavailable participant, then
   all. Check a previously valid result before reuse. For an extension
   point, carry a non-default example with its own data through production
   startup and restart. Keep only the outcomes that differ or could regress.
5. Work backwards into runnable increments. Combine changes that cannot
   be verified apart. Map every outcome to one planned task and name hard
   predecessors. Check open work and shared writes before promising parallel
   delivery. Include this short plan in the feature, then follow
   [Post, Check and Approve](design.md#post).

After approval use [the task template](../../../docs/internal/templates/task.md).
Give the proof specific to this increment, referencing the parent contract
by name. Under `### Modules touched` list expected writes as backticked
file paths for overlap detection. Include any new slow test. Keep retired
terms under `### Retired words` when needed. Extend a numbered release
scenario for a new consumer promise. Follow [Post through Set ready](tasks.md#post).
