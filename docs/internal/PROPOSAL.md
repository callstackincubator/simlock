# Proposal: verify Simlock through the journeys users depend on

**Status: proposed follow-up to [PR #2646](https://github.com/callstackincubator/simlock/pull/2646).**
The baseline below includes that draft at `e49a252d6`. This document describes
future changes, not operating instructions. It adapts ideas from
[Software Factory](https://github.com/mrousavy/software-factory/tree/c885bf8b283fe7809cfd60df0ca97783171bbd21)
to Simlock's existing delivery tools and two available Macs.

**Make the shortest convincing user journey the unit of progress.** Run it
early, repeat it when components meet and notice if a later build stops
proving it. Spend real-device time on questions only the platform can answer.
The spare Mac handles routine hardware work. The daily driver stays available
to its owner, even when the spare is busy.

## What changes in delivery

### 1. Specification and triage: challenge the proposed proof

Today the [spec checker](../../.claude/agents/spec-checker.md) looks for
unreachable cases, missed interactions and likely failures. Add one question
to that check and the [implementation audit](../../.agents/briefs/implement-audit.md):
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

The [feature owner](../../.agents/briefs/delivery-owner.md) already plans a
cross-task journey and recovery. Today the owner verifies the assembled
feature after the [final stack sync](../../.claude/skills/deliver/feature.md).
Move the first attempt to the start of implementation:

1. Work backwards from a real CLI command, API call or console action. Name
   the starting state, expected result, recovery and the first boundary that
   might fail. Identify the smallest runnable slice and its dependencies.
2. The first builder runs the closest existing scenario on the base. Record
   today's result or the first meaningful failure. Reuse passing proof;
   extend the scenario for a gap before changing production behaviour.
3. Builders replay that same fast scenario when a producer meets its consumer
   or a shared contract changes. If one failure hides others, use a known-good
   recording or fixture to check downstream work independently, then rerun
   with the actual Simlock components together. A temporary substitute cannot
   prove the integration it bypassed.
4. Keep independent acceptance blind to the builder's approach. It chooses
   its own probes from the promise. The owner still checks the combined head
   and recovery after sync. An earlier pass never approves a later commit.

Use the existing [red-green cycle](../../.agents/briefs/implement-build.md).
One journey can prove several requirements. Keep focused tests for distinct
faults and preserve strict safety, concurrency and regression coverage. No
per-task integration agent, permanent feature supervisor or test-count quota.

### 3. Dispatch and recovery: distinguish a launch from useful work

[Dispatch](../../.claude/skills/dispatch/SKILL.md) selects a machine by load;
the [inbox](../../.agents/scripts/inbox.mjs) uses GitHub inactivity to flag
stalls. Check host eligibility before load balancing. Start unattended
deliveries with known hardware requirements on the spare so the existing
same-machine recovery rule holds. If a delivery elsewhere discovers a device
requirement later, keep its parent and journal in place and request a check
of the exact pushed head on the spare. Return the result to the parent. If
the spare is unavailable, independent fake-backed work can still proceed.

At the next existing handoff or scheduled check, confirm the intended run
started useful work on the right host and revision. Use the existing status
and journal to name the last observed result and next check. For example,
“B now queues; next verify it receives the released slot” is progress.
An active thread or growing token count alone is not.

Before restarting, distinguish queue time, a healthy long command, a missing
handoff and repeated failure at the same step. Reconcile the original task,
processes and unpushed work on the original host. Never start a second
writer on silence alone. For repeated failures, try a different hypothesis
on the same input within the existing retry budget, then park with a specific
blocker. Use existing events and checks rather than frequent agent polling.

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

## Rollout and decision criteria

1. **Establish the baseline.** Pilot the draft workflow on real deliveries.
   Keep [model routing and accounting](T3-MODEL-ROUTING.md), documentation
   checks, review independence, commit-bound evidence and merge rules stable.
   Protect the daily driver from unattended device work from the outset.
2. **Change one thing at a time.** Try the counterexample question, early
   journey replay, scenario comparison and package smoke checks. Then use
   observed stalls to refine recovery. Reuse current briefs, reports and
   scripts; agents judge evidence, scripts check identity and completion.
3. **Only if the pilot shows recurring waste:** prioritize ready tasks on the
   longest dependency chain, avoid overlapping writes and preserve scarce
   host capacity. If a prerequisite reopens during a dependent build, retain
   its reservation and patch, then recheck the affected assumptions against
   the repaired input before accepting the result, even if the prerequisite
   has turned green again.

Compare similar changes using the same hidden journeys and injected faults.
Track escaped defects over 30 days, missed regressions, false blocks, time to
first useful result, integration rework, queue time versus hardware minutes,
and total agent usage per accepted outcome including repairs. Keep unknown
costs unknown. Retain changes that catch more meaningful failures or reduce
time and cost without losing protection. A smaller suite alone is not success.
