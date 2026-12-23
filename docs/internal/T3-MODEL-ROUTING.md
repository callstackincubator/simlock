# Model routing for delivery in T3 Code

**Implemented for new T3 deliveries, 17 December 2026.** The
[operator instructions](../../.agents/skills/deliver/t3.md) cover launch,
handoff and recovery. [Delivery](DELIVERY.md) and the [review protocol](../../.agents/skills/review/REVIEW.md)
govern local work. No comparison on real features has established
a quality or cost improvement yet.

## 1. Architecture

[Dispatch](../../.agents/skills/dispatch/SKILL.md) picks a machine and
launches one orchestrator under the selected profile. The parent invokes the tools. The
[planner](../../.agents/scripts/deliver-step.mjs) owns progression, retries
and the [assignments](../../.agents/scripts/assignment.mjs). The [quality checks](../../.agents/scripts/delivery-quality.mjs)
select extra work. The [router](../../.agents/scripts/model-router.mjs)
chooses the model and checks the result.

For a feature, an advanced-tier owner maps the approved tasks to milestones,
dependencies and integrated journeys. The parent checks this against
the runnable graph and sends the plan to the builders.
They use existing issue branches and the [stack procedure](../../.agents/skills/deliver/feature.md).
The final integration worker receives the same plan and checks the combined head
after sync. Continuity comes from the saved plan. T3 children receive
only their task. This keeps one owner per feature without paying for
a manager on each small bug or introducing another level of writers.

## 2. Policy and provider availability

[The policy](../../.agents/model-routing.json) gives each tier a family:
models in order of preference, with an effort. A profile names the
providers it may use; a model can name the efforts it runs at, and takes
the nearest. Verification prefers another provider than implementation
when the profile has one. The router takes the first family member the
profile allows and the catalog offers, at launch. The journal pins that
model for the attempt. A refusal after launch stops that route. A
provider outside the profile is never chosen unless the maintainer
approves it in the local file below; the refusal says how.

Dispatch checks the target machine before launch. The router checks
the child provider, cross-provider support, constraints, named model
and effort. It prefers a capable inherited instance and otherwise needs
one unambiguous match. Catalog presence gives no quota guarantee.

A machine switches provider without a commit in
`.agents/model-routing.local.json`, which git ignores. It is read from
the worktree, else from the clone's main checkout, so every worktree
shares it. Its keys are in the header of the
[resolver](../../.agents/scripts/model-policy.mjs):

```json
{ "profile": "antigravity", "prefer": ["pi"], "exclude": ["hydrogen"], "approve": ["codex"] }
```

For account-specific T3 routing use local names with the actual instance
IDs from that host. For example, on a machine with these two IDs:

```json
{
  "profile": "gpt",
  "routes": {
    "gpt": { "profile": "openai", "instance": "codex_2", "fallback": "oss" },
    "oss": { "profile": "claude", "instance": "claude-oss" }
  }
}
```

Set up the same route names in each clone with its own IDs. When dispatching
remotely use the target's mapping via `SIMLOCK_MODEL_LOCAL` for planning.
A pinned route refuses another inherited account or an unavailable instance.
A quota fallback is a single explicit move following
[recovery](../../.agents/skills/deliver/t3.md#recovery-and-accounting).
For a desk session pass its choice with each start. Use `--route` for one
delivery. Leave the machine default alone for both overrides.

Choose a profile before starting the parent. For example, tell dispatch
"Deliver this issue with the `openai` profile." For new launches `--route`
takes priority over `SIMLOCK_MODEL_PROFILE`, then the local file's
`profile`, then the policy default (`balanced`). An existing thread's
model is already set. Pass the profile name in the launch message;
another host may have a different default.
Resume with the saved profile unless the maintainer names another:
`--route` on any later step moves the remaining stages, and each journaled
attempt keeps the profile it ran under. Review lenses inherit their
coordinator's profile from the journal.

| Profile | Providers |
| --- | --- |
| `openai` (`codex` alias) | Codex |
| `copilot` | GitHub Copilot through OpenCode |
| `antigravity` (`gemini` alias) | Antigravity and Pi; the families put Pi Apex first for economy and advanced work |
| `claude` | Claude Code |
| `mixed` | Claude Code and Codex, advanced work on Codex only |
| `balanced` | Claude Code and Codex, each tier in its family's order |

The [T3 capture hook](../../.agents/scripts/t3-capture.mjs) saves raw catalogs
and bound results under the issuing clone's private journal. It binds
only a matching assignment. The host still owns delegation and completion
wakes. The planner refuses an implementer's incomplete checklist before it
reads GitHub and asks the worker that wrote it for one correction. After a
second refusal follow [recovery](../../.agents/skills/deliver/t3.md#recovery-and-accounting).

Use `model-router.mjs parent <caps> --route <profile>` for a thread's
`modelSelection`. `--role dispatch` selects the scheduled worker. For a
helper use `model-router.mjs target <caps> --role <tier> --route <profile>`;
the target must also support delegation. The [resolver](../../.agents/scripts/model-policy.mjs)
checks each provider's actual model ID and effort option. The roles map
economy to discovery, standard to implementation, advanced to planning
and consequential review, orchestrator to the parent and verification to
independent acceptance. Review uses [risk routing](../../.agents/skills/review/REVIEW.md#routing),
separate checkouts and pinned inputs. Device work uses the same profile on
the eligible spare. No profile grants hardware access.

The canonical skill tree is `.agents/skills/`. `.claude/skills` is a
compatibility link. [Harness adapters](../../.agents/skills/deliver/references/launch.md)
describe inherited models and missing capabilities outside T3.

## 3. Evidence before review

The [flow selection](../../.agents/skills/deliver/t3.md#select-the-flow-once)
is saved independently of the model profile. Missing flow on an older run
means full. New standalone bugs and tasks default to journey. Use full
for consequential or uncertain work. The planner checks the actual diff
for protected paths and changes spanning source components. It confines
documentation repairs to pages and regression tests. An explicit editorial
scope needs author evidence and a pages-only diff to skip the verifier.
Shadow is opt-in and compares one combined verifier (the profile's acceptance
model) against the full path. Its journal is private; reconcile misses after
the independent checks. Journey runs use the builder's observation and
self-audit followed by that verifier. It can send affected claims directly
to the writer, return a reproducer or escalate to full checks. The gate reads
the verified head, base, branch and receipt, and still needs the final
feature integration. A hardware obligation expands the journey to full.

For full checks, after audit and before independent review, a fresh
agent tries the promised user journey and recovery without reading the
diff or the builder's narrative. That same agent then finds affected
claims, including unchanged references, and checks them against observed
behaviour. It supplies all replacement copy together or a reproducer
for broken behaviour. Unrelated drift stays a note. Pending legacy
checks can finish under their original contract.

On the same base, a change confined to Markdown, comments or tests
can reuse behavioural observations. A fresh verifier checks the delta,
including affected claims and changed tests. Missing evidence, changes
to production or a new base require full probes. Every approval still
pins the current head. Later reviewers use the patch from the last
reviewed commit. A changed base requires full coverage. Required device
checks run again. The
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
interface. New routed runs journal builders, audits, fixes and coordinators
as well as specialists. A general worker gets no parent conversation. The
role is assignment data. The parent forwards each request once. Writers
use the issue branch's existing worktree; review uses detached checkouts.
Specialists get isolated worktrees. Scope in a prompt is an instruction,
not a sandbox. Device work remains on the spare. Only the parent can
authorize publication or merge.

The worker echoes the attempt ID before its report. Each review lens has
its own bound task. The coordinator lists completed receipts for the checks
it claims. The router checks the parent attempt, pinned commits, distinct
tasks and required coverage. The guard checks the findings file. Old sessions
retain their original report transport.
Local assignments and gates use revision-bound reports on routed runs.
One issue lock serializes updates. Pending work resumes by ID. A requested
repair survives interruption until the matching report arrives.

A build, fix or audit continues the thread of the last one of its kind when
the parent, profile, model and kit commit are the same and the worker did not
report `context: exhausted`. It is still an attempt of its own, with its own
ID, task and usage. `previousWorker` in `model-router.mjs` holds the rule.

The private journal saves intent before launch, binds one task ID and
records terminal results. Acceptance requires a matching attempt, stage,
issue, PR, branch, candidate, prior state, reported model and effort,
successful completion, no outstanding requests or children, and the
stage's evidence. An explicit execution mismatch always fails. When Antigravity reports `executedModel` as
`<model>-<thought_level>`, both model and effort must match the requested target. When OpenCode
omits `executedModel`, the requested target must still match and the journal
counts the execution model as unconfirmed. Recover a lost reply before retrying. An interrupted
status update can reuse the same result. Live attempts stay on the original clone. A device handoff sends
only the pinned verification work to the designated spare and returns the
original report to that clone. Silence never transfers ownership.

### Planned machine handover

Mark the host draining in picker inputs before reserving it. Reconcile all
workers, unpushed changes and queued writes. For a stopped standalone PR
with a clean pushed branch, save the exact Status section privately and run
`node .agents/scripts/delivery-checkpoint.mjs export <status> <head> <base>`
with full commit IDs. Protect stdout like the journal. Send it only over a
trusted private channel. Never import data from issue comments or PR text.
The checksum detects corruption only. Keep the original journal.

After explicit writer release, verify the live Status, head and base on the
destination. Run `node .agents/scripts/delivery-checkpoint.mjs import <status> <head> <base> --released`
with the private export on stdin. Resume the parked delivery from current
origin/main. Missing evidence, conflicts, inaccessible owners and live tasks
wait for reconciliation. Feature stacks and device handoffs stay with their
original owner.

## 5. Measurement and rollout

Use `node .agents/scripts/model-router.mjs metrics <issue>` for T3 attempts.
Routed PRs use `review-metrics.mjs --routed --pr <pr> --issue <issue>` to
report journal entries without requiring a local provider transcript. The
journal measures elapsed time from preparation through result processing,
including scheduling and handoff time. T3 task status supplies task identity,
not token totals or billing. The [journal](../../.agents/scripts/journal.mjs)
includes rejected, retired and failed attempts, nested lenses and device
handoffs. It measures assigned workers, not the parent's conversation or
unrelated standalone helpers. A complete worker subtotal is not a bill
for the whole feature. Parallel worker seconds overlap.

Claude and Codex stop hooks and the OpenCode v2 idle adapter can attach
usage on the issuing clone. If a hook was unavailable, use
`node .agents/scripts/model-router.mjs usage <id> <file>` on a completed
attempt with the exact child transcript, or a provider receipt like:

```json
{
  "attemptId": "<printed attempt UUID>", "taskId": "<bound T3 task>",
  "providerInstanceId": "<instance>", "model": "<model ID>", "source": "invoice",
  "tokens": {"input": 100, "output": 20, "reasoning": 10, "cacheRead": 50, "cacheWrite": 0},
  "costUsd": 0.15, "estimatedUsd": 0.30, "units": {"credits": 1}
}
```

Use only measurements supplied by the provider. Omit unavailable fields.
Input excludes cache; output includes reasoning. `costUsd` is billed USD;
estimates and provider units stay separate. A receipt can supply billing
without replacing metered tokens. Retrying the same attachment is safe.
[Weighted tokens](../../.agents/scripts/usage.mjs) are a budget proxy.
Missing coverage keeps the corresponding total unknown. Check coverage
before comparing profiles. The weekly report's USD columns are estimates;
`billedUsd` is separate. Legacy transcripts are a fallback for unjournaled
PRs. Never add the two sources together.

Before each new issue worker the journal checks `SIMLOCK_BUDGET_ATTEMPTS`
(64), `SIMLOCK_BUDGET_HOURS` (10 cumulative completed worker hours),
`SIMLOCK_BUDGET_TOKENS` (120M weighted) and `SIMLOCK_BUDGET_USD` (off).
Zero disables a limit. Token and USD limits apply to known consumption;
they cannot cap an in-flight request or unreported spending. The attempt
limit works without telemetry. A refusal leaves existing replies recoverable.
Only the maintainer changes limits. Use the same settings on each host.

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
model choice fixed while comparing flows, then vary models separately. Require
equivalent protection and a measured saving before widening the default
to another class. Return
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
audit: stale 0  replaced 0  donewhen 2/2  probed 2  covered 0/0
hardware: none
run: pass  ci: unchecked
```

Start without a report. Pass the build with `--report`, then use `--pr 9`
on subsequent steps. Repeat that file, pass the audit, then repeat the
original build path again. The old revision started another audit. The current CLI rejects the late file and leaves round-one review due.
