# Agent rules: toolchain

For permitted test commands see [Tests agents run](../../../.agents/skills/write-tests/SKILL.md#tests-agents-run).
For existing table designs only, generate the task skeleton with `node .agents/scripts/spec-body.mjs task-skeleton <feature> <T<n>|issue>`.

## Code search

Use [explore-before-change](../../../.agents/skills/explore-before-change/SKILL.md#3-search)
for the `pnpm exec ast-grep` commands and pattern traps.

## Checks agents never run

Hooks and CI run these. Never run them by hand, and never the tools behind
them (from `node_modules/.bin` or any other path): `pnpm check`, `pnpm test`,
`pnpm test:timing`, `pnpm typecheck:e2e`, `pnpm typecheck:e2e:types`, `pnpm lint`, `pnpm lint:comments`, `pnpm lint:tests`,
`pnpm format`, `pnpm format:check`,
`pnpm fallow`, `pnpm mutate` (outside the `harden-tests` routine and a
refactor's `--touched-by` run, below), the whole
e2e suite, the console lane in every browser (`pnpm test:console`), `tsc`,
`oxlint`, `depcruise`, `oxfmt`, `fallow`, `stryker`, `.agents/scripts/comment-lint.mjs`
(outside the `garden-comments` routine), `.agents/scripts/test-lint.mjs`. A PreToolUse hook
(`.agents/scripts/tool-guard.mjs`) refuses them in every sub-agent, but runs `tsc --noEmit`
on a project `pnpm typecheck` compiles as `pnpm typecheck`; keep its list and this one the same.

- **Commit hook:** formats the staged files and stages the result, then
  lint, the comment lint (architecture rule 17), the test lint (testing
  rules 5, 6, 7 and 10 and always-in-scope 8, on the lines the commit adds;
  and the shapes of testing rules 5 and 11 in `.agents/test-shapes/`, on the
  whole of each staged test file and test helper, where CI reads every one) and
  typecheck. Errors show in its output. Its commit-msg step
  (`.agents/scripts/commit-msg-check.mjs`) refuses a subject on
  `<kind>/<n>` that is not `<type>(<scope>): <what> (#<n>)`, and on
  `bug/<n>-repro` one that is not `test: reproduce #<n> — <claim>`.
- **Push hook:** CI's Fallow command on the whole tree, the
  `*.repo.test.ts` files, the protocol and docs-surface checks and the
  e2e typecheck, side by side; lefthook prints how long each took. A test that reads the repository's files instead of
  importing code is named `*.repo.test.ts`:
  `pnpm test:changed` selects it only when the branch edits the test
  itself, so the hook runs every one, except on `bug/<n>-repro` and
  `wip/<n>-repro`, where a triage's reproduction fails by design; CI runs
  them all.
- **CI:** what `pnpm check` runs, and Fallow, on every push. CI's Fallow
  (`fallow --ci`) checks the whole tree and fails on any dead-code finding
  or clone group, `warn` rules included; complexity fails above the
  `.fallowrc.json` limits, and refactoring targets never fail. Its findings
  show as annotations on the PR. A `fallow-ignore` comment names its reason
  after ` -- `, and one that no longer hides a finding fails. The `pnpm
  check` steps run as parallel jobs (static checks with the protocol and
  docs-surface checks, the unit tests in three shards, the unit
  tests on Windows in five shards, the timing tests, the e2e lane in three
  shards, the fleet-window lane); the Quality check passes only when all of them do. The Windows
  shards run on every push to `main`, and on a pull request whose change
  can give another result on Windows (list in `ci.yml`). Windows never runs
  the iOS driver's own tests, and a pull request that changes only the
  product, the website or the docs the scripts do not read leaves out the
  tests of the repository's scripts (the groups in
  `src/test-support/unit-skip.json`, ADR 0127). The Swift tests and
  the timing tests also run on every push to `main`; on a pull request the
  Swift tests run when it changes `vendor/screen-capture/`, `.gitattributes`
  or `ci.yml`, and the timing tests unless it changes only docs, the website,
  agent config or root Markdown files. A contributor on Windows
  runs the tests from Git Bash with Python 3 and jq installed, never PowerShell. A
  failure only a `Unit tests (Windows) (n/5)` job shows is reproduced by
  rerunning that job on the base commit's CI run (`gh run rerun <run> --job
  <job>`), not locally. The console DOM tests run with the unit tests. The console lane runs
  in Chromium in two shards (the required Console check passes only when
  they all do) on every push to `main`, and on a pull request when it
  changes a source, UI, console spec or build file.

## Mutation testing

Part of delivery for a refactor only (delivery rule 18). On the branch's
pin commit, `pnpm mutate --touched-by <head>` mutates the source lines that
commit has and `<head>` moves or changes, and runs them against the pins
and the existing tests; it exits 0 only when every mutant died. The
implementer runs it before the refactor, and the gate again through
`refactor-check.mjs`; the results cache in the clone's git directory, so a
second run on unchanged lines is quick.

`node .agents/scripts/refactor-check.mjs --pr <m>` is the gate's
refactor check (delivery rule 18): it fetches the PR, prepares detached
worktrees of the merge base or pin commit and of the head, and compares
test titles, the module surfaces, the pins and the mutants. `--base <sha>
--head <sha>` checks two commits of this clone with no PR.

Otherwise not part of delivery. The weekly `harden-tests` routine runs `pnpm mutate
<base> --max-lines 1500` on `main` for the source lines changed since
`<base>`, newest files first up to that many lines, kills the survivors that
would hurt a user, with at most five new tests, and opens one tests-only PR. The
script first runs only the test files that import a changed file, or reach
it through their own module's `index.ts`, or that the branch changed; a
mutant those leave alive gets a second run with every related test file.

## Routines

Scheduled routines run these skills on a schedule. All but the four
named below the table open one PR that goes through the reviews its diff's
kind gets and the merge gate:

| Routine            | Skill               | When   |
| ------------------ | ------------------- | ------ |
| Test hardening     | `harden-tests`      | weekly |
| Test audit         | `audit-tests`       | weekly |
| Comment gardening  | `garden-comments`   | weekly |
| Note gardening     | `garden-notes`      | weekly |
| Recurring findings | `recurring-findings` | weekly |
| Refactor           | `refactor`          | weekly |
| Upstream check     | `check-upstream`    | weekly |
| Release scenarios  | `release-e2e`       | weekly |

`recurring-findings` opens draft task issues instead of a PR, and skips
the shared [PR ending](../../../.agents/skills/make-change/references/finish.md).
`release-e2e` runs on the spare and files bugs. `check-upstream` comments
on issues. `refactor` files an issue and uses `deliver` when eligible.
All other routines follow that shared ending.

## The real-proxy lane

`pnpm test:real-proxy` runs Simlock behind oauth2-proxy and Dex (both in
Docker, host networking) and signs a person in through them in Chromium. Linux
with Docker only; agents never run it, CI does (the "Real proxy" workflow, on a
pull request that changes source, and weekly). One run per machine: ports 4180,
5556 and 4700 are fixed, and the setup fails naming one that is busy.

## The list of Node versions with security fixes

`simlock doctor` judges the daemon's Node by `src/dispatch/node-releases.json`
(ADR 0147 §10), which a person keeps. The "Node releases" workflow runs
`scripts/node-releases-check.mjs` weekly and opens one `request:new` issue
when Node has published something newer; the issue says what to change.
`node scripts/node-releases-check.mjs` runs the same check by hand and
posts nothing. Its header says what each field of the list means.

## The screen capture programs

`pnpm build` runs `scripts/build-capture.mjs`: it copies the vendored scrcpy
server into `dist/vendor/scrcpy/` and the two simslim programs into `dist/vendor/simslim/`, each after checking its pinned SHA-256, and on a
Mac with Xcode selected it builds `vendor/screen-capture/` (Swift) into
`dist/bin/simlock-screen-capture`, `dist/bin/simlock-device-capture` and
`dist/bin/simlock-usb-capture`, one product per `swift build`, each whether or
not the others built. The USB program needs the Camera permission, which macOS
ties to its signature. An ad hoc build that changed it is asked again: run
`simlock device allow-camera` from that build at the Mac.
`SIMLOCK_CODESIGN_IDENTITY` names a codesigning certificate to sign it with, and
one answer then lasts across builds. The release workflow sets it from the
secrets `APPLE_DEVELOPER_ID_P12` (base64) and `APPLE_DEVELOPER_ID_P12_PASSWORD`,
and fails without them. Elsewhere the
Swift build is skipped and iOS streams report unavailable. No build checks
a CoreDevice version: the device program is the one place that enforces that
pin.

The repository is a pnpm workspace (ADR 0077): `simlock` at the root and
`@simlock/e2e` under `packages/e2e`. The build steps run through Turborepo
(`turbo.json`): `pnpm build`, `pnpm build:e2e` and the test scripts that build
first run the root package's `//#build:*:run` tasks (and `pnpm build` also
`@simlock/e2e#build`, `tsc` to `packages/e2e/dist/`) and skip each one whose
inputs (listed per step in `turbo.json`) did not change, restoring its
`dist/` files from `.turbo/cache` in this worktree. A new `turbo run` call
names the `//#` ids. Any `package.json` change reruns every step. A capture
build that skipped Swift (no Xcode selected) is cached too: once Xcode is
selected, run `pnpm build:capture --force`.

Neither runs in the unit, e2e or console lanes: both read a booted device's
screen, which means real devices and the slow lane. The lanes cover what this
repo writes -- the stream module, the drivers' capture code against fakes, the
envelope -- and the console lane runs a stand-in program that writes the same
envelope from stills (`e2e/console/screen-capture.ts`), named by the fake
driver's `screenCaptureCommand`. On a Mac with Xcode, `swift test
--package-path vendor/screen-capture` runs the Swift tests (the envelope's
size changes, the log-line parser, the panel follower and its watchdog, a
dead daemon, the registration record); CI's `Swift tests` job runs it too,
on a pull request only when the package, `.gitattributes` or `ci.yml` changes. A
change to the Swift program that reads a real screen is checked by
hand on a machine with a simulator, where
`node vendor/screen-capture/scripts/unframe.mjs <capture> out.264` turns the
bytes it wrote into Annex-B and counts each tag, and `ffprobe out.264` says
whether they decode.

## The simulator jail

The same script builds `src/drivers/ios/backends/simctl/jail/` (Swift, ours, no upstream) into
`dist/jail/`: `libsimlock-jail.dylib` for the iOS Simulator and `simlock-jail`
for the Mac, with `profile.sb` copied beside them. Each binary is compiled by
`swiftc` once per CPU (arm64 and x86_64) and joined by `lipo`; one that did not
build, or lost a slice, is left out with a warning, and the profile ships only
beside both. The release job fails when `dist/jail/` lacks one of the three or the
tarball does. The iOS driver uses them on a worker with `ios.sandbox.enabled` (ADR 0103):
it compiles a profile per simulator and boots with the jail's keys.

All of it rests on private Apple interfaces (`src/drivers/ios/backends/simctl/jail/private.h`,
the profile language, the `SIMCTL_CHILD_` environment of `simctl boot`), so a
new macOS, Xcode or iOS runtime needs a check by hand:

1. `simlock-jail compile profile.sb <out> NAME=VALUE ...` with the values
   `profile.sb` lists at its top, every path a real path.
2. `simctl boot` (never `bootstatus -b`, which drops the environment) with
   `SIMCTL_CHILD_DYLD_INSERT_LIBRARIES` naming the library and
   `SIMCTL_CHILD_SIMLOCK_JAIL_DIR` the folder that holds one folder per
   simulator, named by its UDID: the compiled profile is that folder's
   `profile`, and its `token` file holds the token the profile was given.
3. `simlock-jail check` with the pid of that simulator's `launchd_sim` and of
   its children exits 0, Settings opens, and an app installed from a folder
   inside the simulator's own folder cannot list the worker's home.

That was done on macOS 26.6 with Xcode 27.2 and the iOS 27.2 runtime, on Apple
silicon, with an XCTest run and an agent-device session inside the jail. The
x86_64 library slice has not run in a simulator. The unit lane covers only
what the script does with the tools' results (`src/build-capture.test.ts`).

What the jail changes for whoever boots under it: `simctl install`,
`addmedia` and Xcode's test-runner install read their source inside the
simulator, so it must be in a folder the profile allows; `simctl spawn` of a
program of the Mac's is refused; a loopback port is reachable only when it
was named at compile time.

## The service launcher

On a Mac with Xcode the same script builds `src/ports/service/launcher/` (Swift)
into `dist/bin/Simlock.app`, whose program `simlock-daemon` starts and supervises
the installed Node of a macOS service (ADR 0138). The top of `main.swift` states
what it reads, what it hands Node and its exit codes. Both CPUs are in one file,
signed as `dev.simlock.daemon` the way `simlock-usb-capture` is: ad hoc, or with
`SIMLOCK_CODESIGN_IDENTITY`. An app that did not build or could not be signed is
left out with a warning. The release job checks the Developer ID signature of the
packed app for each CPU. `src/ports/service/simlock-daemon.test.ts` runs the
launcher against real processes on a Mac with Xcode or its command line tools; CI
has no such unit run.

`simlock daemon install` copies the app into the role's data directory, and a build
without it installs the plist of ADR 0112. `e2e/service-launcher.test.ts` runs the real
daemon under the built app, on a Mac that has one. launchd itself, `sudo` and Login Items
are in no test.

To run it by hand, copy `Simlock.app` to an empty folder, write a `service.json`
beside it and start `Simlock.app/Contents/MacOS/simlock-daemon`.

## Slow lane

The maintainer opts in **only the spare** by putting `spare` alone in
`~/.config/simlock/device-host` there, or setting `SIMLOCK_DEVICE_HOST=spare`
in the environment of the picker and runner. Prefer the file so all T3
threads on that account agree. [Dispatch](../../../.agents/skills/dispatch/references/host.md)
discovers it at selection time; no machine name or ID goes in the schedule.
`scripts/slow-e2e.sh host` checks permission without touching devices. Unset
or unrecognized hosts decline with 69. Never configure a host as an agent.
The maintainer can authorize a specific attended command on another host
with `SIMLOCK_ATTENDED_DEVICE_RUN=1`; never persist or infer that grant.
Routine work never uses the daily driver for devices, even when the spare
is busy. Existing owners can still stop and release if host settings change.

Use [run-slow-lane](../../../.agents/skills/run-slow-lane/SKILL.md) for the
runner, machine checks, results and cleanup; `verify-hardware` for PR proof.
The script header lists commands and exit codes. All worktrees share one
reservation. A selected slow suite checks its runner in E2E setup.

- For work across separate shell calls use
  `scripts/slow-e2e.sh reserve release|debug <owner>`. Keep the token
  from stdout. Release runs its preflight under the reservation. Renew
  with `scripts/slow-e2e.sh heartbeat <token>` before each device action
  and at least hourly. A failed renewal means stop touching devices.
  After teardown use `scripts/slow-e2e.sh release <token>` on every exit.
  Two hours without renewal expires these reservations. A lane or nightly
  contract is reclaimable when its process dies. A maintainer recovering
  a stuck machine can use `stop --force` for a lane or `release --force`
  for a reservation after checking the owner. Agents never force either.
  Releasing a reservation leaves its devices and processes untouched.
- Nightly: `.agents/scripts/slow-lane-nightly.mjs`.
- Give critical nightly cases stable `[journey:id]` tags, one per behaviour
  and platform; keep them through renames or consolidation. `report <state>`
  compares them to the last accepted run on that host. Missing, blocked,
  skipped and failed checks are never passes. After reconciling a complete
  comparable run use `report <state> --accept` to establish or advance the
  baseline. Keep different hardware profiles in separate `SIMLOCK_SLOW_TOOLS`
  directories. `--apply` files findings but cannot advance the baseline.

A Done when line needs the slow lane when it needs a real simulator or
emulator. It says so in its own words ("on a Mac with an iOS runtime: ...")
and names the slow-lane test that proves it.

## Other tools' source

A spec's Facts row about another tool cites that tool's source at the
version this repo uses, or a command run on this machine; never a summary or
the tool's docs alone.

| Tool | Version | Read it |
| ---- | ------- | ------- |
| agent-device | the version `package.json` pins for `@agent-device/proxy` (tag `v<version>`) | `git -C <checkout> show v<version>:<path>` in a clone of `callstack/agent-device`. No clone: `gh api 'repos/callstack/agent-device/contents/<path>?ref=v<version>' -H 'Accept: application/vnd.github.raw'`. The proxy as simlock bundles it: `node_modules/@agent-device/proxy/dist` |
| Android SDK tools, Xcode tools | the installed ones | run them: `<tool> --help`, or the command itself |
| simlock's own CLI | `main` | `pnpm build`, then `node dist/cli/main.js <command> --help` or the command itself |
| systemd (Linux service units) | tag `v255` (Ubuntu 24.04 LTS); CI's fast lane runs on Linux (`ubuntu-24.04`), the slow lane does not | `gh api 'repos/systemd/systemd/contents/<path>?ref=v255' -H 'Accept: application/vnd.github.raw'` |
| launchd, launchctl, plutil (macOS) | the installed ones | run them: a throwaway LaunchAgent under a `com.callstack.simlock.probe*` label, booted out afterwards |

## A machine that runs agents

Every thread starts in a worktree of its own, cut from `origin/main`. The
clone's main checkout is only what they copy from: nobody edits a tracked
file or commits there (`.agents/scripts/main-checkout.mjs`, run by the
pre-commit hook and the edit hook; its header says what it lets through).
Its T3 Code project has three settings, set once per machine:

- Auto pull on, so the main checkout follows `origin/main`.
- New threads start in a worktree.
- A script that runs when a worktree is created, in that worktree:
  `.agents/scripts/worktree.sh --prepare "${T3CODE_WORKTREE_PATH:-$PWD}"`.

One machine, the maintainer's choice, also has the hourly Dispatch task,
which starts the work on all of them and posts what waits on the
maintainer: the `dispatch` skill, "The task on a machine". Its run pulls
that machine's main checkout itself. Threads T3 Code archived leave their worktrees on disk;
`.agents/scripts/worktree-gc.mjs` removes them with delivery's own.

## Providers and harnesses

[T3 delivery](../T3-MODEL-ROUTING.md) selects a profile for dispatch,
implementation, independent checks and integration. Use the assignment
and [launch adapter](../../../.agents/skills/deliver/references/launch.md)
for the active harness. T3 validates bound task results at the planner
boundary. Hooks supply earlier feedback where available. `.agents/skills/`
owns all procedures; `.claude/skills` is a compatibility link.

## Codex

The `openai` profile can use Codex for the parent and every child.

- **Instructions.** Codex reads the root `AGENTS.md` and finds the skills
  in `.agents/skills`. It reads a skill's
  `name` and `description`; `model` and `effort` mean nothing to it.
- **Tool names.** On Codex,
  `AskUserQuestion` is a question in the chat with the recommendation
  first; loading a skill is opening its `SKILL.md`; the `Agent` tool is
  `spawn_agent` with the default worker and `fork_turns: "none"`. Pass the
  generated assignment in `message` and wait with `wait_agent`.
- **Guards.** `.codex/hooks.json` runs `.agents/scripts/codex-hook.mjs`,
  whose header says which script runs on which event: the refusal of an
  edit in a shared main checkout, the rules and skills of a path with its
  first edit, the module manuals, the tool guard, the budget guard, the
  refusal of a stage agent started with its parent's conversation, and
  the report guard when a stage agent stops. The commit and push hooks are git's and run
  under any tool.
- **Once per machine.** Codex runs a project's hooks only after it was
  shown them: in the main checkout start `codex`, accept the trust
  prompt, type `/hooks` and trust the handlers that name
  `codex-hook.mjs`; again whenever `.codex/hooks.json` changes. In a
  worktree Codex reads the main checkout's `.codex/hooks.json`, never the
  worktree's (measured on 0.177.1), so a change to the hooks takes effect
  once `main` has it.
- **Not on Codex.** Codex shows a hook an agent's prompt encrypted, and
  writes it encrypted in the session's rollout. So the tool guard checks
  no stage agent's prompt there. The assignment's first `worker-role.mjs enter`
  command identifies that worker to its hooks. The stop hook meters a bound
  rollout on the issuing clone; `node .agents/scripts/usage.mjs
  <rollout>` prints what a Codex session used. Codex checks literal `gh`
  arguments and ordinary body files before execution. It cannot install
  the shim on PATH, inspect shell expansion or read a future pipe. Use
  ordinary files for posted bodies.
- **Not tried.** A whole delivery on Codex. Each piece above was measured
  alone, on Codex 0.177.1.

## OpenCode

The local v2 plugin under `.opencode/plugins/simlock/` connects assignment,
shell, edit and idle events to the shared guards and usage journal. It puts
the GitHub shim on the shell PATH. A missing plugin leaves the planner's
result, budget and merge checks in force; local tool feedback and metering
require the adapter. Use the `copilot` profile for GitHub Copilot.

## Antigravity

An Antigravity session (the `agy` CLI, the IDE, a T3 Code thread) works
in this repository. Use the `antigravity` profile (alias `gemini`): Antigravity and Pi
models, in the order of `.agents/model-routing.json`'s families.

- **Instructions.** Antigravity reads the root `AGENTS.md` and finds the
  skills through `.agents/skills`. It reads a skill's `name` and
  `description`; `model` and `effort` mean nothing to it. It never reads
  a module's `AGENTS.md` on its own: the manual hook sends it, after a
  read with the file tool too.
- **Tool names.** On Antigravity
  `Bash` is `run_command`, `Read` is `read_file`, `Write` and `Edit` are
  `write_file` and `edit_file`, `AskUserQuestion` is `ask_question`, and
  the `Agent` tool is `invoke_subagent`, whose agent always runs in the
  background and messages its parent. Loading a skill is opening its
  `SKILL.md`. A command has no timeout: one that outlasts its wait, 10 s
  at most, goes on in the background, and Antigravity tells the agent
  when it ends.
- **Workers.** Use the built-in general worker. The assignment goes in
  `Prompt`. It inherits the session model and reports with `send_message`.
- **Guards.** `.agents/hooks.json` runs `.agents/scripts/agy-hook.mjs`,
  whose header says which script runs on which event and how each answer
  is put in Antigravity's form: the refusal of an edit in a shared main
  checkout, the rules and skills of a path with its first edit, the
  module manuals, the tool guard and its repairs, the `gh` shim, put on
  PATH in each command that names `gh` or a kit script, the checks of a
  stage agent's prompt with its ledger tag and mode, the report guard when a stage agent stops, and the budget guard
  on every tool call but `send_message`. A hook's text
  reaches the model before its next call, not with the tool's result.
  The commit and push hooks are git's and run under any tool.
- **No trust step.** Antigravity runs the hooks of the checkout it works
  in, a worktree's own included, without asking (measured on 1.5.31). So
  a branch's change to `.agents/hooks.json` binds in its worktree at
  once, and a pull request from outside that changes it is read before
  any Antigravity session opens its branch (`screen-pr.mjs` lists a
  change under `.agents/`). A hook that fails lets the call through: a
  guard there refuses mistakes, and the merge gate is what holds.
- **Not on Antigravity.** `ensure-pnpm.sh` is not started.
  `instruction-reads.mjs` and `delivery-counters.mjs` read
  Claude Code's transcripts and count no Antigravity run;
  `node .agents/scripts/usage.mjs <log>` does print what an Antigravity
  session used, from the log of any of its conversations and without
  thinking tokens, which no log holds. The budget guard's hard limit
  blocks and kills nothing. Strict review requires an available advanced-tier model.
  A main session that runs `deliver` gets the module
  manuals it would not get on Claude Code.
- **Not tried.** A whole delivery on Antigravity. Each piece above was
  measured alone, on Antigravity CLI 1.5.31.

## Project checks

- **Strict test areas** (testing rule 3): `src/leasing/`; in `src/core/`,
  the registry and its lock (`registry.ts`, `domain/serialized-decision.ts`,
  `device-operation-claims.ts`), reclaim, quarantine and destruction
  (`reclaim-coordinator.ts`, `quarantine-coordinator.ts`, `reaper.ts`,
  `cleanup/`, `cleanup-executor.ts`, `nuke.ts`, `nuke-service.ts`,
  `managed-device-lifecycle.ts`), ownership (`physical-enrollment.ts`) and
  startup (`startup-converger.ts`); `src/drivers/device-root/`; and the
  validators of wire input in `src/contract/` (safety rule 10).

- **Published surfaces.** A change to a schema, a contract type or a
  validator reruns the tests of every surface that publishes it: MCP
  `tools/list`, HTTP error bodies, CLI help. A refinement can empty a
  published schema while every unit test stays green.
- **Contract shapes.** Every change to a contract shape bumps
  `DAEMON_PROTOCOL_VERSION` by one in the same PR (a spec's "protocol +1 at
  merge" means this too), so two tasks that change contract shapes
  overlap even when they touch different files. The push hook and CI run
  `.agents/scripts/protocol-bump-check.mjs`: a contract shape change with
  no bump, or a bump with no shape change, fails. A contract edit that
  changes no wire shape (a refactor, a client-only error code) carries the
  commit trailer `Protocol-bump: none (<reason>)`.
  A change to a call the gateway sends to workers keeps the last release's
  worker working, which the `fleet-window` CI job proves on every pull
  request, or carries the trailer `Fleet-window: broken (<reason>)` and
  closes the window in `src/contract/protocol/last-release.ts`; the bump
  check accepts the trailer and the closed record only together.

- **Two unit groups.** `vitest.unit.config.ts` is the `unit` project. A
  file that calls `vi.mock` or `vi.doMock` runs in a worker of its own;
  every other unit test file shares its worker with other files, so a
  module it loads is not loaded again for the next file. `--project unit`
  runs both groups, `--project 'unit (shared)'` or `'unit (isolated)'` one.
  Between files vitest restores spies and module mocks, and
  `src/test-support/shared-worker.ts` puts back fake timers, stubbed
  globals and environment variables. State a helper module keeps outlives
  the file; a helper registers no hook when it loads.
  `src/test-support/quick-waits.ts` makes `vi.waitFor` look again after
  5 ms, not 50.

## Review measurement

Every delivery stage and review lens assignment begins with
this line, `-` for a key that does not apply yet:

```
ledger: pr=<M> issue=<N> stage=<build|audit|fix|hardware-fix|review|hardware> round=<1|2|fix-check> role=<implementer|reviewer|spec|code|claims|hardware-verifier> lens=<behaviour|tests|both>
```

`node .agents/scripts/review-metrics.mjs --pr <M> --issue <N> [--findings
<file>]` reads the issuing clone's journal first, falling back to local
Claude transcripts. `--routed` and `--local` select one source explicitly.
It prints models, seconds, tokens and cost, and with
`--findings` the outcome and class counts; [REVIEW.md](../../../.agents/skills/review/REVIEW.md) says
what goes in the findings file and where the result is posted. With
`--findings` it also checks the findings file and writes a class that
starts with a rule and its number back as that rule plus `detail`; the
script's header says what it refuses. Runs tagged `stage=replay` (a frozen snapshot reviewed
again by `review-replay.sh`) are left out unless `--replay` is given.
`node .agents/scripts/delivery-metrics.mjs [--end <iso>] [--days 14] [--prs <n,n>] [--json]`
prints cost, time and autonomy per merged PR. Check the [measurement coverage](../T3-MODEL-ROUTING.md#5-measurement-and-rollout): only legacy measurements include the orchestrator.
Run it weekly: it keeps the sleep record the wall times need.
`node .agents/scripts/deliver-step.mjs` writes this line on every stage prompt it prints.
