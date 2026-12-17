# Agent rules: toolchain

This project's commands and project-only checks. Agents and skills name no
command of their own: they take every command from here. The
`write-tests` skill copies "Tests agents run", and the implementer and the
bug triager start with that skill loaded; change the copy with the section
(`src/tests-agents-run.repo.test.ts` holds both).
A task's skeleton: `node .agents/scripts/spec-body.mjs task-skeleton <feature> <T<n>|issue>`.

## Tests agents run

| What                                           | Command                                      |
| ---------------------------------------------- | -------------------------------------------- |
| Unit tests that import what the branch changed | `pnpm test:changed`                          |
| One unit test file                             | `pnpm exec vitest run --project unit <file>` |
| Types across the project, before a commit      | `pnpm typecheck`                             |
| One console DOM test file (`*.dom.test.tsx`)   | `pnpm exec vitest run --project ui-dom <file>` |
| One timing file (`*.timing.test.ts`)           | `pnpm exec vitest run --project timing <file>` |
| Fast e2e files (builds first)                  | `pnpm test:e2e <files>`                      |
| Fleet-window lane against an older ref (a build of the ref) | `FLEET_WINDOW_REF=<ref> pnpm test:fleet-window` |
| Console specs the diff touched, Chromium only (1) | `pnpm test:console --project=chromium <spec files>` |
| Console screenshots, when a page's look changes (3) | `pnpm console:screenshots`              |
| Website build and its HTTP API check (2)       | `pnpm --dir website install && pnpm --dir website build && node website/scripts/check-openapi.mjs` |

`pnpm test:changed` waits its turn behind another such run by this user on
the machine, in any checkout, and prints whose pid and directory it waits
for, at once and then about every 30 s (`scripts/test-queue.mjs`; its header
gives the bound and the off switch).

(1) Only when the diff touches `ui/`, `e2e/console/`, `src/http/` or
`src/contract/`, and only the spec files it changed or whose page it
changes; CI runs the whole lane. A page's behaviour is a DOM test, which
`pnpm test:changed` runs; this lane holds what needs a real daemon or
browser engine. Always with a spec file, in the foreground; the tool guard
sets `timeout: 600000` on a sub-agent's test run.

(2) Only when the diff touches `website/`, `src/http/`, `src/contract/`,
`src/modules/` or a module's `definition.ts`.

(3) Writes `docs/internal/console-redesign/current/*.png` from the fixture
pages; it compares nothing. Open the pictures the change touched.

## Code search

ast-grep is a dev dependency, not on `PATH`: run it as `pnpm exec
ast-grep`. Claude Code also loads ast-grep's two skills, from the plugin
`.claude/settings.json` pins to one commit.

| What                                      | Command                                                        |
| ----------------------------------------- | -------------------------------------------------------------- |
| Find a code shape                         | `pnpm exec ast-grep run --lang ts -p '<pattern>' src`, again with `--lang tsx` for `ui/src` |
| Find a shape a pattern cannot say         | `pnpm exec ast-grep scan --inline-rules '<YAML rule>' <paths>` |
| What a module exports, before a new helper | `pnpm exec ast-grep outline <dir> --items exports`            |
| A file's structure, before reading it     | `pnpm exec ast-grep outline <file>`                            |
| How ast-grep read a pattern               | add `--debug-query=pattern`, or `=ast` for the code's tree     |

The tool guard refuses the main session, a `spec-checker` and a
`spec-explorer` a read of more than 400 lines of one code file in one go,
and its refusal names the outline command (the header of
`.agents/scripts/tool-guard.mjs`, "whole file").

A zero result proves nothing until the same pattern or rule matches a
sample file that holds the shape, and a count is trusted only after a
broader search (the bare call, or grep) shows what it left out. Traps,
each measured on this repo:

- A pattern matches whole nodes. `new Promise($$$)` skips `new
  Promise<void>(…)`; match on `kind` with `has`, or write each spelling.
- `async` and `await` are not kinds; match them with `regex`.
- `try { $$$ } catch ($E) {}` misses `catch {}` and matches a catch that
  holds only a comment.
- `has` with `field: attribute` checks only an element's first JSX
  attribute; drop `field` for a list of children.
- `has` also sees punctuation, so `not: { has: { regex: "." } }` matches
  no block.
- `.ts` files parse as `ts` and `.tsx` as `tsx`; a JSX kind in a `ts` rule
  is an error.

A shape that is a rule of this repository is a file under
`.agents/test-shapes/`, which the test lint runs (the header of
`.agents/scripts/test-shapes.mjs`); `src/test-shapes.test.ts` holds a
fixture for each.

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
  and the four shapes of testing rule 5 in `.agents/test-shapes/`, on the
  whole of each staged test file and test helper, where CI reads every one) and
  typecheck. Errors show in its output. Its commit-msg step
  (`.agents/scripts/commit-msg-check.mjs`) refuses a subject on
  `<kind>/<n>` that is not `<type>(<scope>): <what> (#<n>)`, and on
  `bug/<n>-repro` one that is not `test: reproduce #<n> — <claim>`.
- **Push hook:** CI's Fallow command on the whole tree, the
  `*.repo.test.ts` files, the protocol and docs-surface checks, then the
  e2e typecheck. A test that reads the repository's files instead of
  importing code is named `*.repo.test.ts` and runs in about a second:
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
change behaviour a caller or user can see, and opens one tests-only PR. The
script first runs only the test files that import a changed file, or reach
it through their own module's `index.ts`, or that the branch changed; a
mutant those leave alive gets a second run with every related test file.

## Routines

Claude Code routines run these skills on a schedule. All but the four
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
the ending below; the same run records where each bug fixed that week
entered `main` and which stage let it through
(`.agents/scripts/escaped-bugs.mjs`, its header). `release-e2e` runs on
the Mac that holds the slow lane, on `main`'s packed build, files
`bug:new` issues and re-checks the bugs its earlier runs filed, and skips
the ending too. `check-upstream` only comments on `upstream` issues, and
skips it too. `refactor` opens one `refactor:new` issue from a
measured target and, when delivery rule 18's three conditions hold, sets
it ready and runs `deliver` on it, whose gate ends it instead. Every other routine ends the same way; its skill adds
only what it changes, and direct work (delivery rule 19) ends this way
too, through the `make-change` skill:

1. `reviewer` with the PR number, round 1, started as the `review` skill
   starts it. Fix each Fix line yourself, within the routine's kind of
   edit, then the check its `Rerun` names: `reviewer` with that round,
   `previous <Commit>` and the complete resolution ledger. `Rerun: none`
   with findings open: leave the PR in draft and report them.
2. Write the `## Review` section with
   `node .agents/scripts/review-ledger.mjs <M> --findings <the report's Findings file> --round 1:<Commit>`:
   `--skipped <roles>` for each review the diff's kind left out, a
   fix-check as `--round fix-check:review:<Commit>`. Its header lists the
   other options.
3. `gh pr ready <M>`, then `.agents/scripts/merge-pr.sh <M>`. Anything but
   a merge: leave the PR open and report.

In a cloud session, edit a PR body with
`gh api -X PATCH repos/<owner>/<repo>/pulls/<M> -F body=@<file>`
(`gh pr edit` is GraphQL, which the cloud refuses), and when `gh pr ready`
fails with a 403 naming the proxy's ready-for-review route, call that route.

## The real-proxy lane

`pnpm test:real-proxy` runs Simlock behind oauth2-proxy and Dex (both in
Docker, host networking) and signs a person in through them in Chromium. Linux
with Docker only; agents never run it, CI does (the "Real proxy" workflow, on a
pull request that changes source, and weekly). One run per machine: ports 4180,
5556 and 4700 are fixed, and the setup fails naming one that is busy.

## The screen capture programs

`pnpm build` runs `scripts/build-capture.mjs`: it copies the vendored scrcpy
server into `dist/vendor/scrcpy/` after checking its pinned SHA-256, and on a
Mac with Xcode selected it builds `vendor/screen-capture/` (Swift) into
`dist/bin/simlock-screen-capture` and `dist/bin/simlock-device-capture`, one
product per `swift build`, each whether or not the other built. Elsewhere the
Swift build is skipped and iOS streams report unavailable. Neither build checks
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

The same script builds `src/drivers/ios/jail/` (Swift, ours, no upstream) into
`dist/jail/`: `libsimlock-jail.dylib` for the iOS Simulator and `simlock-jail`
for the Mac, with `profile.sb` copied beside them. Each binary is compiled by
`swiftc` once per CPU (arm64 and x86_64) and joined by `lipo`; one that did not
build, or lost a slice, is left out with a warning, and the profile ships only
beside both. The release job fails when `dist/jail/` lacks one of the three or the
tarball does. The iOS driver uses them on a worker with `ios.sandbox.enabled` (ADR 0103):
it compiles a profile per simulator and boots with the jail's keys.

All of it rests on private Apple interfaces (`src/drivers/ios/jail/private.h`,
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

## Slow lane

The maintainer opts in **only the spare** by putting `spare` alone in
`~/.config/simlock/device-host` there, or setting `SIMLOCK_DEVICE_HOST=spare`
in that runner's environment. Designate its T3 environment to Dispatch.
`scripts/slow-e2e.sh host` checks permission without touching devices. Unset
or unrecognized hosts decline with 69. Never configure a host as an agent.
The maintainer can authorize a specific attended command on another host
with `SIMLOCK_ATTENDED_DEVICE_RUN=1`; never persist or infer that grant.
Routine work never uses the daily driver for devices, even when the spare
is busy. Existing owners can still stop and release if host settings change.

Tests that start real simulators or emulators. Run them only through
`scripts/slow-e2e.sh <test files>`:

- It holds the same machine reservation as release scenarios, device
  debugging and the nightly driver contract. It runs detached, prints
  its log path on stdout and `owner: <token>` on stderr, and writes
  `<log>.exit` when done. Keep the token local. The runner renews
  automatically. A selected slow suite checks its runner in E2E setup.
- Each test's `daemon.log*` files are copied, pass or fail, to
  `<log without .log>-daemons/<home name>/` next to the log before its home
  is deleted (`SIMLOCK_E2E_LOG_DIR`); a flow in the lane's reused home
  (`keepSeeds`, see `e2e/README.md`) gets `simlock-lane-home-<6 hex digits>/`.
- Exit 75: another run holds the lock; the script prints the holder.
- `--commit <full sha>` as the first argument: the run starts only when the
  checkout's `HEAD` is that SHA, else exit 65 naming both, before the lock.
  The run's log and `status` name the commit (`commit: <sha>`). Start a
  PR's run from its worktree with the PR's head; a branch that predates the
  flag hands it to vitest, which refuses it.
- Exit 69: the machine is unfit (low disk, a Simlock worker outside the
  lane holding the machine, or the pinned agent-device not installed);
  the script prints why.
- Vitest arguments pass through: `-t "<title>"` runs one test, `--bail=1`
  ends the run at the first failure.
- It first stops what earlier runs left behind. By hand: `scripts/slow-e2e.sh
  clean` (refused while a run holds the lock). Never stop a simulator,
  emulator or daemon any other way.
- `scripts/slow-e2e.sh check`: the checks a run starts with, without a
  run. Exit 69 with why when the machine is unfit. While a lane runs it
  stops nothing and checks only free disk and the other tools.
- `scripts/slow-e2e.sh check --fix`: the same, and installs the agent-device
  version `package.json` pins. With `--dry-run` it only lists what it would do.
- `scripts/slow-e2e.sh status`: the running test, the counts so far, how
  long the log has been quiet, and each failure. For a live reservation
  it names the owner, purpose, start and heartbeat even before a log exists.
  Cancel only your own run with `scripts/slow-e2e.sh stop <token>`.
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
- `scripts/slow-e2e.sh triage <log>`: the class of each failed test; `status` ends with `not run: <reason>` lines; the nightly is `.agents/scripts/slow-lane-nightly.mjs`.
- Give critical nightly cases stable `[journey:id]` tags, one per behaviour
  and platform; keep them through renames or consolidation. `report <state>`
  compares them to the last accepted run on that host. Missing, blocked,
  skipped and failed checks are never passes. After reconciling a complete
  comparable run use `report <state> --accept` to establish or advance the
  baseline. Keep different hardware profiles in separate `SIMLOCK_SLOW_TOOLS`
  directories. `--apply` files findings but cannot advance the baseline.
- This machine's settings live in `.slow-lane.env` at the main checkout's
  root (untracked): the variables below. The script reads it; nobody
  passes them by hand.

The machine can run a line only if:

| Line needs | Check                                                      |
| ---------- | ---------------------------------------------------------- |
| iOS        | `uname -s` is `Darwin`; `xcrun simctl list runtimes` lists one |
| Android    | `command -v emulator adb` finds both                       |
| iOS window | the iOS check; `mdfind "kMDItemCFBundleIdentifier == 'com.apple.dt.Devices'"` prints a path; `stat -f %Su /dev/console` is not `root` (someone is logged in); `pgrep -x DeviceHub` finds nothing (the test starts DeviceHub itself with `-shutdownStartedDevicesOnQuit NO` and quits it at the end). Run `scripts/slow-e2e.sh e2e/slow-ios-window.test.ts` |
| Physical iOS | `uname -s` is `Darwin`; `SIMLOCK_PHYSICAL_IOS` is the UDID of an iPhone on USB (trusted, Developer Mode on, unlocked, Auto-Lock Never); `SIMLOCK_PHYSICAL_IOS_APP` is a `.app` signed for it. `/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" /Library/Developer/PrivateFrameworks/CoreDevice.framework/Resources/Info.plist` prints a version whose major is 642 or later (streaming a phone needs the CoreDevice of Xcode 27 or later; the framework is machine-wide and does not follow `xcode-select`). DeviceHub and Xcode are not running during the lane. The stream cases need the iPhone on iOS 27 or later; an older iPhone runs the refusal case instead. Run `scripts/slow-e2e.sh --physical e2e/slow-ios-physical.test.ts` |
| iOS foldable | the iOS check; `xcrun simctl list runtimes` lists iOS 27.1 or later and `xcrun simctl list devicetypes` lists `iPhone Duo`; `scripts/slow-e2e.sh check --fix` passes; `command -v ffmpeg` finds it. Run `scripts/slow-e2e.sh e2e/slow-ios-foldable.test.ts` |
| iOS simulator input | the iOS check; `xcrun simctl list runtimes` lists an iOS 27 or later runtime; `uname -m` is `arm64`; `scripts/slow-e2e.sh check --fix` passes. Run `scripts/slow-e2e.sh e2e/slow-ios-input.test.ts` |
| agent-device through simlock | `node -v` is 22.12.0 or later (agent-device's own minimum); the iOS check and `uname -m` is `arm64` (the fixture app is arm64 only), or the Android check; `scripts/slow-e2e.sh check --fix` passes (it installs the agent-device version `package.json` pins for `@agent-device/proxy`); room for two devices: `node -p "os.totalmem() / 2**30"` prints at least 7 for iOS or 12 for Android (simlock's 4 GiB OS reserve plus two of its default 1.5 GiB iOS or 4 GiB Android per-device budgets). Run `scripts/slow-e2e.sh e2e/slow-agent-device.test.ts` or `scripts/slow-e2e.sh e2e/slow-agent-device-gateway.test.ts` |
| Physical Android | `command -v adb` finds it; `adb devices -l` lists `$SIMLOCK_PHYSICAL_ANDROID` on a USB transport (a `usb:` field) in state `device`; `SIMLOCK_PHYSICAL_ANDROID_APK` names an APK; `SIMLOCK_PHYSICAL_ANDROID_NETWORK` beside it names an address `adb devices -l` lists in state `device` with no `usb:` field, for the network case. Run `scripts/slow-e2e.sh --physical e2e/slow-android-physical.test.ts` |
| agent-device with a physical phone | the agent-device through simlock checks above (the Android or iOS one), and the Physical Android checks with `SIMLOCK_PHYSICAL_ANDROID`, or the Physical iOS checks with `SIMLOCK_PHYSICAL_IOS`; for iOS also `SIMLOCK_E2E_IOS_TEAM_ID` and `SIMLOCK_E2E_IOS_BUNDLE_ID` (in `.slow-lane.env`); set `SIMLOCK_E2E_IOS_PROVISIONING_PROFILE` and `SIMLOCK_E2E_IOS_SIGNING_IDENTITY` only for manual signing, which an Xcode-managed profile fails. Run `scripts/slow-e2e.sh --physical e2e/slow-agent-device-physical.test.ts` |
| Physical Android, a person at the phone | the Physical Android checks above, and `SIMLOCK_PHYSICAL_PERSON` is `1`. Run `scripts/slow-e2e.sh --physical-manual e2e/slow-android-physical-manual.test.ts` |
| Physical iOS, a person at the phone | the Physical iOS checks above, a passcode set on the phone (locking it then needs the passcode), and `SIMLOCK_PHYSICAL_PERSON` is `1`. Run `scripts/slow-e2e.sh --physical-manual e2e/slow-ios-physical-manual.test.ts` |

Two tags mark the phone lane. `physical` tests run unattended. `physical-manual`
tests prompt a person in the log and wait up to 150 s for each step. Only a
person running the lane by hand sets `SIMLOCK_PHYSICAL_PERSON`. The hardware
verifier never does, so the second machine check fails and it reports
`unavailable (needs a person)`.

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

## Codex

A Codex session works in this repository. [T3 delivery](../T3-MODEL-ROUTING.md)
can assign read-only specialist work to Codex. Its guarded native stages
run under the Claude delivery parent selected by dispatch.

- **Instructions.** Codex reads the root `AGENTS.md` and finds the skills
  through `.agents/skills`, a link to `.claude/skills`. It reads a skill's
  `name` and `description`; `model` and `effort` mean nothing to it.
- **Tool names.** The skills name Claude Code's tools. On Codex,
  `AskUserQuestion` is a question in the chat with the recommendation
  first; loading a skill is opening its `SKILL.md`; the `Agent` tool is
  `spawn_agent` with the agent's name in `agent_type` and
  `fork_turns: "none"`, and `wait_agent` waits for the agent.
- **Stage agents.** `.codex/agents/<name>.toml` is the Codex form of
  `.claude/agents/<name>.md`. `node .agents/scripts/codex-agents.mjs`
  writes them, and its header says what a Codex agent does not get; run
  it after a change to an agent file. A Codex agent runs on the model of
  the session that starts it.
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
  no stage agent's prompt there (the ledger tag, the `mode:` line) and
  adds no brief, protocol or rule text to one: the agent opens the file
  its definition names. And the review ledger, `instruction-reads.mjs`
  and `delivery-counters.mjs`, which find a run by its prompt's tag,
  count Claude Code's runs only; `node .agents/scripts/usage.mjs
  <rollout>` does print what a Codex session used. The `gh` shim and
  `ensure-pnpm.sh` are not started, because `session-env.sh` reaches the
  shell through Claude Code's environment file.
- **Not tried.** A whole delivery on Codex. Each piece above was measured
  alone, on Codex 0.177.1.

## Antigravity

An Antigravity session (the `agy` CLI, the IDE, a T3 Code thread) works
in this repository. Nothing routes work to one yet.

- **Instructions.** Antigravity reads the root `AGENTS.md` and finds the
  skills through `.agents/skills`. It reads a skill's `name` and
  `description`; `model` and `effort` mean nothing to it. It never reads
  a module's `AGENTS.md` on its own: the manual hook sends it, after a
  read with the file tool too.
- **Tool names.** The skills name Claude Code's tools. On Antigravity
  `Bash` is `run_command`, `Read` is `read_file`, `Write` and `Edit` are
  `write_file` and `edit_file`, `AskUserQuestion` is `ask_question`, and
  the `Agent` tool is `invoke_subagent`, whose agent always runs in the
  background and messages its parent. Loading a skill is opening its
  `SKILL.md`. A command has no timeout: one that outlasts its wait, 10 s
  at most, goes on in the background, and Antigravity tells the agent
  when it ends.
- **Stage agents.** `.agents/agents/<name>.md` is the Antigravity form
  of `.claude/agents/<name>.md`. `node .agents/scripts/agy-agents.mjs`
  writes them, and its header says which tools an Antigravity agent
  gets; run it after a change to an agent file. An Antigravity agent
  runs on the model of the session that starts it, and reports by
  `send_message` to the agent that started it.
- **Guards.** `.agents/hooks.json` runs `.agents/scripts/agy-hook.mjs`,
  whose header says which script runs on which event and how each answer
  is put in Antigravity's form: the refusal of an edit in a shared main
  checkout, the rules and skills of a path with its first edit, the
  module manuals, the tool guard and its repairs, the `gh` shim, put on
  PATH in each command that names `gh` or a kit script, the checks of a
  stage agent's prompt with its ledger tag, brief, protocol and rule
  text, the report guard when a stage agent stops, and the budget guard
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
- **Not on Antigravity.** `ensure-pnpm.sh` is not started. The review
  ledger, `instruction-reads.mjs` and `delivery-counters.mjs` read
  Claude Code's transcripts and count no Antigravity run;
  `node .agents/scripts/usage.mjs <log>` does print what an Antigravity
  session used, from the log of any of its conversations and without
  thinking tokens, which no log holds. The budget guard's hard limit
  blocks and kills nothing. No model there is Opus, so a strict area
  routes no code review (the tool guard's header). The `spec-reviewer`
  has no search tool. A main session that runs `deliver` gets the module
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
  the file; a helper registers no hook when it loads
  (`src/unit-lane.test.ts`).

## Review measurement

Every prompt a delivery stage or review lens is started with begins with
this line, `-` for a key that does not apply yet:

```
ledger: pr=<M> issue=<N> stage=<build|audit|fix|hardware-fix|review|hardware> round=<1|2|fix-check> role=<implementer|reviewer|spec|code|claims|hardware-verifier> lens=<behaviour|tests|both>
```

`node .agents/scripts/review-metrics.mjs --pr <M> --issue <N> [--findings
<file>]` reads the runs so tagged from Claude Code's transcripts on this
machine and prints their models, seconds, tokens and cost, and with
`--findings` the outcome and class counts; [REVIEW.md](../REVIEW.md) says
what goes in the findings file and where the result is posted. With
`--findings` it also checks the findings file and writes a class that
starts with a rule and its number back as that rule plus `detail`; the
script's header says what it refuses. Runs tagged `stage=replay` (a frozen snapshot reviewed
again by `review-replay.sh`) are left out unless `--replay` is given.
`node .agents/scripts/delivery-metrics.mjs [--end <iso>] [--days 14] [--prs <n,n>] [--json]`
prints cost, time and autonomy per merged PR, the orchestrator included; its header lists every
option. Run it weekly: it keeps the sleep record the wall times need.
`node .agents/scripts/deliver-step.mjs` writes this line on every stage prompt it prints.
