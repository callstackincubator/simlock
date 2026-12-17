---
name: debug-on-device
description: Find out what a real simulator, emulator or phone does — reproduce a platform bug on hardware, read one device's state and logs, and test what a fix assumes about `simctl`, `adb`, the emulator or `devicectl` before writing another fix. Use when a bug shows only on a real device, when a fake driver and the real tool disagree, when a slow-lane test fails and the cause is not in the diff, when a change under `src/drivers/` rests on how a platform tool behaves, or when the user says "reproduce this on a simulator", "check what simctl really does", "why does the emulator not boot", "is this a known simctl problem" or "measure this on a real device".
---

# Debug on a real device

The fast tests run against a scripted fake driver, so they prove what the
code does with a reply, never what a real tool replies. A platform bug is
found by asking the device, once, in a way that leaves the shared machine
as it was, and then carried down into a fast test. To start a slow-lane
run, wait for it and clean up after it, use the `run-slow-lane` skill;
this skill is what to look for.

## 1. Does this need a device?

- Anything provable in process is a unit test, and what crosses a process
  boundary is a fast e2e flow on the fake driver (`e2e/README.md`). A
  device is for what only the real tool can answer: a boot, a snapshot, a
  stream, a reply's exact shape, a time.
- The tool guard lets only the main session, a `hardware-fix` worker and the
  `hardware-verifier` start a slow-lane run (`SLOW_LANE_AGENTS` in
  `.agents/scripts/tool-guard.mjs`; delivery rule 16). A bug triager never
  does: it hands off, blocked on a slow-lane run of the test.

## 2. Read what the driver already knows

Before asking the device, read the platform's manual: the order of a boot
and what "ready" waits for, how a seed is made and copied, what scopes
every command, and the known gaps.

- iOS: `src/drivers/ios/AGENTS.md`. Android: `src/drivers/android/AGENTS.md`,
  with `src/drivers/android/screen/AGENTS.md` for a stream.
- What both keep: `src/drivers/AGENTS.md`.
- The path a request takes: `docs/internal/flows/device-selection.md`,
  `docs/internal/flows/device-exec.md`, `docs/internal/flows/startup.md`.

A known gap that matches the symptom is the answer: name it, with its
issue when the manual gives one.

## 3. Ask the tool, changing nothing

Run `scripts/slow-e2e.sh host` first. Refusal: stop without probing the
platform or changing the host setting.

Help and source reads need no reservation. Before querying a real device
outside a lane, run `scripts/slow-e2e.sh reserve debug <issue-or-run-name>`
and keep the returned token. Exit 75 means busy. A role that cannot
reserve hands off to the main session. Run
`scripts/slow-e2e.sh heartbeat <token>` before each device command and
at least hourly. If renewal fails, stop. On every exit release with
`scripts/slow-e2e.sh release <token>`. Release before step 4, whose
runner takes its own reservation. Never force release.

`docs/internal/agent-rules/toolchain.md`, "Other tools' source", says
where each tool's truth is read:

- The installed Xcode and Android SDK tools: run them, `<tool> --help` or
  the command itself.
- Simlock's own CLI, built from the checkout: `pnpm build`, then
  `node dist/cli/main.js <command> --help` or the command itself.
- agent-device: its source at the version `package.json` pins, never its
  docs alone.

Look in the right place. Under the `simlock` device set, Simlock's
simulators are in their own set, so a bare `xcrun simctl list` does not
show them. Its emulators sit behind its own adb server, and the driver's
calls carry `ANDROID_AVD_HOME` and `ANDROID_ADB_SERVER_PORT`; without them
a call reaches the user's AVD home and the shared adb server (the two
platform manuals). The CLI's `simctl` and `adb` commands fill that scoping
in and refuse the verbs that destroy.

What a hand command must not do:

- Stop, erase or delete a simulator, an emulator or a daemon. The lane's
  own `clean` and `stop` are the only way (`run-slow-lane`).
- Treat a name as ownership: a `simlock-` name proves nothing, and the
  device may be a person's or another instance's (safety rule 8 in
  `docs/internal/agent-rules/safety.md`). Everything Simlock's registry
  does not hold is read-only (safety rule 1).
- Leave something behind. A launchd probe is a throwaway LaunchAgent under
  a `com.callstack.simlock.probe` label, booted out afterwards
  (`toolchain.md`, the same table).

## 4. Reproduce it as one slow-lane case

A reproduction someone can run again is a case in an `e2e/slow-*.test.ts`
file, not steps typed by hand. `e2e/README.md`, "Writing a flow", binds it:

- Build on the helpers in `e2e/helpers/`. `waitFor` is the only timing
  primitive, and each wait carries its own bound, so a hang fails with the
  wait's name.
- Join a flow whose daemon already has the device the case needs. A
  real-driver flow passes `keepSeeds`; the README names the flows that
  leave it out.
- A case about leasing, and not about what a device does, runs on one
  platform.
- A case in a slow file whose body reads no real device needs a `why:`
  comment (the test lint, testing rule 7).

Check the machine for what the case needs (the table in
`.claude/skills/run-slow-lane/references/machine.md`), then run that one case:
`scripts/slow-e2e.sh <file> -t "<title>" --bail=1`.

## 5. Read the run

Read these, in this order, and not the whole log:

1. The log's `SLOW ERROR` line and the failing assertion.
   `scripts/slow-e2e.sh status` names the last run's log.
2. The test's own output: the lane keeps each flow's step and
   `device.ready` lines.
3. The daemon's logs. Each test's `daemon.log` files are copied, pass or
   fail, to a `-daemons` folder beside the run's log, one folder per home.
4. The machine. `scripts/slow-e2e.sh triage <log>` gives each failure a
   class; `load` means the host was busy while it ran, and its printed
   rerun, alone, is what checks that.

## 6. Test the assumption before another fix

Two fixes for one test have failed: stop fixing
(`.claude/skills/implement/references/hardware-fix.md`, step 3). Write, in one
sentence, what both assumed about the device. Make the one measurement
that would come out differently if it were false, on the lane.

False, and what fails is a bound or an expectation of the spec: no fix
reaches it; that is a `spec needs`, with the row, the expected value and
what was measured.

A measurement that takes more than four minutes runs as one script that
writes its result to a file, started in the background where the harness
allows it (`run_in_background`), so the turn ends and you are woken to
read the file. Never sit in a loop of short waits: each wake after five
idle minutes sends the whole conversation again, uncached.

A number from a spike, a prototype or steps run by hand sets no bound: a
spec row then states the direction only, and the test that proves it
records the figures (`.claude/skills/spec-session/design.md`).

## 7. Carry it down

1. A fake that answers differently from the real tool is a cause too:
   correct the fake from the real reply, so the fast tests catch it next
   time.
2. Then a fast test that fails without the fix (testing rule 10), then the
   fix: the `write-tests` skill.
3. A fact about the platform that the code cannot show (an undocumented
   file, a flag one version rejects) goes in the driver's manual, under
   its rules or its known gaps (documentation rule 7).
4. A spec's Facts row about another tool cites its source at the version
   this repo uses, or a command run on this machine, never a summary or
   its docs alone (`toolchain.md`, "Other tools' source").
