# Specify a worked journey

Read the request and later corrections. Establish the user, starting state,
action, result, failure and recovery. Try the shortest existing consumer
with external devices faked. Record the revision and result, or the first
missing capability. What is the cheapest wrong implementation that still
passes? Choose the next action that exposes it. Resolve facts locally. Ask
only about scope, authority, costly choices or ambiguous outcomes.

Post the feature with `Request: #<n>` or `Request: none` first, then these
level-two headings, and the agent footer:

- `Journey`: the example, today's result, the replay and intended delivery
  endpoint. Describe any durable state, constraints and shared contracts once.
- `Out of scope`: explicit limits, or `none`.
- `Completion conditions`: bullets with observable outcomes and recovery.
- `Decisions`: rationale, accepted ADR links and any superseded decision, or
  `none`. Promote to a full design if an interface or data migration requires it.
- `Open questions`: `none` before ready. Obtain any necessary owner decision.

Work backwards from the replay. One runnable increment per task; combine
changes that cannot be verified apart. For each task write `Part of #<n>.`
first, then level-two headings `Scope`, `Journey` (input, check, expected
later state and the contract this slice owns), `Depends on` (hard predecessors
as `- #<n> because: <reason>` or `none`), `Done when` (observable bullets,
including the named slow test for a device obligation), and the agent footer.
List writes as backticked paths under `### Modules touched` below Journey.
Extend a numbered release scenario where a new consumer promise needs one.

Use [Post, Check and Set ready](tasks.md#post) to attach tasks and run the
lint and overlap checks. Replace the row cross-reference step with the
actual issue numbers and one writer per shared contract. Request one
independent `spec-checker` on unresolved risk or overlap, regardless of task
count. Recheck the changed assumption before marking ready. A meaningful
tradeoff left open goes back to the maintainer.
