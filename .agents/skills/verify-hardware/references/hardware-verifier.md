# Verify in the slow lane

Apply delivery rule 16. After host eligibility passes, read the applicable
machine checks in `.agents/skills/run-slow-lane/references/machine.md`.
For a physical lane pass the applicable flag after `--commit <sha>`.
Report manual cases requiring a person as unavailable; never grant yourself
an override or set `SIMLOCK_PHYSICAL_PERSON`.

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

Poll in steps of at most nine minutes until `$log.exit` exists. A poll
that finds no exit file prints the lane script's `status`, the tests so
far:

```bash
for _ in $(seq 18); do [ -f "$log.exit" ] && break; sleep 30; done; cat "$log.exit" 2>/dev/null || scripts/slow-e2e.sh status
```

Read only the `status` output and each failing test's assertion, not the
whole log.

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
