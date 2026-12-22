# 0140. Doctor on a gateway checks the gateway itself

- **Status:** Accepted
- **Date:** 2026-12-22
- **Issue:** none; direct work the maintainer asked for and accepted in the
  session.
- **Narrows:** [ADR 0005](0005-gateway-and-worker-modes.md) §34 and its
  rejected alternative "Fanning `doctor.run` / `cleanup.run` out to every
  worker", for `doctor.run` alone. No fan-out stands.

## Context

`doctor.run` checked one machine's tools and devices, so a gateway, which has
neither, refused it for good. `doctor` now also reports settings and tokens an
operator should look at: a listener other machines reach, a worker's
unencrypted link to its gateway, operator tokens that never expire. A gateway
has such settings too, and is the daemon other machines reach most.

## Decision

1. **A gateway answers `doctor.run` about itself.** It reads its running
   config and its tokens. It asks no worker, reads no device, and its report
   lists no sources.
2. **`fix` and `purgeOrphans` stay refused on a gateway** with
   `UNSUPPORTED_IN_GATEWAY_MODE`: they act on one machine's devices, so they
   run on the worker.
3. **One function in `src/dispatch` makes these findings for both roles.**
   Each is a warning: it changes no exit code, `fix` never acts on it, and
   `doctor.reconciled` does not carry it.
4. **Only an `admin` session gets them.** An `agent` may run a plain
   `doctor`, and how the daemon is set up is not its to know. Its report is
   otherwise unchanged; on a gateway it is empty.
5. `nuke.run`, `cleanup.run` and `driver.passthrough` stay refused on a
   gateway, as ADR 0005 §34 says.

## Consequences

- `simlock --gateway doctor` works and is quick, whatever its workers do.
- The check of the Node a macOS service runs is the CLI's own, outside
  `doctor.run`, and covers a gateway's service as it does a worker's.
- A gateway's report says nothing about its workers: an operator still runs
  `doctor` on each.
- A new check of a daemon's own setup goes in that one function, and names
  the roles it is for.

## Alternatives

- **Keep the refusal and warn in the daemon log.** Rejected: operators look
  in `doctor`, and a log line is read once.
- **A new operation for a gateway.** Rejected: "check the daemon I am talking
  to" is the same question on both roles.
- **Include the workers' reports.** Rejected, as in ADR 0005: a fleet-wide
  form is a new operation with its own name.
