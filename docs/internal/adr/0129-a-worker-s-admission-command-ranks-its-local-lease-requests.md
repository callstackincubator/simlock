# 0129. A worker's admission command ranks its local lease requests

- **Status:** Proposed
- **Date:** 2026-12-18
- **Issue:** [#1744](https://github.com/callstackincubator/simlock/issues/1744)
- **Narrows:** [ADR 0074](0074-an-admission-command-ranks-or-refuses-a-gateway-request-and-an-ended-chosen-lease-id-is-remembered.md)
  §2 ("A worker's own queue does not change"): a worker's line is ordered
  by its own admission command's priority, then by arrival. §3 ("A worker
  accepts and ignores it"): a worker with a command passes a local
  request's `metadata` to it.

## Context

Several coding agents often share one Mac and its worker, with a small
running limit. A long job, such as a screenshot run, can hold a simulator
for hours while a short check that gates a merge waits behind it. The
worker's queue serves the oldest request first, so the operator cannot say
which waiting request matters more.

A gateway can already do this (ADR 0074): its admission command answers a
priority for each new request. A machine with no gateway has no such
place, and #1744 proposes the same command on a worker, admit or refuse
only.

## Decision

1. A worker may name an admission command, `lease.admission.command`, with
   `lease.admission.timeoutMs`. It is ADR 0074 §1's contract: the same
   stdin object, the same answers, and it fails closed.
2. The worker asks it once per new local `lease.request`, before the
   request is stored. A replay of a stored request and a request from the
   gateway's uplink are not asked: the gateway ranked those already.
3. A worker's line is ordered by that priority, then by arrival, as a
   gateway's is (ADR 0074 §2). A priority is fixed when the request is
   admitted. It orders waiting requests only: a granted lease keeps its
   device.
4. No command set: every request has priority 0, and the line is as
   today.

## Consequences

- Two new worker config keys; `lease.admission.command` is a program key
  (ADR 0099 §5). `config.get` reports them in a new optional
  `lease.admission` field. No new error code or operation.
- The admission runner moves from `src/gateway` to `src/dispatch`, which
  both dispatchers import.
- A low priority can wait until its own `--timeout`. No ageing is added.

## Alternatives

- **A priority field the caller sets.** Smaller, but ADR 0074 rejected it:
  any caller could raise its own priority.
- **Run a gateway on the same machine.** Works today, but it adds a second
  daemon, tokens and a join for one Mac.
- **A built-in hold command** (#1744 option b). Simlock would own matching
  rules; a script is more flexible.
