---
name: release-e2e
description: Before a release, run the scenario briefs in e2e/release/ on the packed tarball in an isolated home, one agent per brief, and report pass or fail per scenario; each bug found becomes a bug:new issue naming the lowest lane that catches it. Use when the user says "release e2e" or "run the release scenarios".
---

Arguments: $ARGUMENTS (brief names to run; none: all, in file order)

Real devices on this Mac: run only when the maintainer asked for it, or
as the weekly routine (`docs/internal/agent-rules/toolchain.md`,
"Routines"), which runs the briefs on `main` so a feature meets a real
device the week it merges, not on release day.

## 0. Hold

Run `node scripts/release.mjs hold` before anything else. It prints a line
and exits 1 while a release is held for #2854 (automatic updates on
`main`, the check of who built a release not yet). Started for a release:
stop and report the line. As the weekly routine: report the line and go
on, since it releases nothing. Nothing printed: go on.

## 1. Machine

Run `scripts/slow-e2e.sh host` first. Refusal means unavailable, never an
automatic fallback to the daily driver. Use the spare for routine scenarios.
Only on an explicit cross-host request, see [two hosts](two-hosts.md).

Check `df -h ~` for 25 GiB free. If `scripts/slow-e2e.sh status`
shows a running reservation, report busy. This is only an early check.
Build and check the briefs before taking the machine.

## 2. Build

Create `RUN` with `mktemp -d` outside the checkout, then `mkdir "$RUN/reports"`.
Prefer the Release build's package artifact for the requested revision.
Extract into `$RUN`, verify `shasum -a 256 -c SHA256SUMS.txt` there, and
select the CLI by its manifest name, never by a wildcard matching both
packages. Otherwise use `pnpm build` and `pnpm pack --config.ignore-scripts=true
--pack-destination "$RUN"`, and label it locally packed. Record the source
commit, version and archive hashes with the run. Repeat affected checks if
the archive changes. Install the selected archive from outside the checkout
with `npm install --prefix "$RUN/cli" <archive>`. `PREVIOUS` is the version
to upgrade from (`npm view simlock version` before publication).

## 3. Stale briefs

```bash
grep -ho '`[a-zA-Z0-9_/.-]*\.test\.tsx\?`' e2e/release/*.md | tr -d '`' | sort -u | while read f; do test -f "$f" || echo "stale test: $f"; done
grep -ho '`[a-z-]*/[a-z-]*\.mdx`' e2e/release/*.md | tr -d '`' | sort -u | while read f; do test -f "website/src/content/docs/docs/$f" || echo "stale page: $f"; done
grep -ho '\$SL \(--gateway \)\?[a-z]\+' e2e/release/*.md | awk '{print $NF}' | sort -u | while read v; do grep -q "^## simlock $v\b" website/src/content/docs/docs/reference/cli.mdx || echo "stale command: $v"; done
```

Any line printed: fix the brief in a `chore/` PR first. Do not run a stale brief.

## 4. Reserve the machine and re-check fixed bugs

Before any device work, including re-checks, run
`scripts/slow-e2e.sh reserve release "$RUN" > "$RUN/owner"` and check its
exit status. This acquires the machine and runs the tool and worker checks
under the reservation. Exit 75 means busy, 69 means unfit. On any failure
stop here. Keep this single reservation through all briefs and teardown.

Run `scripts/slow-e2e.sh heartbeat "$(cat "$RUN/owner")"` before each
handoff. Renew at least hourly. On renewal failure stop device work
immediately, report the lost reservation and leave the new owner's
machine alone. Never copy the token into a report. On every exit after
acquiring, including failed briefs, follow the cleanup below.

A fix is proved where its bug was seen. Every bug an earlier run filed names its step (`Scenario:`, step 6). Those closed in the last 14 days:

```bash
gh issue list --state closed --limit 1000 --search "closed:>$(date -v-14d +%F)" --json number,title,body --jq '.[] | select((.body // "") | test("scenario: *e2e/release/|release scenario"; "i"))'
```

For each, before its brief runs: start an agent as step 5 does, its last line `Re-check #<n>: run the commands of that issue's body and say whether the output it reports is gone. Report to $RUN/reports/recheck-<n>.md.` Still wrong, wrong in a new way, or advice that cannot be followed: a new bug (step 6) whose first line is `Follow-up to #<n>`.

## 5. Run

One brief at a time, in file order, but `17-nuke.md` after every other, as it removes the homes and the CLI: one Mac, one worker. For each, start a standard worker using `.agents/skills/deliver/references/launch.md`, its prompt the block below with the values filled in, then `Run e2e/release/<file>. Report to $RUN/reports/<file>.`
Wait for its report. Next brief only when the report's Left running matches what the brief leaves.

```text
RUN=<RUN>  SL=$RUN/cli/node_modules/.bin/simlock  WORKER=~/.simlock-rc  GATEWAY=~/.simlock-rc-gw  WORK=$RUN/work/<brief>  PREVIOUS=<version>
Set these at the start of every shell call. Before device work in each call run `scripts/slow-e2e.sh heartbeat "$(cat "$RUN/owner")" || exit 75` from the checkout. Split long work to renew at least hourly. On loss stop immediately and report BLOCKED. Only the parent releases. Call $SL by full path; set SIMLOCK_HOME=$WORKER (or $GATEWAY for --gateway work).
PATH starts with ~/.cache/simlock-slow-lane/agent-device-<@agent-device/proxy in package.json>/node_modules/.bin for every daemon start.
Worker config: http.port 4721, drivers.android.adbServerPort 5039. Gateway: http.port 4720. Run npm only from /tmp.
Restart is `$SL daemon stop && $SL daemon start`; then `$SL status` must say running.
The docs under website/src/content/docs/docs/ are the expected behaviour: the product unlike them is a FAIL. Any INTERNAL code is a FAIL.
Never touch another Simlock home, a device this run did not make, DeviceHub, Simulator.app or the adb on port 5037. Never `simctl shutdown all` or `erase all` outside $SL. At most 2 devices at once.
Do not edit the repo, file issues or push. No trailing `&`: use `cmd > log 2>&1 & echo $! > pidfile`.
A step fails: retry once, take the daemon.log lines, record FAIL, go on. Leave no lease, request or process of yours; restore every key you set.
Report, 40 lines at most: first line `# <brief without .md>: PASS` (or FAIL or BLOCKED); one line per Must see: met or not met, with evidence; Bugs: command, output, log lines; Not bugs: your own slips; Left running.
```

**Cleanup before reporting.** Wait for the last child to finish. Renew
once more, then stop only the daemons started for this run with the
packed CLI and their own homes if the final brief did not already do so.
Report any leftovers. Run `scripts/slow-e2e.sh release "$(cat "$RUN/owner")"`
even on an early return. Never force release or stop another run.

## 6. Bugs

For each bug a report shows that no open issue already has, file one:

```bash
gh issue create --label bug:new --title "<what is wrong>" --body "<command, output, log lines; every variant that showed it, one line each>
Scenario: e2e/release/<file> step <n>
Seen on: <device | tool output | fakes> (<which device, tool or run>)
Lowest lane: <unit | fast e2e | recorded fixture | slow>: <why nothing cheaper shows it>

*Written by an agent.*"
```

`Seen on:` starts with one of its three words, those exactly: the merge gate reads them to ask the fix for a hardware test or a recording (testing rule 9). `device`: it took the real simulator, emulator, phone or container engine; `tool output`: it shows in what an outside tool printed; `fakes`: the built CLI and daemon show it with no device. The lowest lane is the first row of testing rule 7's table that can show the bug; it says where the regression test goes, not that the fix needs no real run. When the fix merges, add its test to that brief's `Fast tests` line.

## 7. Report

For a complete run compare `node .agents/scripts/journey-results.mjs release e2e/release "$RUN/reports" <commit>`.
Brief numbers are stable behaviour IDs. Explain losses and missing proof.
Only after reconciliation, on explicit acceptance, repeat with `--accept`.
Never advance the baseline for a subset or a different host configuration.

A table: brief, PASS, FAIL or BLOCKED, the first Must see line not met, the issues filed. Then one line per re-check: `#<n>: fixed` or `#<n>: follow-up #<m>`. Then `$RUN`. Last line: `Release e2e: <p> pass, <f> fail, <b> blocked`.
