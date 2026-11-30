---
name: release-e2e
description: Before a release, run the scenario briefs in e2e/release/ on the packed tarball in an isolated home, one agent per brief, and report pass or fail per scenario; each bug found becomes a bug:new issue naming the lowest lane that catches it. Use when the user says "release e2e" or "run the release scenarios".
---

Arguments: $ARGUMENTS (brief names to run; none: all, in file order)

Real devices on this Mac: run only when the maintainer asked for it.

## 1. Machine

1. `scripts/slow-e2e.sh status` says idle or ended, else stop: busy.
2. `scripts/slow-e2e.sh check --fix` passes, else stop with its message.
3. `df -h ~` shows 25 GiB free or more, else stop.

## 2. Build

```bash
RUN=$(mktemp -d /tmp/simlock-release.XXXXXX)
pnpm build && pnpm pack --config.ignore-scripts=true --pack-destination "$RUN"
(cd /tmp && npm install --prefix "$RUN/cli" "$RUN"/simlock-*.tgz && npm view simlock version)
```

The last line is `PREVIOUS`, the release to upgrade from.

## 3. Stale briefs

```bash
grep -ho '`[a-zA-Z0-9_/.-]*\.test\.tsx\?`' e2e/release/*.md | tr -d '`' | sort -u | while read f; do test -f "$f" || echo "stale test: $f"; done
grep -ho '`[a-z-]*/[a-z-]*\.mdx`' e2e/release/*.md | tr -d '`' | sort -u | while read f; do test -f "website/src/content/docs/docs/$f" || echo "stale page: $f"; done
grep -ho '\$SL \(--gateway \)\?[a-z]\+' e2e/release/*.md | awk '{print $NF}' | sort -u | while read v; do grep -q "^## simlock $v\b" website/src/content/docs/docs/reference/cli.mdx || echo "stale command: $v"; done
```

Any line printed: fix the brief in a `chore/` PR first. Do not run a stale brief.

## 4. Run

One brief at a time, in file order: one Mac, one worker. For each, start an agent with the Agent tool, `model: "sonnet"`, `run_in_background: false`, its prompt the block below with the values filled in, then `Run e2e/release/<file>. Report to $RUN/reports/<file>.`
Wait for its report. Next brief only when the report's Left running matches what the brief leaves.

```text
RUN=<RUN>  SL=$RUN/cli/node_modules/.bin/simlock  WORKER=~/.simlock-rc  GATEWAY=~/.simlock-rc-gw  WORK=$RUN/work/<brief>  PREVIOUS=<version>
Set these at the start of every Bash call. Call $SL by full path; set SIMLOCK_HOME=$WORKER (or $GATEWAY for --gateway work).
PATH starts with ~/.cache/simlock-slow-lane/agent-device-<@agent-device/proxy in package.json>/node_modules/.bin for every daemon start.
Worker config: http.port 4721, drivers.android.adbServerPort 5039. Gateway: http.port 4720. Run npm only from /tmp.
Restart is `$SL daemon stop && $SL daemon start`; then `$SL status` must say running.
The docs under website/src/content/docs/docs/ are the expected behaviour: the product unlike them is a FAIL. Any INTERNAL code is a FAIL.
Never touch another Simlock home, a device this run did not make, DeviceHub, Simulator.app or the adb on port 5037. Never `simctl shutdown all` or `erase all` outside $SL. At most 2 devices at once.
Do not edit the repo, file issues or push. No trailing `&`: use `cmd > log 2>&1 & echo $! > pidfile`.
A step fails: retry once, take the daemon.log lines, record FAIL, go on. Leave no lease, request or process of yours; restore every key you set.
Report, 40 lines at most: `# <brief>: PASS | FAIL | BLOCKED`; one line per Must see: met or not met, with evidence; Bugs: command, output, log lines; Not bugs: your own slips; Left running.
```

## 5. Bugs

For each bug a report shows that no open issue already has, file one:

```bash
gh issue create --label bug:new --title "<what is wrong>" --body "<scenario and step, command, output, log lines>
Seen on: <device | tool output | fakes>
Lowest lane: <unit | fast e2e | recorded fixture | slow>: <why nothing cheaper shows it>

*Written by an agent.*"
```

The lowest lane is the first row of testing rule 7's table that can show the bug. When the fix merges, add its test to that brief's `Fast tests` line.

## 6. Report

A table: brief, PASS, FAIL or BLOCKED, the first Must see line not met, the issues filed. Then `$RUN`. Last line: `Release e2e: <p> pass, <f> fail, <b> blocked`.
