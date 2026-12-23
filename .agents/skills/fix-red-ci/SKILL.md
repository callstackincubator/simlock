---
name: fix-red-ci
description: Deal with a CI run that failed, on a pull request or on `main` — sort each failure into flaky, inherited from the base, reached by the change or unknown, then rerun, sync, fix or file it, without running the checks CI runs. Use when a PR's checks are red, when `main` is red, when a job fails on a test the change did not touch, when a failure shows only on Windows, or when the user says "CI is failing", "why is main red", "fix the build", "rerun CI", "is this a flake" or "investigate the failed run".
---

# Fix a red CI run

A red check has four possible owners: a known flake, the base branch, the
change, or nobody yet. Guessing which costs a fix run on a failure the
change did not cause, or a rerun on one it did. A script reads the runs
and sorts them; act on its answer. The commands CI runs are "Checks agents
never run" in `docs/internal/agent-rules/toolchain.md`: never run them to
see the failure again.

A slow-lane failure is not a CI failure: CI does not run that lane. Its
failures are sorted by `scripts/slow-e2e.sh triage` (the `run-slow-lane`
skill).

## 1. Sort the failures

- A pull request: `node .agents/scripts/ci-triage.mjs <pr>`.
- A branch's own pushes (a red `main`):
  `node .agents/scripts/ci-triage.mjs --branch main`. It first prints the
  range of commits pushed since the workflow's last green run: the commit
  that broke it is in that range, and need not be the one whose run failed.

One line per failed test, `<class> <test>`. A failed job whose log names
no test (lint, typecheck, format) prints as `<class> job <name>` with the
lines of its log that name a file or an error, so the log is not fetched
by hand. The script's header defines each class and each line it prints.

Exit 3 and a first line `stale:` mean the newest finished run is for an
older commit than the head: the lines describe that commit, and the
`stale:` line says whether the head's own checks are pending or missing.

`node .agents/scripts/ci-failures.mjs <pr>` prints only the failed tests,
unsorted, when that is all you need.

## 2. Act on each class

| Class     | What it means                                                          | Do                                                                                                                     |
| --------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `flaky`   | An open `flaky-test` issue names the test's file.                      | Rerun the job. Link the issue in the PR (testing rule 5). Change nothing.                                              |
| `base`    | The same test failed in the newest finished run on the PR's base.      | Bring the branch up to date: `.agents/scripts/stack-sync.sh <top pr>`, then let CI run again. It is not this PR's fix. |
| `reach`   | The test file, or a source file in its directory, is in the PR's diff. | Fix it: step 3.                                                                                                        |
| `unknown` | None of the above.                                                     | Rerun the failed jobs once. A second failure gets a fix: step 3.                                                       |

The script ends with one `rerun <run id>` line per run whose failures are
all `flaky` or `unknown`: `gh run rerun <run id> --failed`.

On a delivery branch `.agents/scripts/deliver-step.mjs` reads this script
and does those reruns itself; a `reach` failure, and an `unknown` one still
red at its next step, go to a fix run.

## 3. Fix a failure the change reaches

1. Run the failing test here, by its file, with the command its row of
   "Tests agents run" gives (the `write-tests` skill has the table).
2. It fails here: fix the code, not the test, unless the test is wrong.
   Never skip, disable or quarantine a test to get to green (testing
   rule 5).
3. It passes here and fails in CI: it is not diagnosed yet. "It passed
   when I re-ran it" is a guess. Follow "A flaky or failing test you did
   not touch" in the `write-tests` skill: the base commit decides whose it
   is.
4. Most flakes are written, not found (testing rule 5): an assertion on a
   deadline, a duration or a throughput without a fake clock passes on an
   idle machine and fails on a loaded runner. A bound on real time belongs
   in a `*.timing.test.ts` file or the slow lane. So do a sleep before an
   assertion, a port picked and bound later, and a fake clock stepped a
   fixed number of turns at a time: the rule names what to write instead.
5. A failure only a `Unit tests (Windows)` job shows is reproduced by
   rerunning that job on the base commit's CI run, not on this machine:
   `gh run rerun <run> --job <job>` (`toolchain.md`, "Checks agents never
   run", the CI bullet).
6. A job with no test: read the lines the triage printed. Fallow's
   findings show as annotations on the PR; a finding in a file the branch
   did not change means `main` is red: stop and report it instead of
   fixing it here.

## 4. A red `main`

`.agents/scripts/red-main.mjs` acts on every failed push run of `main`: a
rerun on the run's first try; on a later try, a `bug:new` issue titled
`main is red: <test>` for a test that failed in both tries outside a
`flaky-test` issue, naming the last green commit and every commit pushed
since. Its header lists each case, the revert it may ask for, and when it
does nothing.

- See what it would do, changing nothing:
  `node .agents/scripts/red-main.mjs --dry-run`.
- Look for the issue it filed before opening another: the same breakage is
  never filed twice.
- The fix for that issue is a bug like any other: it is triaged and
  delivered from its label (delivery rule 1), not patched on `main`.

## 5. A flake nobody has recorded

A failure that reproduced on a base commit and has no issue gets a
`bug:new` issue with the `flaky-test` label, naming the test by file and
title (testing rule 5). Closing the issue ends the exemption.

`node .agents/scripts/ci-flake.mjs` prints how often CI fails on `main`,
which tests do it, and the `flaky-test` issues it would open; `--file`
opens them. Its header says which failures count and how many issues may
be open at once.

## 6. Report

Say, per failure: its class, what you did (rerun, sync, fix, issue), and
the run id or the issue number. A rerun that passed is not a diagnosis:
name the `flaky-test` issue, or say that none exists yet.
