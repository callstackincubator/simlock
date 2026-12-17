---
name: survey-open-work
description: Answer what work is open and what may start now — what waits on the maintainer, which issues an agent may pick up, which tasks of a feature are runnable or held and why, what needs a spec session first, and what is blocked on what — read from the labels and the delivery scripts, changing no issue. Use when the user asks "what is open", "which issues can we deliver now", "what can run in parallel", "is this ready or does it need a spec session", "what is blocked", "which issues can be closed", "what should we tackle next" or "is there anything agents can pick up without me", and before running `deliver` on work nobody named.
---

# Survey the open work

An issue's label alone says whether an agent may act on it
(`docs/internal/agent-rules/delivery.md`, "Kinds and labels"), and three
scripts read the labels, the claims and the Depends on lines so nobody
judges readiness from a title or a comment thread. Run them and report
what they print. A survey changes nothing: it sets no label, assigns
nobody and starts no delivery unless the maintainer then asks.

Rules cited are in `docs/internal/agent-rules/delivery.md`.

## 1. Start with the inbox

`node .agents/scripts/inbox.mjs` lists every open issue and pull request
that waits on a person, each with the one action it needs. Its header
names each section; the ones a survey is usually asked about:

| Section     | Holds                                                                               |
| ----------- | ----------------------------------------------------------------------------------- |
| `decide`    | A one-click decision: a triage report to read, a blocker to clear.                  |
| `prs`       | A pull request to review, merge by hand or run on hardware.                         |
| `sort`      | An issue with no state label, which no automation sees.                             |
| `session`   | Work that starts in a session: a request to sort, an unfinished spec, a draft task. |
| `stalled`   | Claimed work whose run died: nothing moved for hours. `deliver` on it resumes.      |
| `run`       | Work an agent may start now, what the maintainer labelled `queued` first.           |
| `untriaged` | A new bug with no triage report. This one waits on an agent.                        |

`--save` records the list for the next run to compare with; a survey
leaves it out. `--digest` adds what merged with no person, what is held
and why, the decisions delivery took, and whether `main` is red.

## 2. Read a label as its state

Every issue carries exactly one `<kind>:<state>` label; one with none or
two is invalid and is corrected before anything else happens to it. The
table under "Kinds and labels" gives each label's meaning, and
"Transitions per kind" who moves it. What follows from them:

- An agent acts only on a new bug (to triage it, and to fix it when the
  fast track passes it), a ready bug, a ready task, a ready refactor and
  a request labelled `fast-track` (rule 1). Nothing else is work.
- A feature still in spec and a draft task need a spec session first:
  the `spec-session` skill. A request is sorted first (the `route-work`
  skill): a small change needs none (rule 19).
- A planned feature is never picked up itself: delivering it means
  delivering its ready tasks in their Depends on order.
- A blocked issue waits on the maintainer. Its newest `## Handoff` comment
  names what it is blocked on (rule 2); `upstream` on it means the blocker
  is in a dependency, linked from its `## Waiting on upstream` comment.
- The body is the spec. Never judge readiness from the comment thread.

## 3. Ask which tasks of a feature can run

`node .agents/scripts/runnable.mjs <feature>` prints the Depends on facts
of the feature's open sub-issues, the longest chain, one `waiting` line
with its reason per open task it leaves out, and last the `runnable:`
line. A task on that line is open, ready, unassigned, and nothing under
its Depends on is still in the way; the script's header gives the exact
test.

Tasks on one `runnable:` line do not wait on each other. How many of them
a delivery builds at once is in `.agents/skills/deliver/feature.md`; the
number of deliveries at once has its own limit (step 4), and the slow lane
runs one at a time on the machine (rule 16).

## 4. Ask whether one may start now

- `node .agents/scripts/runnable.mjs --start <n>`: prints `run`, or
  `held:` with the reason. It covers a planned feature, a ready task
  outside a feature, a ready refactor and a ready bug, and counts the
  deliveries already running against the limit its header gives.
- `node .agents/scripts/runnable.mjs --bug <n>`: the same answer for an
  unattended run on one bug, new or ready.
- `node .agents/scripts/runnable.mjs --next`: the lowest number that may
  start, or why none may.

An assignee is a claim (rule 2): never propose work on an assigned issue.
The script treats a claim nothing has touched for long enough as quiet;
its header says how long and what counts.

`node .agents/scripts/paused.mjs` prints nothing while unattended work is
allowed, and the reason when the maintainer has paused it. Paused: say so
first; nothing claims or merges until it is lifted.

## 5. What can be closed

The issue-state workflow closes a feature when its last sub-issue closes,
and a request when its feature completes (`docs/internal/DELIVERY.md`,
"Automated and manual"). An open feature whose sub-issues are all closed
is therefore worth a look, not a routine close: check its
`## Completion conditions` against what merged, and report the one that
does not hold. Closing and reopening stay with the maintainer.

## 6. Report

One line per item: its number, its label, what it waits on, and the one
action that moves it (`deliver`, a spec session, a triage, a decision by
the maintainer). Lead with what can start now. Keep it short and plain
(rule 12), and put script output in a code block instead of retelling it.

Name what you did not read: an issue judged from its label alone, a
feature whose `runnable.mjs` run failed, a script that could not reach
GitHub.

Do not set a ready label, clear a blocker or assign anyone on your own
reading. Only the maintainer, automation the maintainer configured, or
the spec session that saw a task's spec check pass moves an issue to a
state an agent may act on (rule 1). When the maintainer then says to
start something, that is the `deliver` skill.
