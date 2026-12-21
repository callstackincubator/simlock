# 0135. A gateway request a worker granted counts as one of its requests

- **Status:** Accepted
- **Date:** 2026-12-21
- **Issue:** [#2576](https://github.com/callstackincubator/simlock/issues/2576)
- **Supersedes:** nothing. Narrows [ADR
  0021](0021-a-gateway-dispatch-is-a-probe-and-names-its-fleet-request.md)
  §5, its `requests` bullet ("counts only local requests") and its
  "Requester rows" bullet ("never in `requests`") for a probe the worker
  granted. The rest of §5 stands: `probes`, grants, source and held time,
  `declined`, and no wait, turnaround or `waiting` sample for a probe.

## Context

On a worker that belongs to a gateway, `simlock stats` can print more
grants than requests, such as `Requests: 29 (34 granted, 7 rejected)`.
ADR 0021 §5 counts a probe's grant under `granted` but leaves every probe
out of `requests`, so granted and rejected are not parts of requests there.
The console Usage page puts Requests beside Granted and shows the same
mismatch. Where a worker has no gateway traffic the line is true, since
every request is local.

## Decision

### 1. A probe the worker granted is one of its requests

On a worker, `requests` counts every local request, and every probe the
worker granted by the end of the window. A probe it declined after a row
opened, or still holds open, stays out of `requests`; it shows under `probes`,
and under `declined` too when it was declined. One refused at admission has
no row and shows under `declined` alone.

The sum holds on a worker in a fleet as on any other: requests are granted,
plus rejected, plus still waiting. A granted probe sits in both `requests`
and `probes`; `probes` counts every probe with a request row, and is not a
part of `requests`. A probe refused at admission has no row (`lease.declined`
updates only an open row), so it shows under `declined` alone.

### 2. The same count in every scope

The rule holds in the totals, in each platform and worker entry, and in a
requester row: a granted probe counts in its `gw:` requester's `requests`
as well as in `granted` and held time. A probe granted after the window's
`to` counts under `probes` only, in that window.

### 3. What does not move

A probe still gives no wait or turnaround sample, is not counted in
`waiting`, and its decline stays under `declined`, never `rejected`. A
gateway's answer is unchanged: it reads its own history, has no probes, and
never reads a worker's `usage.get`. No contract field changes, so the
protocol does not move.

## Consequences

- A fleet worker's totals add up, and the gateway's device use still shows
  under granted, sources and held time.
- A reader sees a granted probe twice, under Requests and under Probes;
  the docs say so.
- One predicate in `compute-usage.ts` changes; the CLI, the console, `--json`
  and `GET /v1/stats` pass the answer on as given.

## Alternatives

- **Count a probe's grant only under `probes`.** The sums agree, but the
  gateway's device use vanishes from the worker's Granted, sources, Held and
  requesters.
- **An additive `probesGranted` field (protocol +1).** Three components
  change, and the wire `requests` still breaks the sum.
- **Reword `stats` only.** The console and `--json` keep the mismatch.
- **Keep the rule and document it.** The totals keep not adding up.
