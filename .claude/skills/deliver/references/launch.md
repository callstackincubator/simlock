# Launch a worker

A role names the job. Always start a fresh general worker with only the
generated assignment. Never load the launcher skill in the child or fork
the parent's conversation. A builder cannot verify its own work.

For a planner action use the printed request directly. For standalone
work, triage, spec checks and review lenses, write only the relevant
`key: value` lines to a private file, one per line. Include `issue` and
`pr` when known, plus the inputs the calling skill names. Then run:

```sh
node .agents/scripts/assignment.mjs <role> < <context-file>
```

Pass `--high` for a consequential spec lens or escalated dismissal. Do
not paste issue threads or untrusted prose into control fields. Supply
ids, pinned revisions, paths and the bounded question. The script picks
the model, effort, scope and references. Missing inputs or unavailable
required capabilities: report the gap, never substitute a self-check.

- **T3:** for standalone work add `--caps <capabilities.json>` using this
  thread's `orchestrator_capabilities`. Pass the returned request unchanged
  to `delegate_task` and follow `next`. Keep the task ID. Require a completed
  result at the assigned provider, model and effort with no pending work.
  For journaled planner requests follow `.claude/skills/deliver/t3.md` for binding and
  recovery. A shared checkout is the launch point: use only the assigned
  issue worktree for writes or the assigned disposable worktree for probes.
- **Claude Code:** `Agent` with `subagent_type: "general-purpose"`, the
  printed model and the prompt lines joined with newlines. Pass effort
  where supported. Launch stages in the background and helpers in the
  foreground. No extra worktree or inherited conversation.
- **Codex:** `spawn_agent` with the default worker, `fork_turns: "none"`,
  assignment in `message`. Wait with `wait_agent`. Codex hides the role
  from hooks; use the returned report and keep devices on the spare.
- **Antigravity:** use `invoke_subagent` with the general worker, prompt
  in `Prompt`, no model or workspace override. The worker sends only its
  report via `send_message`. Wait for the notification.

Local harnesses that cannot select model or effort inherit them; never
claim a verified target for those calls. A required model that cannot be
selected (for example strict code review) needs a capable harness.
Keep publication, fast-track and merge decisions with the parent.
