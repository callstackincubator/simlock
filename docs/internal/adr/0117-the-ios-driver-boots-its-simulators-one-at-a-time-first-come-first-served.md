# 0117. The iOS driver boots its simulators one at a time, first come first served

- **Status:** Accepted — not yet implemented
- **Date:** 2026-12-13
- **Accepted:** by the maintainer on 2026-12-13
- **Issue:** [#2304](https://github.com/callstackincubator/simlock/issues/2304)
  (from request [#2289](https://github.com/callstackincubator/simlock/issues/2289))
- **Narrows:** [ADR 0101](0101-the-warm-pool-is-off-by-default-and-deprecated-and-leasing-serves-every-waiting-request.md)
  Consequences ("a burst of waiting requests starts as many creations at
  once as capacity allows"), for iOS simulator boots only
- **Narrows:** [ADR 0038](0038-the-warm-pool-learns-its-kinds-from-leases-and-boots-for-every-queued-request.md)
  §7 and its Consequences ("a burst of N requests of one kind starts
  `min(N, cap)` boots at once"), for iOS simulator boots only: the pool's
  boots go through the same driver `makeReady`, so they join the line and
  `warmPool.maxConcurrentBoots` applies on top of it

## Context

When several iOS leases arrive together, each one plans, gets its own
copy of a seed and boots it. Nothing limits how many boots run at once:
capacity counts slots and RAM, not boots under way, and with the warm pool
off (the default, ADR 0101) leasing adds no limit of its own.

Bringing a slim simulator up to a launched app costs about 70 CPU-seconds.
On a 10-core Mac two boots at once cost nothing extra; a third makes all
three about five times slower. So in a burst every lease waits for the
whole burst: with four at once the first device comes after 15 s, and the
first app is up only a few seconds before the last.

The request measured a first-come-first-served gate in iOS `makeReady`,
taken just before `simctl boot` and given back after the slim readback,
with the copy and its file rewrite outside it. Four slim leases at once,
daemon as the macOS service runs it, three or more trials per arm, arms
taken in turn (the runs are in #2289's body and its E27 comment):

| Limit | First granted | Last granted | Mean to a launched app | Last launched |
| ----- | ------------- | ------------ | ---------------------- | ------------- |
| none  | 15.1 s        | 31.4 s       | 36.3 s                 | 38.3 s        |
| 1     | 5.7 s         | 33.1 s       | 31.0 s                 | 38.3 s        |

A limit of two gained nothing. Giving the slot back when `bootstatus -b`
returns was worse than holding it to the grant. A faster file rewrite
gained nothing on top of a limit of one (E27): without the gate it only
made all four boots start together.

```mermaid
sequenceDiagram
  participant A as Lease A
  participant B as Lease B
  participant L as iOS boot line
  A->>L: take (free)
  B->>L: take (waits)
  Note over A: simctl boot, bootstatus, listapps, readback
  A->>L: give back
  L-->>B: turn
  Note over B: simctl boot ... readback
  B->>L: give back
```

## Decision

1. **The iOS driver keeps one boot line per worker.** Every simulator
   boot it runs joins the line just before `simctl boot` and waits for its
   turn, first come first served. It gives the turn back when its readiness
   steps end, or when it fails. A lease's boot, a recovery reboot, a seed's throwaway
   boot and a settle's boot all join it, in every mode: each costs the
   same CPU whoever asked for it.
2. **The line admits `ios.simulator.maxConcurrentBoots` boots at once,
   default 1.** The default is a fixed number, not one worked out from the
   core count: only one 10-core Mac was measured, and a limit of two
   gained nothing there. An operator raises it.
3. **The line lives in the driver, out of core's sight.** Core and leasing
   do not change. A lease waiting in the line reports `booting`, as a
   booting lease does today, and capacity counts it as a boot under way.
4. **Waiting does not spend the boot's time limit.** `ios.full.bootTimeoutMs`
   and `ios.slim.bootTimeoutMs` start counting when the boot's turn
   starts, not when it joins the line.
5. **Android is unchanged.** Nothing was measured there.

The key, the release points, the cases and the tests are in the
feature's design tables (#2304).

## Consequences

- In a burst of four the first lease is granted about 9 s sooner and the
  last one about 2 s later; the last app is launched at the same time.
  In a burst of three the last app came 0.6 s later. The machine is as
  busy as before.
- A lease that arrives just after another waits for that boot to end
  before its own starts: about 5 s for a slim boot on the measured Mac.
- The first lease of a new kind makes its seed, whose first boot took 25 s
  and 36 s in earlier measurements (ADRs 0060 and 0061). Leases of other
  kinds wait behind it, where they boot beside it today. A settle's boot
  does the same; it is always full, and a copy's full boot took 7.2 s
  (ADR 0061).
- A waiting lease's `booting` estimate leaves out the boots ahead of it.
- A daemon stop waits for every boot in the line, one after another,
  since leasing waits for every boot under way before it stops.
- Not measured: full mode, more than four leases, leases a few seconds
  apart, and the line together with a baseline that holds the app.

## Alternatives rejected

- **A limit in core or leasing**, for both platforms. It could report a
  place in the line, but Android was not measured, and it changes the
  lease protocol for an estimate nobody asked for.
- **A default from the core count.** One machine gives one point; any
  formula would be a guess.
- **Opt-in.** Most workers would never get the gain.
- **Giving the place back when `bootstatus -b` returns.** Measured worse:
  the readback and the first install then compete with the next boot.
- **A faster file rewrite instead.** Measured: it gains nothing for a
  holder on its own, and nothing on top of the line.
