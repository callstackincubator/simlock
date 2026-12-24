# How work flows

The maintainer's guide to how work moves from a request or an issue to
`main`: what you do, what agents do, and where each step is defined. The binding rules are
in [agent-rules/delivery.md](agent-rules/delivery.md). Skills own the steps,
including each worker's procedure. The [assignment builder](../../.agents/scripts/assignment.mjs)
selects scope, model and references at launch. Scripts check assignments and reports.

## Which lane

Describe the work in a session and the `route-work` skill sorts it,
says the lane in one line and starts it. It asks you only what neither
your message nor the code answers. Delivery rule 19 defines the lanes.

| Lane             | When                                                                                         | Spec                      | Issue           | PRs      | Runs through                                         |
| ---------------- | -------------------------------------------------------------------------------------------- | ------------------------- | --------------- | -------- | ---------------------------------------------------- |
| Feature          | a decision is open, an ADR is needed, something public breaks, or it takes more than one PR  | a spec session            | feature + tasks | a stack  | `spec-session`, then `deliver`                       |
| Small change     | your request decides it, one PR, inside the ADRs, nothing a caller uses breaks               | your request, in the PR   | none            | one      | `make-change`                                        |
| Bug              | the product does the wrong thing                                                             | the triage report         | bug             | one      | `deliver`                                            |
| Refactor         | structure changes, behaviour does not                                                        | four sections             | refactor        | one      | `deliver`                                            |
| Agent kit        | skills, agents, briefs, hooks, rules, routines                                               | a plan in the session     | none            | one or more | `change-agent-kit`, then `make-change`            |
| Upkeep           | only docs, only tests, a dependency, vendored code, CI or build tooling                      | none                      | none            | one      | the task's skill, then `make-change`                 |
| Decision         | an ADR on its own                                                                            | the ADR                   | none            | one      | `write-adr`, then `make-change`                      |
| Nothing changes  | a question, a measurement, a prototype, a review of someone's PR                             | none                      | none            | none     | `explore-before-change`, `debug-on-device`, `review` |

Red CI goes to `fix-red-ci` whatever the lane. One message that asks for
several things is split and each part routed. Work that outgrows its
lane stops and is routed again: a small change that needs a decision
becomes a feature, and a bug whose fix would change an ADR or a
feature's spec becomes a feature that names the bug.

The four lanes with no issue are **direct work**: your message in the
session is the go-ahead, the session builds it, and it ends with the
blind review its diff's kind gets and the merge gate. An unattended run
starts only a small change the fast track passed.

## The model

GitHub Issues is the spec and the queue for the lanes that have an
issue. Every issue carries exactly one
`<kind>:<state>` label, and agents act only on `bug:new` (to triage it,
and to fix it when the fast track passes it), `bug:ready`, `task:ready`,
`refactor:ready` and a `request:new` the fast track marked a small
change. The body is the spec; a
comment changes nothing until a spec session folds it in. A reporter's
issue is never rewritten. After `ready`, state is read from GitHub itself
(assignee, linked PR, closed).
Issue `<n>` is built on branch `<kind>/<n>`.

| Label             | Meaning                                                  |
| ----------------- | -------------------------------------------------------- |
| `request:new`     | Inbox. Picked up only with `fast-track`.                 |
| `bug:new`         | An agent may triage it; the fast track may set it ready. |
| `bug:needs-info`  | Could not reproduce. Waiting on the reporter.            |
| `bug:ready`       | An agent may fix it.                                     |
| `bug:blocked`     | Waiting on the maintainer to clear a blocker.            |
| `feature:spec`    | Spec in progress, business and technical together.      |
| `feature:planned` | Split into tasks. Never picked up itself.                |
| `feature:blocked` | Waiting on the maintainer to clear a blocker.            |
| `task:draft`      | Scope written; technical spec or its spec check missing. |
| `task:ready`      | Spec checked; runs once its Depends on allow.            |
| `task:blocked`    | Waiting on the maintainer to clear a blocker.            |
| `refactor:new`    | A proposed refactor. Never picked up.                    |
| `refactor:ready`  | An agent may build it; it needs no spec.                 |
| `refactor:blocked` | Waiting on the maintainer to clear a blocker.           |

## A small change

1. Say what you want changed. `route-work` reads the code and answers
   four facts: your request decides it, one PR delivers it, it follows
   the accepted ADRs, and nothing a caller does today stops working.
   Adding a flag or a config key, or changing a default, breaks nothing.
2. All four hold: `make-change` tells you the Done when lines it will
   check, verifies the use case in the session, and opens a PR
   summarizing the change and how it was checked. It may ask you one
   question, once.
3. The PR gets the blind reviews its diff's kind gets and merges through
   the gate. No issue is opened; a request it settles is closed by the PR.
4. One fact fails, before or while building: it stops, says which, and
   takes the work to a spec session. What it built stays on the branch.

Upkeep, a lone ADR and agent kit work run the same way. Agent kit work
may take several PRs: the session says the plan first, one line per PR.

**Unattended.** The hourly spec brief sorts a `request:new` issue the
same way and writes the four facts in its comment. All `yes`, on a
request someone with write access filed: `fast-track.mjs` labels it
`fast-track` and the same run builds it, with no question to you. Its PR
is held as a fast-tracked bug's is. An outsider's request waits: add
`fast-track` to have it built, and you merge its PR. One `no`: the brief
asks its questions as before.

## A bug

A bug you describe in a session is filed as `bug:new` in your words, so
it is counted, and delivered in the same run.

1. A bug arrives as `bug:new`, and an agent may triage it from there.
2. `triage-bug` (or `deliver` on a `bug:new` issue) reproduces it as a
   failing test on `bug/<n>-repro` and posts one report comment (delivery
   rule 8). If it cannot reproduce, it moves the issue to `bug:needs-info`.
3. **Fast track** (delivery rule 17): the report ends with five yes/no
   facts. Two say the triage is sure (the fix was tried, there is one
   fix) and three say the fix has no serious consequence (one component,
   nothing public broken, no ADR or rule changed). All `yes`:
   `fast-track.mjs` sets `bug:ready` and `fast-track`. Under `deliver`
   the same run goes on to step 5; under `triage-bug` the hourly sweep
   takes it. `deliver #<n> no-fast-track` skips this.
4. Otherwise the label stays `bug:new` and you read the report. Agree: add
   `bug:ready`, which also accepts the shape the report proposes for a
   gap. Disagree: reply and run `triage-bug` again; the new report
   supersedes the old one. A bug whose cause is a decision becomes a
   feature that names it.
5. `deliver` builds the fix on `bug/<n>` from the repro branch, reviews it
   and merges it. The triage test becomes the regression test. The gate
   holds a fast-tracked fix only for a serious consequence: source
   changed in more than one component, the protocol version or an ADR
   touched, or a `## Decision taken`. Its size holds nothing. A held PR
   stays open and ready with the reason in its handoff. Merge it
   yourself, or remove `fast-track` from the issue, re-add `bug:ready`
   and run `deliver` again.

`gh issue list --label fast-track --state all` lists every bug and
request that took the fast track. What counts as a component is
`sourceComponents` in `.agents/scripts/surface-paths.mjs`, and the held paths are
the protocol version and the ADRs in `.agents/scripts/surface-paths.mjs`.

## A feature

1. Create a `feature:spec` issue, or take up a `request:new` one: the spec
   session creates the feature from it and links the two. The request
   closes when the feature ships. Asked in a session, `route-work` files
   the stub for you; a feature that grew out of a bug names it on its
   `Request:` line, and the bug closes with it.
2. The hourly spec brief posts round 1 on a `request:new` issue; answer
   it there. Then run `spec-session`: it asks, in rounds, the rest of the
   decisions that are expensive to reverse, change scope or change what a
   user sees, each with a recommended answer and an `Explain` option. It
   takes the small ones itself and lists them. It checks facts in source
   directly and can batch an independent search.
   Decisions that bind more than one task become ADRs.
3. New features use a [worked journey](../../.agents/skills/spec-session/journey.md).
   It shows today's result, the proposed behaviour and recovery. Migrations,
   protocol changes, consequential shared contracts and unresolved risks
   get one independent design check. Existing table specs retain their format.
4. You approve once from a short summary of decisions and planned tasks
   when a new ADR or finding needs your attention.
5. The session writes runnable tasks and checks dependencies, lint and
   overlaps. A checker looks at new unresolved cross-task risk or remaining
   overlap. Once settled it sets tasks `task:ready` and the feature
   `feature:planned`. Move a task back to `task:draft` to hold it.
6. Run `deliver <feature>`. It delivers the tasks in dependency order, two
   at a time, and merges the feature's PRs as one stack at the end.

A session can stop part way: what is settled is written, the rest goes
under Open questions, and the next session starts there.

## A refactor

A refactor moves or reshapes code and changes no behaviour, bugs
included (delivery rule 18). It needs no spec session.

1. Write a `refactor:new` issue from
   [templates/refactor.md](templates/refactor.md): Why, Target shape, Out
   of bounds, Done when. Set `refactor:ready` when you want it built.
   The weekly `refactor` routine also opens these, from a measured target
   only, and sets `refactor:ready` itself when rule 18's three conditions
   hold; its PRs carry `auto-refactor`.
2. `deliver #<n>` runs one `implementer` in `refactor` mode: pins first
   (`*.pin.test.ts`, passing on the base, until `pnpm mutate --touched-by`
   leaves no mutant alive), then the refactor, then the pins deleted.
3. The review runs the code and claims lenses, no spec lens. The gate runs
   `.agents/scripts/refactor-check.mjs`: tests unchanged, surface
   unchanged, pins passed, mutants killed. A PR that passes merges without
   you, whatever its size.

A refactor that finds it must change behaviour stops with a handoff and
asks for a task. `gh pr list --label auto-refactor --state merged` lists
what the routine landed.

## What `deliver` does, and when it stops

`deliver` writes no code. It hands each stage to a general worker with a
[generated assignment](../../.agents/skills/deliver/references/launch.md) and
reasons only over the report each returns. On T3 the builder is resumed for
the rest of a build and for fixes, and an auditor for the rest of its audit;
an audit never goes to the builder, and a review always starts fresh. The implementer works one user journey at a time.
A single integration test can prove several Tests lines. It runs existing
proof, extends the closest scenario or adds a failing example for a gap
before implementing the behaviour. A focused unit test earns its place
when it catches a distinct fault the journey would miss. Strict areas
also protect each path whose loss does harm ([testing rule 3](agent-rules/testing.md)).
Standalone T3 bugs and tasks default to [journey mode](../../.agents/skills/deliver/t3.md).
The builder self-audits. One fresh verifier checks the outcome and affected
claims. A diff of website documentation pages, or a spelling or formatting
correction on other documentation pages, can finish with author checks
alone. A factual correction to those other pages gets independent
verification even if the diff contains only documentation. The planner
holds a documentation repair that grows into production changes.
Consequential work gets full review. Explicit shadow trials retain the
full checks and measure a separate verifier. Hooks and CI run the wider checks
([toolchain.md](agent-rules/toolchain.md)).

What you will see:

- **`Assumption:` lines** in the PR body: small gaps the implementer closed
  the conservative way. Reject one by replying.
- **`## Decision taken` comments**: a choice a user would notice that
  nobody made. The run takes the conservative option, notes it in the
  issue body as pending you, and says how to reverse it. It does not stop
  to ask. Reverse one within a week; after that it stands (rule 21).
- **A parked issue with a `## Handoff` comment**: the run stops only for a
  contradiction with a rule or an accepted ADR, a blocking review finding
  whose fix did not hold or that is open after the last round, a review
  incomplete twice, a build stuck twice, a slow-lane check that could not
  run, or a gate refusal. A handoff that names a blocker moves the issue to
  `<kind>:blocked`.
- **One `## Delivery run` comment** at the end: merged, parked, waiting,
  decided.

What any change includes without its spec asking is listed once, in
[always-in-scope.md](agent-rules/always-in-scope.md).

## Review, hardware and merge

- **Review.** [REVIEW.md](../../.agents/skills/review/REVIEW.md) distinguishes editorial checks,
  the combined verifier and independent lenses. Notes go out as one
  comment after the last round.
- **Hardware.** A Done when line that needs a real device runs through
  `verify-hardware` and the slow lane, one lane per machine (delivery rule
  16). A PR whose lane could not run gets `needs-hardware` and waits for
  you.
- **Merge.** Agents merge only through `.agents/scripts/merge-pr.sh`
  (delivery rule 15). A feature's PRs form one GitHub stack, its ADR PRs at
  the bottom, and merge together, so `main` never holds half a feature.
  The stack is kept current by `.agents/scripts/stack-sync.sh`, which
  merges forward bottom to top and never rebases, so no human has to
  force-push. A bug merges on its own.
- The same reviews run on a person's PR when you ask; the agent posts the
  findings as a comment and pushes nothing.

## Automated and manual

`.github/workflows/issue-state.yml` makes the mechanical transitions:

- adding a state label removes the previous one;
- an emptied Journey or Technical spec sends a `task:ready` task back to `task:draft`;
- a reporter's reply moves `bug:needs-info` back to `bug:new`, and two
  silent weeks close it;
- a closed last sub-issue closes its feature as completed (reopen it if a
  completion condition does not hold), and a completed feature closes its
  request;
- a closed PR, or a claim silent for three days, releases the claim;
- a PR from `<kind>/<n>` must close `#<n>` and nothing else.

One transition stays manual, one click: `bug:new` → `bug:ready`, after
you read the triage report of a bug the fast track did not pass. Flipping a closed feature's
ADRs to _Accepted_ (delivery rule 10) is yours too, unless delivery did it.

## Your inbox

`node .agents/scripts/inbox.mjs` lists everything that waits on you, each
with the one action it needs: triage reports to read, blockers, PRs to
review or merge, issues with no state label, work that starts in a
session (a request to sort, a spec to finish), work an agent may start
(`deliver`, or `make-change` on a request labelled `fast-track`; label
one `queued` and the next Dispatch run starts it on a free machine), claimed
work whose run died (`stalled`: `start #<n>` restarts it),
and decisions delivery took that are still marked pending. `--save` records the list, and the next run marks
what is new.

You do not read it yourself. One T3 Code task uses it: **Dispatch**,
hourly on the one machine you gave the task, through the `dispatch`
skill. It labels unlabelled
reports, starts what is `queued`, then what `runnable.mjs --slots <free>` allows,
then untriaged bugs oldest first while capacity remains, each as a thread
on the least loaded machine (`pick-machine.mjs`) with a worktree of its
own from `origin/main`.

For device work, put `spare` alone in `~/.config/simlock/device-host` on
the spare Mac. Dispatch checks the local opt-in first and requests a fresh
read-only check on a linked candidate if needed. Unavailable hardware waits.

Then it brings you what only you decide (delivery rule 21), as **Asks**:
for each item that waits on you with none, an agent writes one on the
issue (`ask.mjs`, the `ask-owner` skill), and the post is the open Asks,
oldest first, at most five: what happened, one question, lettered options
with their effect and undo, a recommendation, what silence does. It posts
08-16 when an Ask is new, and at 08 with yesterday's merges, decisions
and red runs. Reply in the thread: `1A 2B` answers, `1 go` or `go` takes
the recommendation; `start #<n>`, `queue #<n>`, `list <section>`, `now`.
An answer is recorded on the issue as `## Answer` and starts the thread
that takes the work up. Setting up a machine and the task:
[toolchain.md](agent-rules/toolchain.md), "A machine that runs agents".

**A pull request from outside** (its branch is in a fork) runs on no
machine until you call its commit safe (delivery rule 22). The dispatch
run screens it through GitHub alone (`screen-pr.mjs`) and its Ask tells
you what it touches, what in it needs a careful read, and links the diff
at that commit. Answer A and that exact commit is copied to `adopt/<pr>`
here (`adopt-pr.mjs`); a thread reviews it, fixes what the review finds
on top of the author's commits and takes it to the merge gate. A push
after your answer is asked about again.

Invoke [chief-of-staff](../../.agents/skills/chief-of-staff/SKILL.md)
(or `desk`) to coordinate an attended session. Each completed turn triggers
a read of the final handoff and PR Status. A parked run can also finish
its turn. Only a confirmed merge counts as delivered.

For example, “Chief of staff, keep three deliveries running on this machine
from the ready backlog.” The chief fills available slots on invocation
and after completion notifications, reports changes with thread links and
brings decisions with options and a recommendation. T3 notifications are
best effort. Reopening the conversation and invoking the skill reconciles
missed outcomes. Only concurrent deliveries on each machine count toward its limit. There is no fleet-wide limit or quota on starts, shipped PRs or merges.

## Watching the pipeline

[T3 model routing](T3-MODEL-ROUTING.md) describes the delivery profiles,
milestone owner, acceptance and documentation checks. Include
`node .agents/scripts/model-router.mjs metrics <issue>` for journaled T3 workers. Do not count the same transcript twice. An unknown cost stays unknown.

`node .agents/scripts/delivery-stats.mjs` prints one row per week for the
last five: blocking findings per review raised and fixed, notes, PRs
needing a second round, median hours to merge, rounds and tokens,
handoffs. `--since <date>` lists PRs; `--calibration` prints the last four
weeks' rejected findings, to read when a review's confirmation rate drops. `delivery-counters.mjs --since
<date>` prints the per-PR counters the process review judges delivery
changes by (CI lines sent to fix runs, stack syncs, empty builds, fix runs
that changed nothing, tests per Tests line), and `instruction-reads.mjs`
how often each role opens each rule, brief and manual, loads each skill, and edits a skill's paths without it; `ci-flake.mjs`, CI flakes on `main`. `ask.mjs counts` says how the week's Asks went: how many, how many you answered as recommended, how long an answer took and how many you put off; the Monday post carries it. Change one thing in
the pipeline at a time and compare the rows before and after.

Weekly routines keep the suite, the reviews and the notes in shape:
`harden-tests`, `audit-tests`, `garden-comments`, `garden-notes` and
`refactor`
([toolchain.md](agent-rules/toolchain.md) "Routines"). `check-upstream`
reads every `upstream` issue's `## Waiting on upstream` links each week
and comments when they are fixed in a release; you move the issue back to
the label it came from.

## `main` and releases

`main` takes changes only through a PR whose Quality, Fallow and Console
checks passed. It is a GitHub ruleset that binds agents and you alike.

**Red main**, a T3 task on each failed push run of `main`, runs `red-main.mjs`: a rerun first, then a `bug:new` and, for one `fast-track` merge, a ready revert PR you merge.
`gh variable set AGENTS_PAUSED --body "<why>"` stops every claim, fast track and merge; `gh variable delete AGENTS_PAUSED` resumes.

A release is cut by hand from the Release workflow
(`.github/workflows/release.yml`): Actions → Release → Run workflow on
`main`, choosing `feature` (the next 0.X), `patch` (the next 0.X.Y) or
`auto` (`feature` when a commit since the last tag is a `feat` or a
breaking change, else `patch`). There is no semantic versioning. The run
checks that main's CI passed on the commit, builds both packages (`simlock`
and `@simlock/e2e`, one version) on macOS so the three iOS capture programs ship,
pushes the release commit (both `package.json` files, `CHANGELOG.md`), the
tag `v0.X.Y` and, after the tag, a `chore(release): record` commit that
records the release for the fleet window (ADR 0126; `plan` and the CI check
skip it), publishes the same tarballs to npm, `@simlock/e2e` first,
through trusted publishing with provenance (a re-run skips a package whose
version is already on npm), creates the GitHub release with both tarballs
attached, and deploys the website from the release commit.
The build installs both archives in a clean consumer and checks the CLI
version and provider. After publication a read-only job downloads both exact
versions, compares checksums and repeats the consumer exercise before the
GitHub release. Retry a failed verification job independently of publication.
Until #2854 adds `update.verify` to the settings page, a release of a commit
that has `update.auto` and not `update.verify` stops in `plan`, in the step
that runs `node scripts/release.mjs hold` (#2881; a dry run skips it, and
`release-e2e` runs it first). #2854's last task removes the hold.
`dry_run` stops after the build. The version and changelog arithmetic is
`node scripts/release.mjs`, tested in `src/release-script.test.ts`. Agents
cannot start the workflow (`gh workflow run` is denied in
`.claude/settings.json`).

The website deploys with every release and by hand (Actions → Website → Run
workflow, optionally from a commit or tag), and no longer on every push to
`main`, so the site describes the version on npm.

## Milestones and sprints

A GitHub milestone is one planned `feature` release, about four a month.
It is how you plan, and how the monthly sprint report reads what shipped.

- **Title**: the release tag it becomes, `v0.X.0`. A `patch` release has
  no milestone.
- **Due date**: the planned release day.
- **Description**: the first line is `Sprint: YYYY-MM`, the month whose
  sprint it reports in. Read the sprint from this line, never from the due
  date. The second line is `Planned release: YYYY-MM-DD`, which becomes
  `Released: YYYY-MM-DD` when the release is cut. Then close the milestone.
- **What goes in**: features only, never their tasks (a task is a
  sub-issue of its feature) and never bugs. Bugs are fixed as they come,
  and a report counts them by the date they closed.
- **A slip**: a feature that misses its release moves to the next open
  milestone. It never stays in a closed one.

You assign milestones. Agents read them and never set or change them.

## Where ADRs fit

A feature answers _what_ and _why_; a task answers _how_ for one PR; an ADR
answers _how_ only for a choice that binds more than one task or is
expensive to reverse. Its status follows the feature (delivery rule 10).
See [adr/README.md](adr/README.md).

## Moving the agent kit to another project

Copy skills with their references, routing policy, scripts, rules, templates,
issue-state workflow and labels. Adapt the `write-tests` commands,
`toolchain.md`, `always-in-scope.md`, domain rules and skills, rewrite
`worktree.sh` and `ensure-pnpm.sh` for its package manager, and change
`tool-guard.mjs`'s list of checks and `surface-paths.mjs`'s `SURFACE_PATHS`.

## Where things live

| What                      | Where                                                                    |
| ------------------------- | ------------------------------------------------------------------------ |
| Rules                     | [agent-rules/](agent-rules/)                                             |
| Spec templates            | [templates/](templates/)                                                 |
| Skills (what you run)     | `.agents/skills/`                                                        |
| Worker assignments | `.agents/scripts/assignment.mjs` and `.agents/model-routing.json`                                                        |
| Stage procedures and briefs | `references/` in the owning skill                                                        |
| Scripts and hooks         | `.agents/scripts/` (hooks wired in `.claude/settings.json`), `scripts/` |
| Labels and reporter forms | `.github/labels.json`, `.github/ISSUE_TEMPLATE/`                         |
| Issue automation          | `.github/workflows/issue-state.yml`                                      |
| Releases                  | `.github/workflows/release.yml`                                          |
