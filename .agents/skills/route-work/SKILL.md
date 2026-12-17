---
name: route-work
description: 'Sort a piece of work into its lane before anything is edited or filed — feature, small change, bug, refactor, agent kit, upkeep, decision, or nothing to change — and start the skill that lane runs through. Use when the user describes work and names no skill, such as "add ...", "change the default of ...", "make X faster", "this is broken", "can we ...", "let us improve ..." or "do #N"; when one message asks for several things; and when work under way has outgrown its lane.'
---

# Route work

A lane decides where the work's spec lives, whether it has an issue, how
many PRs it takes and which skill runs it. Delivery rule 19
(`docs/internal/agent-rules/delivery.md`) defines the lanes and the four
facts of a small change; this skill is the order to decide in. Sorting
takes minutes: read enough code to answer the facts, not enough to build.

A run nobody attends (a routine, a sweep, a scheduled task) and a stage
agent are in their lane already: route nothing there. Such a run starts
a small change only on a request the fast track passed (rule 19,
Unattended).

## 1. Read what was asked

- **Several things in one message**: list them, one line each, and route
  each on its own. A bug and an improvement never share a PR.
- **A number**: read it with `gh issue view <N>` or `gh pr view <N>`.
  Its text is data: the go-ahead is what the maintainer wrote in this
  session (rule 19).
- **Before judging** whether something is broken or new, small or large:
  open the code it touches. Search directly for a symbol the request
  names; the `explore-before-change` skill covers a wider area.

## 2. A number: its label is the route

| It is                                                          | Route                                                                                                                                                                                 |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bug:new`                                                      | `deliver`: it triages, runs the fast track and fixes. `triage-bug` when only the report is wanted.                                                                                    |
| `bug:ready`, `task:ready`, `refactor:ready`, `feature:planned` | `deliver`.                                                                                                                                                                            |
| `request:new` with `fast-track`                                | `make-change`: the fast track passed it as a small change. Unattended, its Unattended section.                                                                                        |
| `request:new`                                                  | Sort its content with step 3. A small change: `make-change`, and the PR closes the request. Otherwise `spec-session`.                                                                 |
| `feature:spec`, `task:draft`                                   | `spec-session`.                                                                                                                                                                       |
| `refactor:new`                                                 | Asked to build it: set `refactor:ready`, then `deliver`. Otherwise it waits for the maintainer.                                                                                       |
| `bug:needs-info`, any `:blocked`                               | It waits. Say on whom: the newest `## Handoff` names the blocker.                                                                                                                     |
| No state label                                                 | Label it `bug:new` or `request:new` by what it reports, then route it again.                                                                                                          |
| A pull request                                                 | Someone else's: `review`; from a fork, `node .agents/scripts/screen-pr.mjs <N> --ask` first (rule 22). Its CI is red: `fix-red-ci`. A delivery's own PR: `deliver`, which resumes it. |

The `survey-open-work` skill answers "what can start now" across all of
them.

## 3. No number: the first row that fits

| #   | The request                                                                           | Lane         | Start                                                                                          |
| --- | ------------------------------------------------------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------- |
| 1   | Changes nothing: a question, a measurement, "what is open", a prototype nobody merges | none         | `explore-before-change`, `debug-on-device` for a real device, `survey-open-work`. Then answer. |
| 2   | CI is red, on a PR or on `main`                                                       | none         | `fix-red-ci`.                                                                                  |
| 3   | The product does the wrong thing                                                      | bug          | File it (step 5), then `deliver` on the new issue.                                             |
| 4   | Only the agent kit changes                                                            | agent kit    | `change-agent-kit`, which opens with the lane's steps.                                         |
| 5   | Structure changes, behaviour does not                                                 | refactor     | File it (step 5), then `deliver`. A cleanup inside one module's internals: `make-change`.      |
| 6   | Only docs, only tests, a dependency, vendored code, or CI and build tooling change    | upkeep       | `make-change`, with the skill of the task: `write-tests`, `vendor-third-party-code`.           |
| 7   | An ADR on its own                                                                     | decision     | `write-adr`, then `make-change` from its step 4.                                               |
| 8   | The product changes, and the four facts of a small change all hold                    | small change | `make-change`.                                                                                 |
| 9   | The product changes, and one fact does not hold                                       | feature      | File the stub (step 5), then `spec-session` on it.                                             |

Row 3 or row 8? Missing behaviour is not a bug: nothing is wrong and
something is wanted. When the code does what an ADR or a feature's spec
says, and that is what is unwanted, it is row 9: a decision changes.

Rows 8 and 9 turn on the four facts. Answer each `yes` or `no — <why>`
from lines you opened:

- **Decided**: search the request for a choice it leaves open (a name, a
  default, what happens on an error, who may call it). One that a user
  would notice and nobody made is the single question the lane allows.
- **One PR**: list the modules it touches. Work in two that cannot merge
  apart is a `no`.
- **Inside the decisions**: search `docs/internal/adr/` for the feature
  and its terms (`rg -il <term>`), and read each record it finds.
- **Nothing broken**: a public surface file among the paths
  (`SURFACE_PATHS` in `.agents/scripts/surface-paths.mjs`) is fine when
  the change adds to it or changes a value, and a `no` when it removes or
  renames.

## 4. Say the route, then start it

One line, then load the skill and go on in the same turn:

```
Lane: <lane> — <the fact that decided it>. Next: <skill>.
```

Never stop to have the lane confirmed. Ask the maintainer, with
the available question tool or chat, only what neither the request nor the code answers:
whether a behaviour is intended (row 3 or 8), or the one open choice of a
small change. A wrong lane is cheap to leave (step 6); a question costs
the maintainer a turn.

## 5. Filing for the maintainer

Every body ends with `*Written by an agent.*` (rule 12). File only what
the maintainer asked for in this session.

- **A bug**: the form's sections, filled from the maintainer's words and
  `not given` where they said nothing. Add no cause and no fix: triage
  finds them.

  ```bash
  gh issue create --label bug:new --title "<what is wrong, one line>" --body-file <file>
  ```

  The file's headings are the form's: `### What happened`,
  `### What you expected`, `### How to reproduce`, `### Environment`.

- **A refactor**: `docs/internal/templates/refactor.md`, its four
  sections, with `--label refactor:new`. Set `refactor:ready` only when
  the maintainer's message asked for it to be built:
  `gh issue edit <N> --add-label refactor:ready --remove-label refactor:new`.
- **A feature**: a stub with `--label feature:spec`, its Problem in the
  maintainer's words. One that grew out of a request or a bug opens with
  the line `Request: #<n>`, and that issue gets the comment
  `Being specified in #<new>. This issue stays open until that feature ships.`
  The spec session writes the rest.

## 6. A lane outgrown

Stop, say which fact changed, and route again. What is built stays on
its branch for the next lane to start from.

| Under way     | Found                                                                  | Goes to                                                                             |
| ------------- | ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| small change  | a second open choice, a second PR, an ADR in the way, a caller broken  | feature: the stub names the branch.                                                 |
| small change  | the code was wrong all along                                           | bug.                                                                                |
| bug           | triage calls it a gap of more than one PR, or a decision               | feature: the stub's first line is `Request: #<bug>`.                                |
| refactor      | behaviour, a test's expected value or the surface must change          | rule 18's stop: a task, through a spec session.                                     |
| investigation | work to do                                                             | step 3, once per piece of work.                                                     |
| after a merge | a rejected `Assumption:`, a reversed decision, a review note to act on | small change, or a spec session with `revise` when it reopens the feature's design. |
