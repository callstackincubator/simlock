---
name: run-slow-lane
description: Run tests that start real simulators, emulators or phones through `scripts/slow-e2e.sh` — check the machine, start the run, wait for it, read its status, sort its failures and clean up. Use when a test file is `e2e/slow-*.test.ts`, when a change can only be proved on a real device, or when the user says "run the slow lane", "run this on a real simulator", "what is the lane doing" or "why did the slow lane fail". To prove a PR's Done when lines on hardware, use `verify-hardware` instead.
---

# Run the slow lane

Check `scripts/slow-e2e.sh host` before any setup or device inspection.
Exit 69: unavailable. Never grant yourself a host override.

The slow lane is the tests that need real hardware on a shared machine.
Two runs at once produce timeouts that look like bugs, so the lane runs one
at a time and only through its script, which holds a machine-wide lock,
runs detached so no tool time limit kills it halfway, and cleans up what a
run leaves behind (delivery rule 16).

Who runs it: the main session, the `hardware-verifier` and the
worker assigned `hardware-fix`. The tool guard refuses any other sub-agent everything but
`status` and `heartbeat`. Such an agent reports what needs the lane
instead.

## 1. Does this need the lane?

Only where nothing cheaper proves the claim (testing rule 7): a wire
format, an ordering or what a tool prints is a unit test, a fast e2e test
or a recorded fixture. The lane proves that it works on a real device.

## 2. Can this machine run it?

1. Find the row in `references/machine.md` for what the test needs (iOS,
   Android, a physical phone, ...) and run its checks. The row also names
   the flag the script takes for that kind (`--physical`,
   `--physical-manual`). Those example commands are for step 3 only.
2. `scripts/slow-e2e.sh check`. Exit 69: the machine is unfit, and the
   script prints why.

A check fails: stop and say what is missing. Install nothing yourself but
what `scripts/slow-e2e.sh check --fix` installs. Never set
`SIMLOCK_PHYSICAL_PERSON`: only a person at the phone does.

## 3. Start the run

`scripts/slow-e2e.sh <test files>`, from the checkout that holds the code
under test. Vitest arguments pass through: `-t "<title>"` for one test,
`--bail=1` to end at the first failure. It returns at once and prints the
log path on stdout and `owner: <token>` on stderr. Keep both locally.
The runner renews its own reservation. Do not post the token. For a pinned
run pass `--commit <full sha>` first. Exit 65 means wrong checkout. Exit
69 means unavailable. `status` names the tested commit and missing coverage.

Exit 75: another run holds the lock, and the script prints the holder.
Wait for it or report it; never start a second lane another way, and never
run vitest on an `e2e/slow-*` file yourself (the tool guard refuses it).

## 4. Wait for the result

The run ends when `<log>.exit` exists; it holds the exit code. Poll for
it, in steps of at most nine minutes. A poll that finds no exit file
prints the lane's `status`, so repeated polls do not trip the budget
guard's stall check (the same command, the same result):

```bash
for _ in $(seq 18); do [ -f "$log.exit" ] && break; sleep 30; done; cat "$log.exit" 2>/dev/null || scripts/slow-e2e.sh status
```

`status` prints the running test, the counts so far, how long the log has been quiet and each failure. Read its
output and each failing test's assertion, not the whole log.

## 5. Sort each failure

`scripts/slow-e2e.sh triage <log>` prints a class per failed test. A
test's `daemon.log*` files are copied before teardown, pass or fail, to
`<log without .log>-daemons/<home name>/` (`SIMLOCK_E2E_LOG_DIR`). A reused
home gets `simlock-lane-home-<6 hex digits>/`.

Before calling a failure a bug in the change, see it fail without the
change (testing rule 5): an open `flaky-test` issue that names the test,
or the same test run through the lane from a checkout of the base commit.

## 6. Leave the machine clean

Let a completed run release itself. To cancel your own run, use
`scripts/slow-e2e.sh stop <token>` with the token from that launch.
A stale or missing token grants no control over a live lane. Never
force a stop. Use `scripts/slow-e2e.sh clean` for idle lane leftovers
only. Never stop a simulator, emulator or daemon any
other way.
