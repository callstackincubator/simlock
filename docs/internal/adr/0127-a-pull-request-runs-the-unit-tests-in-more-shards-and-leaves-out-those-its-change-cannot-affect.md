# 0127. A pull request runs the unit tests in more shards, and leaves out those its change cannot affect

- **Status:** Accepted
- **Date:** 2026-12-16
- **Issue:** none (a direct change, delivery rule 19)
- **Narrows:** [ADR 0087](0087-the-unit-tests-run-on-windows-in-ci-and-a-list-of-files-still-failing-there-only-shrinks.md)
  §1 (the Windows job runs every unit test file: it leaves out the iOS
  driver's own tests, §3 below) and [ADR
  0096](0096-the-windows-unit-tests-run-in-three-shards-and-only-when-a-change-can-differ-on-windows.md)
  §1 (three shards become five) and its consequence that the Linux unit
  job runs every unit test on every pull request (§2 below).

## Context

The merge gate (`.agents/scripts/merge-pr.sh`) waits for every check of
a pull request's head. Measured over 60 green pull request runs from 14
to 16 December 2026:

- A run took a median of 7.4 minutes, 10.9 at p90 and 18.1 at most. In
  58 of 60 the job that ended last was a Windows unit shard (5.8 minutes
  median) or the Linux unit job (5.1), which ran on one runner. Every
  other job ended within 3.5 minutes; installing takes seconds.
- Of the unit tests' 934 s of test time on Linux, 311 s (33%) are 61
  top-level `src/*.test.ts` files that run the repository's own scripts
  (`.agents/scripts/`, `scripts/`) against a fake `gh` in folders of their
  own. On Windows they are 1,095 s of 2,554 s (43%), and
  `src/merge-pr.test.ts` alone takes 233 s there.
- When four pull requests start CI together, a job waits up to 2
  minutes for a runner at p90, and 47 of 100 pull request runs in a week
  were cancelled by a newer push, each push restarting the wait.

Of 200 failed pull request runs from 30 November to 16 December, 112 failed on
Windows while the Linux unit job passed. Most were real Windows faults
in code that runs on Windows (`src/lease-files/folders.test.ts` 20 times,
`src/ports/windows-command.test.ts` 16), so a narrower path filter over
`src/` would lose them. About 40 were tests of the iOS driver written
with POSIX paths, for code a Windows host never starts:
`discoverDrivers` (`src/daemon/driver-discovery.ts`) starts the iOS
driver only on `darwin`.

## Decision

```mermaid
flowchart LR
  PR[pull request] --> C[Changes]
  C -->|kit=false| U["Unit tests (n/3)<br/>no kit group"]
  C -->|kit=true or push| UA["Unit tests (n/3)<br/>every file"]
  C --> W["Unit tests (Windows) (n/5)<br/>no ios-driver group"]
  U --> Q[Quality]
  UA --> Q
  W --> Q
```

### 1. The Linux unit tests run in three shards

The job is `Unit tests (n/3)`, a matrix of three that `Quality` needs.
The driver recording check runs in shard 1.

### 2. A pull request that changes only the product leaves out the kit group

`src/test-support/unit-skip.json` names groups of unit test files.
`SIMLOCK_UNIT_SKIP` names the groups a run leaves out, and
`vitest.unit.config.ts` applies it the same way on every host; unset,
every file runs.

The `kit` group holds the script tests whose result a product change
cannot change. A file is in it only when:

- it imports nothing but Node, vitest, packages and the helpers in
  `src/test-support/` that import no product code, and
- it passed in a checkout from which `src/`'s modules, `ui/`,
  `packages/`, `e2e/`, `vendor/`, `website/` and `docs/` were removed,
  except `docs/internal/agent-rules/`, `docs/internal/templates/`,
  `REVIEW.md` and `DELIVERY.md`, and
- no script it runs reads product code: the tests of `spec-lint.mjs`,
  which reads `src/bus/index.ts`, and of every script that imports it,
  stay out.

`Changes` answers `kit=false` on a pull request whose every file is under
`src/<module>/` (not `src/test-support/`), `ui/`, `packages/`, `e2e/`,
`vendor/`, `website/` or `docs/` (not the four that the scripts read). The
unit jobs then set `SIMLOCK_UNIT_SKIP=kit`. A push to `main` and a failed
`Changes` run the group. `src/unit-skip.repo.test.ts` holds the import
rule and that every listed file exists.

### 3. Windows runs five shards, and never the iOS driver's own tests

The Windows job is `Unit tests (Windows) (n/5)`. It always leaves out
the `ios-driver` group, every test under `src/drivers/ios/` except
those of the code every host loads: `definition.test.ts` (its config
keys) and `device-data.test.ts` (its device data table). The iOS
source-data owner is tested from `src/daemon/`, which runs. The kit
group is left out on Windows when it is on Linux.

### 4. The protocol bump and docs surface checks share the Static checks job

They are steps of `Static checks`, after typecheck, lint and format, and
run on a pull request only. A failed step does not stop the steps after
it. `Quality` needs the job, so each now fails `Quality`, where before
each was a check of its own that `Quality` did not need. Fallow stays a
job of its own: the ruleset on `main` requires a check named `Fallow`
(`docs/internal/DELIVERY.md`, "`main` and releases").

## Consequences

- A pull request that changes only the product runs about two thirds of
  the Linux unit tests' time and half of Windows' over more runners: a
  green run should take about 4 minutes, set by the e2e and console
  shards. A pull request that changes the agent kit still runs every
  unit test, and `src/merge-pr.test.ts` keeps one Windows shard near 4
  minutes.
- A new script test runs on every pull request until it is added to the
  `kit` group. A test of a script that starts to read product code
  leaves the group in the change that makes it read it.
- A fault in an iOS driver test that shows only on Windows no longer
  fails CI. One in iOS code a Windows host loads still does.
- `Docs surface` and `Protocol bump` are no longer check names. A failure
  in one shows as the `Static checks` step of that name.
- Each pull request asks for four more runners at once (two Linux, two
  Windows) and two fewer.

## Alternatives rejected

- **Run Windows only when a change touches Windows code.** The Windows
  failures above were mostly in code that names no platform; the job is
  there to catch code that forgot Windows.
- **Run Windows only after the merge.** Rejected in ADR 0096: a break
  would reach `main` before anyone saw it.
- **Pick the unit tests from the import graph (`vitest --changed`).** The
  script tests start their scripts as processes, which the graph does not
  see, and a changed helper reaches most of the suite.
- **Move the script tests to their own folder or name.** Some sixty files
  and every doc that names them would move; a list in one file decides
  the same and a test holds it.
