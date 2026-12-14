# 0121. A gateway ranks workers by boots under way, before free slots

- **Status:** Accepted — not yet implemented
- **Date:** 2026-12-14
- **Accepted:** by the maintainer on 2026-12-14
- **Issue:** [#2344](https://github.com/callstackincubator/simlock/issues/2344)
  (from request [#2301](https://github.com/callstackincubator/simlock/issues/2301))
- **Narrows:** [ADR 0009](0009-gateway-routing-is-a-list-of-stages.md) §2: the
  list gains one rank between `ram-budget` and `free-capacity`, and
  `free-capacity` decides only among workers that rank equal on it

## Context

Among workers with no matching warm device, a gateway picks the one with
the most free slots. A slot says whether a worker may take one more device,
not when that device will be ready. A worker in the middle of a burst looks
as good as an idle one, and a large worker booting three devices is picked
before a small idle one.

Boots share a machine's CPU. Since ADR 0117 an iOS worker boots its
simulators one at a time, so a lease sent to it waits for every boot ahead
of it. That record's runs, on one 10-core Mac with the default line and four
slim leases at once, granted the first after 5.7 s and the last after
33.1 s.

A worker already reports what is needed: `capacity.global.reserved` on its
status counts each creation and boot under way that holds a reservation, from
the moment the worker takes the slot until the device is ready or has failed.
A reboot of a ready, unleased device holds none, so it is not counted
(`src/leasing/acquisition-planner.ts:186`).

The gateway reads that figure from a view that can be seconds old. Four
requests that arrive together at a gateway with two equal idle workers all
go to the same worker today, because no view changes between them.

Routing itself was never measured with more than one worker. The figures
above are from one worker.

## Decision

1. **A rank named `boots-under-way` stands after `ram-budget` and before
   `free-capacity`.** The worker with the fewest boots under way stays; a
   tie goes to the one this gateway has fewer unanswered requests on (§3), and
   then on to free slots. Everything before it is unchanged: a matching
   warm device still settles the pick, and a worker paused for memory or at
   its RAM budget still ranks below one that is not.
2. **The count is plain.** iOS and Android boots count alike, whatever the
   worker's size, its core count or its `ios.simulator.maxConcurrentBoots`.
   A boot waiting in the iOS line counts as one under way.
3. **The gateway adds what it knows itself.** For each worker it counts the
   lease requests it has sent for a device to be booted and not yet had
   answered. The worker's count is the larger of that and the reported
   figure, never their sum, since the reported figure soon holds the same
   boots. Because the larger one wins, boots a worker reports for others can
   hide the gateway's own, so that count also breaks a tie: without it two equal
   workers that each report two boots get a burst as a, a, a, b, b, b. It
   lives in memory only.
4. **The stage stays pure.** The dispatcher puts its count on the view it
   hands to the stages. The stage reads the view and the request, as every
   stage does.
5. **There is no setting**, and nothing new crosses the wire.

```mermaid
flowchart LR
  W[warm-hit<br/>settles] --> S[free-slot<br/>filter] --> M[memory-pressure] --> R[ram-budget] --> B[boots-under-way<br/>new] --> F[free-capacity]
```

## Consequences

- A burst spreads over equally busy workers that can serve it, one each,
  before any of them gets a second.
- A small worker gets as many leases of a burst as a large one until its
  slots are full. An idle two-slot worker is picked before an eight-slot one
  with a boot under way.
- Spreading a burst of a new kind of device makes more than one worker
  build that kind's seed.
- `request.dispatched` can carry `stage: "boots-under-way"`. Its `reason`
  keeps its two values.
- A worker's own local leases count once its view is read again, which can
  be some seconds late. A reboot of a device that already serves a lease is
  counted nowhere, as today.
- A worker whose boots are slow or stuck keeps its count up and gets fewer
  leases until they end.

## Alternatives

- **Weigh boots against slots or cores** (boots per core, or an estimated
  wait). It needs a cost for each platform and machine. Only one machine was
  measured, so the weights would be guesses.
- **Rank after `free-capacity`.** Boots would matter only between workers
  with exactly equal slots, and a large worker would still collect a burst.
- **A filter that drops a worker with boots under way.** When every worker
  boots something, a request would wait in the gateway although a slot is
  free.
- **Use the worker's figure only.** A burst would still land on one worker,
  because nothing refreshes a view between requests that arrive together.
- **Add the two counts.** A boot the gateway asked for would count twice as
  soon as the worker reports it.
- **Rank by host CPU or by each device's CPU.** A sample says what ran, not
  what is about to, and a value that moves every few seconds would send
  equal requests to different workers.
