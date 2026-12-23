# Deliver: a feature's tasks and its stack

Step 3 of `SKILL.md`; steps 2, 4 and 5 there apply to every task.

**One stack per feature** (rule 15). The feature's PRs stay open and merge
together at the end, so `main` never holds part of a feature. Bottom to top:
the feature's open ADR PRs (branches `feature/<N>-adr*`, oldest first), then
each task's PR in the order its review passed.

Runnable: open, `task:ready`, unassigned, and every issue under its Depends
on closed or a task of this feature whose PR passed review (open, not a
draft). Read it from `node .agents/scripts/runnable.mjs <N>`: its last line lists the runnable tasks and its `chain` line ends `of <t> tasks`,
the title's `Z`; no workflow promotes tasks. Each `depends-outside
#<d>` line on an open issue is a `Waiting:` line of the run summary (step 4),
and a `B` line (a missing number, a cycle) parks the feature.

- Give every task claim `--feature <N>`. **On T3**, wait for the
  single advanced-tier plan before starting the other tasks. Reuse its attempt
  ID with `--feature <N> --plan <id>` on every later task. Check the
  milestone order against runnable and serialize shared writers. A plan
  cannot change the approved tasks or bypass a dependency. ADR-only PRs
  keep the native path.
- **Before the first build**: the feature's ADR branches fork from an old
  `main`, so run `.agents/scripts/stack-sync.sh <the top ADR PR>` to merge
  `main` forward into them, then `deliver-step.mjs <each open ADR PR>`: it
  starts round 1 while the first task builds. An ADR PR must be ready
  before the stack merges; its review never waits for the gate to refuse.
- A task's first `deliver-step.mjs` gets `--base <branch of the stack's top
  PR>`, or `--stacked` when the stack has no PR yet (it starts from `main`). As soon as the build reports
  its draft PR, `gh stack link <PR below> <M>` (PR numbers, bottom to top;
  none below yet: nothing to link): the stack is linked at build time, so
  every later sync sees the whole chain.
- Its review passed (`finish:`): `gh pr ready <M>`. When its branch
  did not start from the stack's top (another task joined meanwhile), run
  `.agents/scripts/stack-sync.sh <top PR>` yourself: it merges forward,
  bottom to top, in temporary worktrees, and never rebases. It stops on
  the first conflict (`conflict <branch> <parent> <files>`): `deliver-step.mjs
  <that PR> --fix "stack: merge origin/<parent>"`, follow it to its fix
  check, then run the sync again.
  PR body Status: `Gate: waiting for the stack`.
- Deliver up to two runnable tasks at once, each in its own worktree. Start
  a stage for one as soon as the other's agent is running; never wait on one
  task to move the other.
- Both at the hardware check: the second `hardware-verifier` waits for the
  lane's lock (rule 16).
- After marking the tip ready, follow the printed `--advance` command with
  the owner's capabilities file. It checks the ready tip and the live
  graph, claims the next available task and returns its first action
  using the same plan, profile and new base. Follow that action immediately
  in this thread. Run it once per freed slot within the agreed limits.
  If another task joined above this one, sync first and continue from
  the ready tip. On `stack`, check for unfinished or parked tasks before
  integration. Without a routed plan, run `runnable.mjs` after each ready PR.
- A task parks: keep delivering the tasks that do not depend on it. The
  stack stays open and nothing merges; the maintainer decides.

**Merging the stack.** When every task has joined the stack and nothing is
in flight: first the feature's ADRs. Each ADR under its Decisions is
_Accepted — not yet implemented_ (rule 10): `node
.agents/scripts/adr-flip.mjs <nnnn> ... --branch <the top PR's branch>`
flips them in one commit, checks it and pushes it; that commit gets no
fix-check. Exit 1: `deliver-step.mjs <top> --fix "adr: <nnnn> to
Accepted"`, then `adr-flip-check.mjs <commit>`. Then run
`.agents/scripts/stack-sync.sh <top>` once more (another feature may have
merged meanwhile), resolve a conflict as above. On T3, resume each routed
task whose head changed, bottom to top. On the top task pass
`--integrate` even if its head stayed still. Follow every resulting
stage to finish, including the owner's cross-task probes. Sync again
after a fix and repeat until the proofs cover the synced heads. Only
then run the gate on the top PR. `merge-pr.sh <top>` gates every PR in the stack and merges them all,
bottom to top. Red CI: `deliver-step.mjs <the lowest red PR> --report
<the gate's output file>`, then the same sync carries the fix up. The feature closes itself: the issue-state
workflow closes a `feature:planned` issue when its last sub-issue closes
(rule 9), so post the run summary (step 4) on it and leave it.

Stop when nothing is runnable and nothing is in flight.
