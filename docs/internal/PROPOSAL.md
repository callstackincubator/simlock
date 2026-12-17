# Proposal: organize Simlock delivery around a working user journey

**Proposal for trial.** [PR #2646](https://github.com/callstackincubator/simlock/pull/2646)
at `e49a252d6` is the comparison point. Its roles, stage order, models,
templates and gates are all open to replacement. The changes below are
experiments to run before adopting new operating instructions.

**Give one owner responsibility for getting a user from a starting state to
a verified result.** Start with the shortest convincing example. Run it,
identify the first obstacle, fix it and try again. Bring in another agent
when they can answer a question the current evidence leaves open. Stop when
the requested outcome and its important failure paths have been demonstrated.

## What we learned

| Observation | Implication for the instructions |
| --- | --- |
| In [#2642](https://github.com/callstackincubator/simlock/pull/2642), review followed a failed cleanup into the acquisition planner. It needed a fix to prevent a superseded copy from being leased. | Test the next consumer after failure. Keep independent review for ownership and state transitions. |
| [#2670](https://github.com/callstackincubator/simlock/pull/2670) restored 21 configuration keys missing from the reference. An existing completeness test exposed the omission. | Run the matching contract check when either side changes, including prose-only edits. Reserve human or model judgment for meaning and usability. |
| [The routing test change](https://github.com/callstackincubator/simlock/commit/7f479bd84) replaced isolated refusals with one interrupted task that eventually completed. | A test that continues after a refusal can reveal lost state that separate fresh starts miss. Count what the test distinguishes. |
| The [live T3 probes](T3-MODEL-ROUTING.md#6-original-feasibility-probes) included a reply after a wait timed out. They exercised report transport, not a complete delivery. | Reconcile a timeout before retrying. Treat cost and quality gains as hypotheses until measured on real work. |

These examples suggest experiments; they do not establish how often a stage
helps. Borrow [Software Factory's delivery loop](https://github.com/mrousavy/software-factory/blob/c885bf8b283fe7809cfd60df0ca97783171bbd21/skills/software-factory/SKILL.md),
especially early consumer checks, one integration owner, and recovery from
observed results. Adapt it to a long-lived product with one spare Mac.

## Replace the default sequence

The [draft planner](../../.agents/scripts/delivery-quality.mjs) asks for
acceptance, discovery and documentation before review on every routed
candidate. A new head can repeat that work. Replace the fixed sequence with
a short assignment: **who needs what, how to try it, what can go wrong, what
is out of scope, and where delivery ends**. Use the issue or existing run
record. Do not create a parallel tracker.

| Work | Proposed default | When to expand it |
| --- | --- | --- |
| Mechanical or editorial correction | One author runs the relevant checks and inspects the result. Let CI verify objective constraints. | A changed promise, ambiguous instruction or user-visible policy needs independent judgment. |
| Bounded behaviour change or bug | One builder owns the change through repair. One fresh verifier tries to disprove the result before inspecting the diff. | Add a separate specialist for a consequential risk the verifier cannot settle. |
| Feature spanning several components | One owner establishes the consumer and integrates runnable increments. Builders own independent changes. A fresh verifier tries the assembled feature. | Review a risky contract before other work depends on it. Check individual increments independently when they introduce their own material risk. |

Risk overrides size. A one-line change to lease ownership, deletion,
concurrency, persistence, compatibility or access can need both an independent
code review and a separate blind consumer exercise. An ordinary fix need not
pay for a triager, builder, auditor, acceptance agent, inventory agent, writer
and several reviewers to rediscover the same facts.

### Instructions to retire or narrow

- **Specification:** replace mandatory design tables, a Tests line per row
  and checker counts driven by task count with worked examples. Document
  shared contracts, durable state and consequential decisions where they
  matter. Ask only about choices that change the outcome or authority. A
  local reproduction can start before a full plan exists.
- **Build and repair:** fold ordinary triage and self-audit into the builder's
  work. Keep the same builder for repairs when useful context survives.
  Show a meaningful failing observation before a fix; remove the requirement
  for a separate red commit and per-line cycle accounting. Preserve a durable
  regression check when a real defect would otherwise escape.
- **Review:** for ordinary changes, let the fresh verifier first work from
  the promise alone, record what happened, then inspect the implementation
  for risks the example missed. Replace overlapping reports with one finding
  per distinct failure, its reproducer and what would demonstrate a fix.
  Escalate uncertainty rather than routinely convening additional reviewers.
- **Documentation:** check affected claims, including unchanged references,
  when behaviour, defaults, errors, interfaces or instructions can drift.
  Use mechanical inventories where possible. Ask a writer for replacement
  copy only when a correction is needed. Remove blanket discovery and writer
  passes on unrelated changes. Uncertain impact calls for inspection.
- **Handoffs and gates:** keep one short record of the last result, exact
  revision, outstanding work and next check. Bind required proof to the
  candidate and its inputs. After a change, reassess what it invalidates and
  rerun affected checks; expand when scope is uncertain. Never carry forward
  an old approval as approval of a new head. Eliminate duplicate prose and
  counters whose only consumer is another agent checking the format.

Keep scripts responsible for exclusive ownership, attempt and revision
identity, outstanding fixes, required checks and publication authority.
Agents judge whether the evidence supports the promise. A handoff should
survive a lost conversation without requiring a transcript to understand it.

## What changes in delivery

### 1. Before building, challenge the proposed proof

The owner asks this while choosing the example. The verifier tries it
independently, without seeing the builder's answer:
**What is the simplest wrong implementation that would pass these checks?**
Replace a weak observation with one that rules it out. For a bug, start with
the reporter's reproduction and check the next action they need to take.

For example, a successful release command and an empty lease list could both
result from hiding a lease while leaving capacity occupied. Start with one
eligible worker at capacity one. Have A acquire the slot, confirm B waits,
then release A. Observe B receive a usable lease on that worker and the queue
clear. This proves capacity returned without requiring reuse of a particular
simulator unless the contract promises that too.

### 2. Feature planning and implementation: run the journey earlier

Today the [feature owner](../../.agents/briefs/delivery-owner.md) plans a
cross-task journey and verifies it after the [final stack sync](../../.claude/skills/deliver/feature.md).
Instead let the first attempt shape the plan:

1. Work backwards from a real CLI command, API call or console action. Name
   the starting state, expected result, recovery and the first boundary that
   might fail. Identify the smallest runnable slice and its dependencies.
2. The owner or builder runs the closest existing scenario on the base. Record
   today's result or the first meaningful failure. Reuse passing proof;
   extend the scenario for a gap before changing production behaviour.
3. Split work only where it can advance independently. Give each shared
   contract one writer. Prioritize what unblocks the example. Challenge the
   riskiest assumption immediately rather than scheduling by issue order.
4. Builders replay that same fast scenario when a producer meets its consumer
   or a shared contract changes. If one failure hides others, use a known-good
   recording or fixture to check downstream work independently, then rerun
   with the actual Simlock components together. A temporary substitute cannot
   prove the integration it bypassed.
5. The owner keeps the assembled path runnable and resolves interactions.
   Verify it independently on the final combined revision, including recovery.
   Report the command, observed result and any remaining limitation. Say
   whether it was built, verified, merged or published.

One journey can prove several requirements. Keep focused tests for distinct
faults and preserve strict safety, concurrency and regression coverage. No
per-task integration agent, permanent feature supervisor or test-count quota.

### 3. Dispatch and recovery: distinguish a launch from useful work

Schedule the work that needs a resource, rather than pinning a whole feature
to it. Reserve the spare for the hardware step, send the exact candidate and
return its result to the owner. A busy device lane leaves unrelated work free
to proceed. Before dispatch, check actual capabilities, load, dependencies
and overlapping writes. A proposed assignment is not a machine reservation.

For unattended work, confirm the first scheduled wake can recover the run,
and that the assignment led to a useful action on the right revision.
At handoff name the last observed result and next check. For example,
“B now queues; next verify it receives the released slot” is progress.
An active thread or growing token count alone is not.

Before restarting, distinguish queue time, a healthy long command, a missing
handoff and repeated failure at the same step. Reconcile the original task,
processes and unpushed work on the original host. Never start a second
writer on silence alone. If a dependency reopens, keep the dependent writer's
reservation and patch but set its result aside. Recheck against the repaired
input even if the dependency now passes. Transfer ownership only after the
previous writer has stopped and its work is recoverable.

If the same failure recurs, change one assumption and try the same input.
If the failure moves downstream, continue within the authorized budget.
When progress stops, state the blocker, what could still proceed and what
will resume the work. Use completion events and scheduled recovery rather
than a permanent monitoring agent.

## Where verification runs

| When | Where | What it proves |
| --- | --- | --- |
| PR and integration checkpoints | Existing CI and local fast tests | Production Simlock components work together with controlled external devices. |
| A PR depends on actual platform behaviour | Spare Mac, reserved slow lane | The changed behaviour works with the relevant tools and devices on that head. |
| Nightly | Spare Mac, reserved runs | Broader hardware regressions, driver contracts and changes in recorded tool output. |
| Before release | Spare Mac, release reservation | A packed candidate installs, upgrades and supports the applicable release journeys. |
| A specific cross-host risk warrants it | Both Macs, explicitly initiated | Behaviour across a real network or independent physical workers. |
| Release build and after publication | Release CI, clean consumer directories | Both packages install and expose the expected entry points and versions. |

### 4. CI and hardware: put the failure at the right boundary

Extend existing fleet scenarios with real gateway, worker, scheduling,
persistence and transport code. Fake the external device operations. Cover
capacity exhaustion, cancellation, worker disconnect and rejoin, gateway
restart, delayed replies and supported version combinations where relevant.
Check for leaked leases, duplicate grants and recovery from the caller's
perspective. Use controlled failures rather than large device counts or sleeps.

Use hardware for assumptions about Xcode, Android tools, device lifecycle,
capture, GUI sessions or attached phones. Feed changed real tool output back
into the fast fixtures. Keep the [shared reservation](agent-rules/toolchain.md#slow-lane)
across verification, debugging, nightly work and release scenarios. A busy
or unfit spare never triggers automatic use of the daily driver. Report the
missing proof and resume when available; required hardware checks still block.

For an explicitly requested cross-host check, the daily driver can run the
gateway and client while the spare runs a worker. Only use the daily driver
as a second device worker with separate permission. Reserve participating
hosts before setup, release partial claims if acquisition fails, renew while
in use and clean up only this run's resources. Use the same candidate on
both unless testing compatibility. This is an occasional check, not a routine
release prerequisite. No third machine or dedicated distributed CI fleet.

### 5. Nightly and release reports: detect lost behaviour

Today's [nightly report](../../.agents/scripts/slow-lane-nightly.mjs) records
failures and work not run. Add a comparison with the last accepted, comparable
run. Start with [release scenarios](../../e2e/release/), upgrades and critical
fleet journeys. Extend to nightly hardware cases once results are reliable.

- Identify the promised behaviour independently of a test title or file.
  Reuse a stable brief or case ID. One consolidated test can retain several
  IDs if it still makes each observation.
- Compare like scopes, platforms and capabilities. A focused run cannot
  replace a full baseline. Report missing hardware or interrupted work as
  incomplete; never silently remove those cases from the baseline.
- Show each previous pass now failing, skipped, blocked or absent, alongside
  new passes and unresolved failures. New successes cannot cancel losses.
  A required case still needs to pass even if it never passed before.
- Start report-only. Explain intentional retirement or point to equivalent
  replacement proof during review or the weekly test audit. Advance the
  baseline only after reconciliation. Keep raw unit-test counts out of this
  decision.

### 6. Release: verify what people install

The [release exercise](../../.claude/skills/release-e2e/SKILL.md) packs locally;
the [release workflow](../../.github/workflows/release.yml) builds its own
archives. Distinguish those results. Record the source revision, version and
archive checksums with the run. Prefer exercising the actual release archives
on the spare when available. If rebuilt, report which archive was tested and
repeat the relevant package checks on the replacement.

Before publication, install both release archives outside the checkout. Check
the CLI starts and reports the planned version, and a minimal consumer can
import and use `@simlock/e2e` without repository dependencies. After publishing,
repeat from npm at the exact versions with a clean cache and compare the
downloaded archives to the published build's checksums. Allow bounded registry
propagation time. On failure report the affected package and version as
published but unverified; check registry state before any retry. Publication
remains maintainer-initiated. These checks need neither devices nor an agent.

## How the instructions should evolve

Use delivery history to edit the workflow itself. For each escaped defect,
expensive repair or stalled run, reconstruct the earliest point where an
agent could reasonably have noticed it. Look at the actual input, command,
output and next action. Ask what the existing instruction led the agent to
do, and which work added no new information.

| What happened | First change to try |
| --- | --- |
| The check passed for a broken implementation | Improve its observation and replay the broken revision. |
| A real tool contradicted a fake | Capture the real response and correct the fixture or contract. |
| A suitable check existed but never ran | Fix check selection or wiring. Another reminder is unlikely to help. |
| Several agents repeated the same investigation | Give one role ownership, remove the duplicate assignment and measure misses. |
| A worker followed a stale decision after an interruption | Correct the handoff or recovery logic and replay the interruption. |
| A new instruction would address only one past incident | Prefer a targeted regression case. Generalize the instruction only for a recurring or consequential class of failure. |

Keep one authoritative instruction for each decision. Update or delete the
old wording, including copies in role prompts and platform adapters. Change
the planner, report parser, gate and tests together when they enforce the old
procedure. A test that only preserves yesterday's wording or stage count
should give way to a check of the failure it was meant to prevent.

### First trial and decision to adopt

1. **Replay before rolling out.** Compare the draft with the shorter path on
   frozen examples: the warm-pool failure, a configuration reference edit,
   interrupted delivery and a clean routine fix. Hide known fixes and expected
   defects from agents. Include an integrated feature and an unchanged caller
   outside the diff. Use the [review replay data](REVIEW-EVALUATION.md) where
   applicable. These are examples for learning, not a sufficient sample for
   promotion.
2. **Try the shorter path on bounded changes first.** Compare the same work
   with and without each proposed handoff. Keep the current checks authoritative
   during shadow runs. Evaluate the early consumer loop on a multi-task feature.
   Keep the daily driver out of unattended device work throughout.
3. **Tune models separately.** Hold model choice fixed for equivalent work.
   Then try the least expensive capable model for routine work and reserve
   stronger reasoning for difficult failures, risky contracts and disputed
   findings. Verify what actually ran. Count unsuccessful attempts, repairs
   and handoffs in the cost of an accepted outcome.
4. **Decide what to remove.** Compare missed defects and their severity,
   false blocks, time to first useful result and verified completion,
   integration rework, hardware wait versus execution and agent usage. Track
   escapes for 30 days. Unknown cost stays unknown. Adopt a shorter path only
   when it saves time or cost without losing protection. Restore a removed
   check if a consequential miss shows why it mattered. Keep each delivery
   on one workflow version through recovery.

The first question for the pilot is concrete: **can one builder and one
independent verifier find the same consequential failures as the full routed
pipeline on ordinary changes, with less time and fewer tokens?**
