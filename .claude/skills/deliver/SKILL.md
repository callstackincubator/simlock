---
name: deliver
description: 'Deliver a ready task, a bug (new or ready), a ready refactor or planned feature end to end, unattended — claim, delegate triage, implement, review and hardware stages to background agents, and merge through the gate. Use when the user says "deliver #N", "ship #N" or "pick up the next ready issue".'
model: sonnet
effort: low
---

# Deliver

You are the orchestrator. Never write code, run tests or review a diff
yourself. Read issues, decide the next step, delegate it, and reason over
the report block that comes back. Rules: `docs/internal/agent-rules/delivery.md`
rules 1, 2, 3, 9, 14, 15, 16, 17 and 18.

**On T3 Code**, read [T3 delivery](t3.md) before the first stage. It
adds the routed steps to every command below and in the feature walk.
The native path below also serves deliveries already in flight and
sessions outside T3.

**Delegating.** `node .agents/scripts/deliver-step.mjs` decides every
stage; its header lists its answers and flags. Run it once to start an
issue, then after every stage report with `--report <the notification's
output-file>`, and after the gate with `--report <the gate's output
file>`. Act on what it prints, and on nothing else:

- `spawn:`: the Agent tool, in the background, `subagent_type` and
  `description` as printed, the lines under `prompt:` as the prompt,
  unchanged. Add no line, pass no model or `isolation`, never paste a
  brief: a hook adds it.
- `decide:`: check the recommendation when routed, then decide and tell (below); run it again with `--decision
  <the option taken>`.
- `finish:`: do its numbered lines in order (step 2, item 2); a `gate:`
  line or its last line starts the gate in the background.
- `park:`: park (step 5) with that reason. Resumed after the maintainer
  resolved it: `--restart`, with `--fix <line>` for a code change.
- `done:`: the PR merged.
- `note:`: run the command it names, if it names one.
- An error: do what it says, then run it again.

`--fix <line>` starts a fix run you need that no report asked for: a
Done when line nothing proves, a maintainer's answer, a sync conflict.
Never invoke the stage skills from here: a skill waits for an earlier run
of itself.

Every stage is a new agent; never send a finished agent its next stage
with SendMessage. SendMessage is only for a question to a running agent,
or for a report block that is missing.

You are woken when an agent finishes. Never poll, sleep or read an
agent's transcript while it runs. The helpers a stage agent starts report
to you too: when they have all reported and the stage agent has not, ask
it once for its report block.

**Progress.** Rename the session with
`mcp__ccd_session_mgmt__set_session_title` (`session_id: "self"`; load it
with ToolSearch first) when the run starts, whenever the task in flight
changes, and at the end. Tool missing or declined: carry on without it.

```
[Delivery #U, X/Z] <feature title>        one task in flight
[Delivery #U, X+Y/Z] <feature title>      two tasks in flight
[Delivery #N] <issue title>               a single task, bug or feature
[Delivery #U, done M/Z, P parked] <feature title>   end of run
```

`#U` is the feature, `Z` its number of tasks, `X` a task's position in the
dependency order (step 3), not a count of merged tasks.

Every time a stage starts or ends, print one status line and nothing else
around it, in the same turn as the tool call it belongs to, never in a turn
of its own:

```
HH:MM #<task> (X/Z) <stage> → <started | outcome in a few words>
```

Stages: `implement`, `implement fix`, `review r<n>`, `hardware`,
`gate`, `park`. Outcomes are facts from the report: `done, PR #380, 6/6
green`, `2 fixes`, `pass`, `merged`, `parked: <reason>`. Drop `(X/Z)` for a
single issue. The time is the `Local time` your last tool result ends with
(a hook adds it); never write a time you did not read there. When that
line says the computer slept, end the status line with `(slept <m> min)`.

Asked how it is going: answer from the PR's `### Status` and the status
lines so far; for a running slow lane, from the lane script's `status`
(`toolchain.md`). To look inside a running agent, ask it with
SendMessage.

**One issue, one session.** A run delivers one issue or one feature.
Asked for several unrelated issues, deliver the first and name the others
for sessions of their own: a second delivery here pays for the first one's
whole conversation at every turn.

**Never stop to ask.** Post PR bodies and comments directly, merge every
PR the gate accepts. Never ask with a dialog: it stops every task in
flight until someone answers. The argument `no-hardware` turns the slow
lane off for the run: pass `--no-hardware`.

**Decide, then tell.** A small spec gap is an `Assumption:` line (rule 3).
A bigger one (`spec needs` in a report, or behaviour a user would see that
nobody decided) does not stop the run either:

1. Take the conservative option: the one closest to what the code does
   today and the easiest to reverse. For a bug that is never the option
   that keeps what the report is about: between a message, a default or
   an answer staying "as today" and the reporter's command working or
   the printed text being true, take the second; when no option does
   that, park. First run `git log --oneline <the triage report's
   Commit>..origin/main -- <the files the question is about>`: a commit
   there means "today" is no longer what the report describes, so the
   fix run reads it before anything is decided (`--fix`).
2. Fold it into the issue body as rule 3 says (`issue-body.mjs <N>
   replace` or `set-section`), the line ending
   `(decided in delivery, pending the maintainer)`, with a Tests line that
   pins it.
3. Run `deliver-step.mjs` again with `--decision <the option taken>`.
4. Post one PR comment headed `## Decision taken`: the question, each
   option and what a user would see, the one taken and why, and what
   reverting it takes. Say the same in the session, in plain text.

The PR goes on as usual, to the gate or into its stack. An answer that picks another
option is a fix run while the PR is open, and a new `task:draft` issue under
the feature after it merged.

Park on your own only for a contradiction with a rule or an accepted ADR;
the script parks for everything else.

## 1. Take stock

```bash
git fetch -q origin && git diff --quiet HEAD origin/main -- .claude .agents
```

Exit 1: this checkout's agents and skills are behind `main`, and the
session loaded the old ones. Stop and tell the maintainer to run
`git pull --ff-only` and start a new session.

```bash
git status --porcelain -- .claude .agents docs/internal/agent-rules
```

Any output: the rules are being edited in this checkout, and every agent
of the run would read the unfinished edits. Stop and tell the maintainer to start the run from a
checkout nobody edits, such as `git worktree add ../simlock-delivery
origin/main`.

```bash
node .agents/scripts/worktree-gc.mjs --apply | tail -1
```

Run it in the background and go on at once: it removes the worktrees whose
work has merged, so the disk the slow lane needs stays free, and takes
about 15 s for each one. Its notification needs no action, whatever it
prints or exits with.

```bash
gh issue view <N> --json number,title,labels,assignees
```

Never read the issue's body here: the stage agents and `deliver-step.mjs`
read it themselves, and every line you read is sent again with each later
turn. Read an issue or a PR once in a run, and never to see a state
`deliver-step.mjs` already printed.

- `task:ready` whose Depends on allow (delivery rule 1), `bug:ready`,
  `refactor:ready`: one issue; go to step 2. Several bugs the maintainer
  asked for in one PR (coding rule 3): claim each, deliver the first, and
  pass `--also <the others>`.
- `feature:planned`: walk its open sub-issues (step 3).
- `bug:new`, unassigned: triage, then the fast track (delivery rules 8
  and 17). With no triage report on the thread, or a person's reply newer
  than the last one, start one `bug-triager` in the background with the
  issue number and wait for its report. Then, unless the run was started
  with `no-fast-track`:

  ```bash
  node .agents/scripts/fast-track.mjs <N>
  ```

  Exit 0: the script set `bug:ready`; go to step 2 in this same run. Exit
  1: print the report and the script's `held:` line, and stop; the bug
  waits for the maintainer. Never add `bug:ready` yourself, and never
  argue with a `no` line.

- Anything else, or assigned to someone else: stop and say why (rule 1).

When a Done when line of an issue in the run needs the slow lane, and the
run has no `no-hardware`: run the lane script's `check --fix` (`toolchain.md`)
once, now. What it prints as unfit does not stop the run: say it in one
line, so the machine can be fixed while the first build runs.

## 2. Deliver one issue

Claim it: `node .agents/scripts/claim.mjs <N>`; a refusal says why the
issue is not yours to take (rules 1 and 2): stop there. Then `node
.agents/scripts/deliver-step.mjs <N>`, with `--base <branch>` for a
stacked task (step 3), `--also <n,n>` for bundled bugs, `--no-hardware`
when the run has it. A PR that has no `State:` line in its `### Status`
yet: pass the last stage's report with `--report`, and read the latest
`## Handoff`; never build again or restart review at round 1.

The audit's `hardware:` line names the Done when lines for the slow lane;
when they need no slow-lane test, pass `--hardware none` once.

1. **Decide** what the reports leave to you:
   - `spec needs` in any report: decide, then tell (above).
   - Every body edit goes through `node .agents/scripts/issue-body.mjs
     <M> --pr set-section <heading> <file>` (`replace <old> <new>` for one
     line; `<N>` without `--pr` for an issue). Never rebuild a body by hand.
   - Out of scope lines may become separate issues only when verified as
     pre-existing and unrelated.
   - Keep every Notes and Rejected line of the reports, for item 2.
2. **Finish the PR body**, when it prints `finish:`. Walk every Done when
   line, read now from the PR body's checklist: a ticked checklist line that keeps the issue's words and adds `—
   <how it was checked>`; for the last open sub-issue of a feature, the
   parent's Completion conditions too (rule 9). A line nothing proves gets
   `--fix`. Keep `## Assumptions` as it is. Add to its `review-ledger.mjs`
   line `--notes <file>` (each `- spec|code|claims: <path:line claim>`),
   `--rejected <file>` (each `- spec|code|claims: <claim>
   [incorrect|intentional|nonblocking] — <reason>`) and `--skipped <roles>`
   for an ADR-only diff. Fix what it fails on, cut what it says is over
   budget. `Assessment: incomplete`: park.
3. **Notes: one comment.** If the reports carried Notes lines, post them
   once, after the last round, and remove `Notes so far:` from the PR body:

   ```markdown
   ## Review notes

   Not blocking, not verified. Each is one reviewer's claim.

   - spec|code|claims: <path:line what could be better>

   _Written by an agent._
   ```

   Notes never become issues on their own.

4. **The gate.** Run `finish:`'s last line in the background, without
   asking first; its `pending` and `re-running` lines need no action. A
   stacked PR joins its feature's stack (step 3) instead.

## 3. Walk a feature's tasks

Read `feature.md`, next to this file, before the first step on a
`feature:planned` issue and before the build of any stacked issue: the
stack, which tasks are runnable, two tasks at once, merging the stack. A
single issue that is not stacked never needs it.

## 4. End of the run

Post one comment on the feature (or the single issue):

```markdown
## Delivery run

Merged: #PR (#task), ...
Parked: #task — <reason, one line>, ...
Waiting: #task — on #dependency, ...
Decided: #task — <question> → <option taken>, ...
Asleep: <m> min

_Written by an agent._
```

`Asleep` is the session total the clock hook last gave; leave the line out
when it never said the computer slept.

## 5. Parking an issue

Push the branch, leave exactly one `## Handoff` comment (Done, Not done,
Findings, Blocked on; 150 words; rule 2), and release the claim:

```bash
gh issue comment <N> --body-file <file>
gh issue edit <N> --remove-assignee @me
```

A fast-track hold: Blocked on is the gate's `held:` line and "the maintainer
merges the PR, or removes the label the `held:` line names"; the PR stays ready.
Blocked on is not "nothing": move the issue to `<kind>:blocked`. A PR parked
as `needs-hardware` stays open and ready; the maintainer verifies it or
re-runs this skill on a machine that can run the slow lane.

## Your own report

```
Run: #N  Merged: <PRs or none>  Parked: <issues with reasons or none>  Waiting: <issues or none>
Next: <what the maintainer should do, or "nothing">
```
