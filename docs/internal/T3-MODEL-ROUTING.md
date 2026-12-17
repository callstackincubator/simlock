# Model routing for delivery in T3 Code

**Implemented for new T3 deliveries, 17 December 2026.** The
[operator instructions](../../.claude/skills/deliver/t3.md) cover launch,
handoff and recovery. [Delivery](DELIVERY.md) and the [review protocol](../../.claude/skills/review/REVIEW.md)
still govern native work. No comparison on real features has established
a quality or cost improvement yet.

## 1. Architecture

[Dispatch](../../.claude/skills/dispatch/SKILL.md) picks a machine and
launches one Sonnet parent. The parent invokes the tools. The
[planner](../../.agents/scripts/deliver-step.mjs) owns progression, retries
and the native prompts. The [quality checks](../../.agents/scripts/delivery-quality.mjs)
select extra work. The [router](../../.agents/scripts/model-router.mjs)
chooses the model and checks the result.

For a feature, an Opus owner maps the approved tasks to milestones,
dependencies and integrated journeys. The parent checks this against
the runnable graph and sends the plan to the native Sonnet builders.
They use existing issue branches and the [stack procedure](../../.claude/skills/deliver/feature.md).
The final Opus run receives the same plan and checks the combined head
after sync. Continuity comes from the saved plan. T3 children receive
only their task. This keeps one owner per feature without paying for
a manager on each small bug or introducing another level of writers.

## 2. Policy and provider availability

[The policy](../../.agents/model-routing.json) pins model and effort.
Dispatch checks the target machine before launch. The router checks
the child provider, cross-provider support, constraints, named model
and effort. It prefers a capable inherited instance and otherwise needs
one unambiguous match. Catalog presence gives no quota guarantee.
A refusal stops that route. No automatic substitution.

| Work | Balanced | Claude | Codex |
| --- | --- | --- | --- |
| Dispatch task, set when scheduled | Haiku low | Same | Same |
| Parent | Sonnet low | Same | Same |
| Feature planning, disputed decisions and integration | Opus high | Same | Same |
| User journey | Sol high | Sonnet high | Sol high |
| Claim inventory | Luna low | Haiku low | Luna low |
| Docs and replacement copy | Sonnet medium | Sonnet medium | Sol medium |

Profiles apply to specialists. Native implementation and audit stay on
Sonnet medium, triage on Opus high and hardware on the existing verifier.
The router checks the native Claude defaults against policy. Review
retains [risk routing](../../.claude/skills/review/REVIEW.md#routing), its separate checkouts and
base-commit inputs. A Codex session inherits its model for native agents.
Use the dispatched Claude parent for routed delivery. Keep pre-existing
runs on their original path and select profiles between runs.

## 3. Evidence before review

The [flow selection](../../.claude/skills/deliver/t3.md#select-the-flow-once)
is saved independently of the model profile. Missing flow on an older run
means full. Shadow compares one combined verifier (the profile's acceptance
model) against the full path. Its journal is private; reconcile misses after
the independent checks. Journey runs use the builder's observation and
self-audit followed by that verifier. It can send affected claims directly
to the writer, return a reproducer or escalate to full checks. The gate reads
the verified head, base, branch and receipt, and still needs the final
feature integration. A hardware obligation expands the journey to full.

For full checks, after audit and before independent review, a fresh
agent tries the promised user journey and recovery without reading the
diff or the builder's narrative. Another inventories affected claims
including unchanged references. The writer compares them with observed
behaviour and the approved promise. For stale instructions the writer
supplies replacement copy. For broken behaviour it returns a reproducer.
The guarded implementer owns the commit in either case.

A push or stack sync invalidates approval of the old head. After the
specialists check the new commit, a reviewer checks the delta from the
last reviewed commit and any required device checks run again. The
planner preserves an outstanding review round and parks after two
unsuccessful quality repairs. Missing proof parks.
The owner advises on consequential choices. The parent verifies and
records the decision under [rule 3](agent-rules/delivery.md). The planner
clears the recommendation when it resumes work after a decision.
Real-device obligations remain with the slow lane. The merge gate
checks the recorded proof against each routed PR head and requires
integration on the feature merge target. Receipts in the PR are workflow
state. The gate reads them from the Status section, where the routing
profile identifies a routed run even if an edit drops its state line.

The scripts check which work finished and which commit it covered.
Agents judge whether the probes exercise the promise and the observations
support their conclusions. Use escaped defects to improve those probes.

## 4. Transport and recovery

`deliver-step.mjs --json` exposes the same action and notes as the text
interface. A routed native report requires the expected prior revision,
role and candidate, the report guard and a transcript for review. A
repeated latest file can resume. An older consumed path cannot rewind
the issue. A requested `--fix` stays in the status across resumes and
restarts until the fixer reports. An exclusive issue lock serializes
writers in one clone.

The parent passes a generated request to T3. Each specialist gets a
separate worktree and a read-only brief. The task names the exact git
object to inspect because the checkout starts at the parent's commit.
Worktree isolation protects the parent checkout. It cannot revoke tool
permissions or isolate external services. Never delegate publication,
device use or branch writes through this channel.

The private journal saves intent before launch, binds one task ID and
records terminal results. Acceptance requires a matching attempt, stage,
issue, PR, branch, candidate, prior state, reported model and effort,
successful completion, no outstanding requests or children, and the
stage's evidence. Recover a lost reply before retrying. An interrupted
status update can reuse the same result. A different machine lacks this
journal, so keep recovery on the original clone. A device handoff sends
only the pinned verification work to the designated spare and returns the
original report to that clone. Silence never transfers ownership.

## 5. Measurement and rollout

Use the router's `metrics` command with the [native counters](DELIVERY.md#watching-the-pipeline).
Attach a child transcript with `usage` when available. It must contain
the exact task. Weighted input-token equivalents use the same accounting
as [usage.mjs](../../.agents/scripts/usage.mjs). Missing rows keep the total
unknown. Keep cost unknown without actual billing data. Include rejected,
retired and failed attempts. Count each child once.

The [offline tests](../../src/model-router.test.ts) exercise the tools'
file interfaces. Before expanding routing, validate live worktree setup,
both provider directions, interruptions and usage attribution. Compare
against the native path on frozen specs with the same hidden journeys
and cost ceiling. Vary one factor at a time, starting with acceptance,
then documentation, then owner delegation. Track accepted features,
weighted defects, false blocks, human intervention, elapsed time, cost
per accepted feature including fixes, and escapes over 30 days.
Use [review evaluation](REVIEW-EVALUATION.md) before changing any lens.

Start with frozen warm-pool cleanup, a reference-only omission, an interrupted
delivery, a clean fix and a feature with an unchanged downstream caller.
Hide expected defects. Compare the combined verifier against the full checks
at the same revisions. Include time to first useful result, repair rounds,
hardware wait versus execution, and the full cost of rejected attempts. Hold
model choice fixed while comparing flows, then vary models separately. Only
promote a class after equivalent protection and a measured saving. Return
new work to full on a consequential miss; keep in-flight runs pinned.

### Testing use cases

Compare the previous build instructions with the [use-case approach](agent-rules/testing.md)
on the same tasks with routing held fixed. Include a multi-step command,
an error with recovery and a concurrency change. Before either run, choose
the user actions, expected later state and realistic faults to inject.
Run both suites against those faults and replay the same hidden journeys
on each implementation. Treat a missed regression, lost strict protection
or new journey failure as a failure of the trial.

Compare executed cases, repeated setup, elapsed time on the same runner
and later test fixes. The delivery counters count added test blocks.
A table or loop can still execute every redundant case. Report the
outcomes and costs together and never set a deletion quota.

## 6. Original feasibility probes

At `d1efad286` a Codex parent asked two read-only T3 children to echo
synthetic reports. Both used shared isolation and no tools.

| Requested and reported executed model | Effort | Result |
| --- | --- | --- |
| `gpt-6-luna` | low | Build fixture returned during the wait |
| `claude-sonnet-5-5` | medium | Audit fixture delivered after the wait timed out |

The probes proved transport in that direction only. They did not exercise
the production roles, isolated worktrees, code quality or billing.

## Reproducing the handoff check

The [delivery tests](../../src/deliver-step.test.ts) supply the shape of
the fixtures. Use the offline options in the
[script header](../../.agents/scripts/deliver-step.mjs), with temporary
files for `--status-file`, `--state-dir`, `--shas-file` and
`--triage-file`. The status file selects offline mode. Keep it on every
invocation. Use issue 7, branch `task/7`, a synthetic head of forty ones,
base ref `main` and triage `none`.

The two reports were separate plain-text files. The children were asked
only to echo their respective fixture without tools.

```text
issue: 7  branch: task/7  pr: 9  mode: build  head: 1111111
Assessment: complete
tests: 2/2  cycles: 2/2
run: pass  ci: unchecked
```

```text
issue: 7  branch: task/7  pr: 9  mode: audit  head: 1111111
Assessment: complete
tests: 2/2  cycles: 2/2
audit: stale 0  replaced 0  donewhen 2/2  probed 2/2  covered 0/0
hardware: none
run: pass  ci: unchecked
```

Start without a report. Pass the build with `--report`, then use `--pr 9`
on subsequent steps. Repeat that file, pass the audit, then repeat the
original build path again. The old revision started another audit. The current CLI rejects the late file and leaves round-one review due.
