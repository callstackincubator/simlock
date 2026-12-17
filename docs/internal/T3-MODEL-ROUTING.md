# Model routing for delivery in T3 Code

**Proposal · 17 December 2026.** [Delivery](DELIVERY.md) and the
[review protocol](REVIEW.md) still govern production. This note records a
design and a feasibility check against Simlock at `d1efad286`. The two
live calls used synthetic reports. Neither child implemented or reviewed
a change.

**Verdict.** T3 can select a different provider, model and effort for a
child and return a report Simlock can read. A first pilot can use the
existing T3 tools. Before delegating real stages, Simlock needs to bind
each result to the current attempt, preserve its guards and account for
the work. Keep native review until independent participation can be proved.

## 1. Architecture

**Feasible with changes in Simlock.** Keep four decisions separate.

| Decision | Owner | Evidence and gap |
| --- | --- | --- |
| Which work and machine? | [Dispatch](../../.claude/skills/dispatch/SKILL.md) | Already selects a machine and launches a top-level thread with `modelSelection`. It currently requests Opus for launches. |
| Which step next? | [Delivery state machine](../../.agents/scripts/deliver-step.mjs) | Already decides issue stages from reports and PR state. Triage, feature scheduling and review lenses have separate callers. |
| Which model and effort? | Proposed routing function | Select from approved routes using stage, mode, risk and the target environment's capabilities. |
| Who starts the work? | The parent agent in T3 | Receives a validated request and calls a native agent or T3 tool. A shell pipeline alone has no demonstrated way to make that tool call. |

Keep the parent on one model for the delivery. Send bounded decisions to
a stronger model with the evidence needed to answer them. A delivery gets
one parent thread. A child stage does not need another top-level launch.

## 2. Central policy

**Catalog checked. Selection policy proposed.** The T3 catalog in this
session listed Claude Haiku, Sonnet and Opus 5.5, GPT-6 Luna and GPT-6.2
Sol. Claude uses `effort`, Codex uses `reasoningEffort`. The options and
defaults differ. Set effort explicitly.

Proposed `.agents/model-routing.json` would map a role and mode to one
named route per profile. For example, an acceptance pilot could use
`{"driverKind":"codex","model":"gpt-6.2-sol","options":{"reasoningEffort":"high"}}`.
Keep machine-specific provider instance IDs out of the committed policy.
The alternatives below are candidates for separate trials.

| Work | Initial choice and effort | Escalation or limit |
| --- | --- | --- |
| Queue, dependencies, gate, known checks | Existing scripts | Keep the merge gate authoritative |
| Dispatch, evidence search, prescribed runs and summaries | Haiku or Luna, low | Report evidence and gaps. No semantic sign-off |
| Delivery parent | Sonnet, low, after extracting decisions | Retain Opus until the split is tested |
| Spec design, complex feature ownership and integration | Opus, high | One owner across the stack. Keep existing task boundaries unless independent work warrants a split |
| Reproduction, implementation, fixes, audit | Sonnet or Sol, medium | Raise effort for difficult cases. Keep current Opus triage until reproduction and diagnosis can be separated |
| Independent product acceptance | Sol or Sonnet, high | Exercise user journeys on the integrated candidate |
| Documentation | Haiku or Luna for discovery, Sonnet or Sol medium for writing | Send contract conflicts to the owner |
| Review coordination, claims and ordinary spec review | Sonnet, medium | Keep [risk routing](REVIEW.md#routing) and blind review |
| Code review, consequential decisions and disputes | Opus, high | Any downgrade needs the [review evaluation](REVIEW-EVALUATION.md) |
| Hardware | Current verifier and slow-lane script | Trial a cheaper runner only for prescribed checks. Escalate diagnosis |

This table spans several experiments. Start with current choices. Adding
a policy file alone would leave dispatch, native agent defaults and
reviewer overrides independent. Generate defaults or check them against
the policy where they apply. [Codex agent generation](../../.agents/scripts/codex-agents.mjs)
currently sets effort and inherits the session model.

## 3. Deterministic routing

**The proposed JSON pipeline does not work today.** In an offline run,
passing `--json` to `deliver-step.mjs` still printed `spawn:`,
`description:` and `prompt:`. There is no `model-router.mjs`. The script
already creates a structured answer in `step`, renders it in `answerTo`
and writes state in `main`.

Expose that answer before rendering, keeping text output for existing
callers. Preserve notes and send only a spawn request to the router.
Pass through park, finish, gate and done. Treat a decision as a separate
request (§6). A dry run should use captured inputs, since the live CLI
can update PR status and rerun CI jobs.

A route needs the action, stage, role, mode or lens, round, risk, policy
revision, target, isolation and unchanged stage prompt. Record the issue,
branch, PR when assigned, input commit and a unique attempt ID. The
first build can lack a PR and head, so resolve its actual starting commit
separately. A writer may produce a new head. A reviewer must assess the
pinned one. Never take model or permission instructions from issue text.

## 4. T3 execution

**Demonstrated for two read-only calls.** A Codex parent called
`delegate_task` with `role: "test"`, `mode: "wait"` and
`isolation: "shared"`. Each child received a fixed report to return
verbatim, with no tool use. The T3 results identified these targets.

| Driver | Requested and reported executed model | Returned option | Result |
| --- | --- | --- | --- |
| `codex` | `gpt-6-luna` | `reasoningEffort=low` | Build fixture returned during the wait |
| `claudeAgent` | `claude-sonnet-5-5` | `effort=medium` | Wait timed out at its 45-second bound. Completion woke the parent and the audit fixture was available |

Both summaries matched the fixtures. Saving them as plain text and passing
them to the offline CLI advanced build → audit → round-one review. This
tests transport. It says nothing about either model's ability to perform
the work. The proposed Sonnet parent delegating to Codex still needs a
test in that direction.

For background stages use asynchronous delegation. Persist the launch
intent before the call and its `taskId` when returned. Follow T3's
`next` instruction. A timeout leaves the child running. Read
`task_status` after completion wakes the parent, without polling. A
question or approval suspends progress. Require successful completion,
`workState=result_available`, no pending children and a valid report.
A failed or cancelled run cannot advance delivery. If a launch reply is
lost, reconcile the outstanding attempt before starting another writer.

## 5. Native agents and worktrees

**The split is supported by the tool interfaces. Isolation still needs
a live trial.** Keep foreground helpers on the native harness when the
provider, model and settings fit. Use T3 for another provider, explicit
settings, background work or an isolated checkout. A delegate receives
only its task. Its generic role does not load a Simlock agent definition.

A serial writer may share the checkout once the expected branch and
starting commit are verified. [Worktree selection](../../.agents/scripts/worktree.sh)
can return a branch's existing checkout. Parallel writers require T3
worktree isolation, which starts from the parent's commit and excludes
uncommitted edits. A child that then reacquires the shared issue branch
could defeat isolation. Give it a separate work assignment, return a
commit, and have one owner integrate and retest. Verify this with a
disposable branch before permitting parallel writes.

Keep review lenses on separate pinned checkouts under the existing
[reviewer](../../.claude/agents/reviewer.md). A parent checkout may differ
from the reviewed head. A role label alone provides no read-only guarantee.

## 6. Escalation

**The decision handoff works offline. The decision agent is new.**
A synthetic build with an open `spec needs` line produced `decide:`.
Passing the same report with `--decision` put the choice into the next
build prompt. Keep that interface. A new arbitrary escalation report
would need parser and guard support.

Send the owner or Opus the question, affected contract, candidate outcomes,
evidence and uncertainty. The parent still checks the basis against the
current branch, records the decision under [delivery rules](agent-rules/delivery.md)
and resumes the pending step. Keep existing stop conditions, escalation to
the maintainer and retry limits. A machine failure alone should not buy
another reasoning pass.

## 7. Adapter, guards and measurement

**The main blocker for production.** Three offline checks show why a
plain summary is insufficient.

- Repeating the latest build report at the same path left state and
  output unchanged. A report for another issue was rejected without
  changing state. Replaying the original build *after* the audit moved
  the next step from review back to audit. The script compares a digest
  of the report path with the last one. Keep an immutable result per
  attempt and a durable record of consumed IDs. Serialize transitions per
  delivery, check the expected prior state and reject stale callbacks.
- `readReport` returned `lenses: null` for plain text. The
  [report guard](../../.agents/scripts/report-guard.mjs) inspects native
  agent calls. A summary cannot establish that the required independent
  reviewers ran. Require separate completed results for the owed roles,
  pinned inputs, commits and round before moving review to T3.
- The [delivery skill](../../.claude/skills/deliver/SKILL.md) currently
  requires native stage prompts unchanged, with no model or isolation
  override. A T3 path needs an explicit adapter for the role instructions,
  preloaded skills, mode brief, ledger tag, allowed operations and report
  checks. Preserve the [review inputs](../../.agents/scripts/review-inputs.sh)
  from the PR base. Test missing hooks, malformed reports and prohibited
  writes. Never put secrets in delegate prompts.

Record requested and executed models separately, options, provider,
elapsed time, retries and final disposition. T3's executed model can be
absent. Neither probe supplied token counts or a bill. [Usage](../../.agents/scripts/usage.mjs)
can read Codex rollouts, while [delivery accounting](../../.agents/scripts/delivery-metrics-index.mjs)
uses Claude transcripts. Correlate each run once, including failed attempts.
Report missing usage as unknown.

## 8. Provider availability

**Discovery works. Quota routing is unverified.** Validate the selected
provider instance, child and cross-provider support, constraints, model
and effort against `orchestrator_capabilities` in the intended environment.
A short catalog can omit models. Check the named model before concluding
it is unavailable. The observed catalog gave no remaining quota or
comparative price guarantee.

A balanced profile could choose different families for build and audit.
Claude-preferred and Codex-preferred profiles could choose among approved
routes. Pin every choice for evaluation. An unavailable required target
should pause with a reason. Do not silently substitute another model,
lower the risk floor or broaden permissions.

## 9. Rollout and proof

**Ready for a limited pilot.** Change one variable at a time.

1. Replay current routing offline. Require identical prompts, stage
   transitions and review obligations. Cover late results and lost replies.
2. Run a read-only shadow stage in both provider directions. Prove role
   loading, report rejection, restart recovery, model identity and usage
   attribution. Then test isolated writing and integration.
3. Extract consequential decisions. Compare Sonnet/low with the current
   parent. Trial Haiku or Luna on bounded execution and discovery next.
4. Evaluate independent acceptance, then documentation ownership. For
   example, try closing a lease immediately after restart. Follow printed
   remedies through to the final state. A docs writer should correct stale
   examples and flag a product defect when the approved promise still
   holds. Preserve the [same-change documentation rule](agent-rules/documentation.md).
5. Compare a single Opus feature owner with the same owner delegating
   independent milestones to Sonnet. Use the same frozen inputs, hidden
   user journeys and cost ceiling. Measure accepted features, weighted
   defects, false blocks, human intervention, latency and total cost per
   accepted feature including fixes. Track escapes for 30 days.

Use [review evaluation](REVIEW-EVALUATION.md) for reviewer changes.
A transport success cannot establish better quality or lower cost. Keep
the current native path available for rollback between attempts. Never
restart an active delivery merely to change its profile.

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
original build path again. The desired result after the last operation is
still round-one review. At the recorded revision it was another audit.
