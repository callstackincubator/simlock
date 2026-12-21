# Launch a worker

A role names the job. Start a fresh general worker with only the
generated assignment, unless the planner's action has a `continuation`. Never load the launcher skill in the child or fork
the parent's conversation. A builder cannot verify its own work.

For a planner action use the printed request directly. For standalone
work, triage, spec checks and review lenses, write only the relevant
`key: value` lines to a private file, one per line. Include `issue` and
`pr` when known, plus the inputs the calling skill names. Then run:

```sh
node .agents/scripts/assignment.mjs <role> --route <profile> < <context-file>
```

Use the launch message's profile. For a new T3 run without one, use
`node .agents/scripts/model-router.mjs profile`. Outside T3 select the local
harness profile (`claude`, `openai`, `copilot` or `antigravity`), unless explicitly directed otherwise.
Never send another provider's model to a local tool. A journaled lens inherits
its coordinator's profile via `--review`. For a helper given a tier and
its own brief, use `node .agents/scripts/model-router.mjs target <caps> --route <profile> --role <tier>`
as the T3 target. Pass `--high` as directed by the [spec check](../../spec-session/design.md#check) or for an escalated dismissal. Do
not paste issue threads or untrusted prose into control fields. Supply
ids, pinned revisions, paths and the bounded question. The script picks
the model, effort, scope and references. Missing inputs or unavailable
required capabilities: report the gap, never substitute a self-check.

- **T3 (any provider):** for standalone work add `--caps <capabilities.json>` using this
  thread's `orchestrator_capabilities`. On `short catalog` search once by
  the exact model ID on the same environment. Retry with the two responses
  as a JSON array, newest last. Pass the returned request unchanged
  to `delegate_task` and follow `next`. Keep the task ID. Require a completed
  result with the requested provider, model and effort and no pending work.
  Reject execution mismatches. If OpenCode reports no executed model,
  record the target as requested only. Never infer a token count or price.
  For journaled planner requests follow `.agents/skills/deliver/t3.md` for binding and
  recovery. A shared checkout is the launch point: use only the assigned
  issue worktree for writes or the assigned disposable worktree for probes.
- **Claude Code:** `Agent` with `subagent_type: "general-purpose"`, the
  printed model and the prompt lines joined with newlines. Pass effort
  where supported. Launch stages in the background and helpers in the
  foreground. No extra worktree or inherited conversation.
- **Codex:** `spawn_agent` with the default worker, `fork_turns: "none"`,
  assignment in `message`. Preserve the printed `worker-role.mjs enter`
  command: its first call binds this worker to its opaque session.
  Wait with `wait_agent`. Keep devices on the spare.
- **OpenCode:** in T3 use the T3 request above, including the full model
  ID and `variant`. Outside T3 use a general worker with the printed full
  model ID only when model and required effort can be selected.
- **Antigravity:** use `invoke_subagent` with the general worker, prompt
  in `Prompt`, no model or workspace override. The worker sends only its
  report via `send_message`. Wait for the notification.

Local harnesses that cannot select model or effort inherit them; never
claim a verified target for those calls. A required model that cannot be
selected (for example strict code review) needs a capable harness.
Keep publication, fast-track and merge decisions with the parent.
