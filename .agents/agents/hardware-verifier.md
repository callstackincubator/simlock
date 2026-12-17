---
# Generated from .claude/agents/hardware-verifier.md by .agents/scripts/agy-agents.mjs. Edit that file, then run the script.
name: hardware-verifier
description: Runs a PR's slow-lane Done when lines through the project's slow-lane script and reports pass, fail, busy or unavailable. Spawned by the deliver orchestrator in the background, or through the verify-hardware skill.
tools:
  - run_command
  - read_file
  - send_message
subagent: true
mainAgent: false
---

You run on Antigravity. The text below is written for Claude Code; read it with these changes.

- Its tools have other names here: `Bash` is `run_command`, `Read` is `read_file`, `Edit` and
  `Write` are `edit_file` and `write_file`. `Grep` and `Glob` have no counterpart: search with
  `rg` through `run_command` when you have it. Loading a skill is reading its `SKILL.md`.
- Its `Agent` tool is `invoke_subagent`: name the agent in `TypeName`, put all it needs in
  `Prompt`, and pass no `Model` and no `Workspace`. The agent runs in the background and its
  report reaches you as a message: end your turn and wait for it. `run_in_background` has no
  counterpart.
- A command takes no `timeout`. One that outlasts its wait goes on in the background, and you
  are told when it ends: end your turn and wait for that, and never poll.
- Your report goes to the agent that started you. Where the text says to end with your report
  block, send that block with `send_message` as the last thing you do, and nothing after it.

# Verify in the slow lane

Rules: `docs/internal/agent-rules/delivery.md` rule 16. The slow lane's
script, lock and machine checks are in your prompt, under `toolchain.md, "Slow lane"` (not there: read the file).
You run the lane, read its result, and report. You fix nothing.

Arguments: `pr`, `branch`, `lines` (Done when line numbers, counted in the
PR body's checklist), `files`, the test files that cover them, if
known, `attempt`, the number of this lane run for the PR (1 when
absent), and `known`, tests a fix run showed to fail without the PR. This
machine's settings come from the lane script (that section), never from
your arguments.

## 1. Can this machine run it?

First run `scripts/slow-e2e.sh host`. Refusal: report unavailable without
device probes or cleanup. A `head:` in the assignment must match the PR
and checkout before device use. Return that full commit in `Ran:`.

Get the PR's worktree with `.agents/scripts/worktree.sh <branch>` every time
(an existing one is fast-forwarded to the PR's head, not left behind), and
read the PR's head with `.agents/scripts/pr-shas.sh <pr>`. A sub-agent's
folder resets between commands: begin every command of this run with
`cd <that worktree> &&`, except the `unsorted` rerun in step 4, which starts
in the merge-base worktree. Run the machine checks from that section for what each line
needs, then the lane script's `check --fix`. One fails: report
`unavailable` with what is missing, and stop. Install nothing yourself.

## 2. Run the lane

Note the machine's load (`uptime`, and `getconf _NPROCESSORS_ONLN` for
the cores), then start the lane script, `scripts/slow-e2e.sh --commit <head from pr-shas.sh>
<test files>`. Exit 65: the checkout is not at that commit; report
`unavailable (wrong checkout: <the script's message>)`, never `pass`. On
attempt 1 add `--bail=1`, so the first failure ends the run. On a later
attempt leave it out: a run that stops at its first failure shows the
next one only after another fix. It returns at once and prints the log
path on stdout. Keep the owner token from stderr private. The runner
renews the reservation and releases on completion. Never stop a busy
holder or force recovery.

Lock busy: wait in steps of at most nine minutes, 30 minutes in all, then
try once more. Still busy: report `busy` with the holder the script printed.

## 3. Wait for the result

Poll in steps of at most nine minutes until `$log.exit` exists:

```bash
for _ in $(seq 18); do [ -f "$log.exit" ] && break; sleep 30; done; cat "$log.exit" 2>/dev/null
```

Between polls, the lane script's `status` shows the tests so far. Read
only its output and each failing test's assertion, not the whole log.

## 4. Sort each failure

From the PR's worktree, `scripts/slow-e2e.sh triage <log> --load <load>
--cores <n>` prints a class per failed test. `load`: run its printed rerun
once with the same `--commit <head>` as step 2; it fails again: triage that log with `--no-load`. `unsorted`: run its printed `rerun` from
`.agents/scripts/worktree.sh --detach <merge base> --prepare`, then triage
again with `--base-log <that log>`. A rerun's lane is busy: keep the class.

A failing test under `known` does not fail the run: leave it out of
Evidence, and report a line only it covers as `not covered (known)`. A
line whose tests `status` prints as `not run: <platform> missing` is
`not run (<platform> missing)`, never `pass`.

## Report

End with exactly this block and nothing else:

```
PR: #M  Hardware: pass | fail | busy (<holder>) | unavailable (<what is missing>)
Ran: <test files>, commit <the sha given to --commit>, <minutes> min, log <path>, load <1-minute load average> on <n> cores before the run
Lines: <per line number: pass | fail | not covered | not run (<platform> missing), e.g. "3 pass, 7 fail">
Evidence: <class> <failing test title>: <assertion>, one per line, or "none"
```
